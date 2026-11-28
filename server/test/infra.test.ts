import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ApiError, RebalanceTicket } from "../../shared/api.ts";
import { assertTestnetUrl, parseSymbolFilters } from "../src/binance.ts";
import { Core } from "../src/core.ts";
import { DEFAULT_SETTINGS } from "../src/domain.ts";
import { AppError } from "../src/errors.ts";
import { PairLimiter, createApp } from "../src/http.ts";
import { PAIR_CODE_MAX_MISSES, SESSION_MAX_AGE_MS, Store } from "../src/store.ts";
import { TICKET_TTL_MS, TicketBook } from "../src/tickets.ts";
import { decideAlerts } from "../src/watcher.ts";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "drifttap-test-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

describe("testnet host guard", () => {
  it("accepts only the spot testnet origin", () => {
    expect(assertTestnetUrl("https://testnet.binance.vision/api/v3/time").pathname).toBe("/api/v3/time");
    for (const bad of [
      "https://api.binance.com/api/v3/order",
      "https://api1.binance.com/api/v3/order",
      "http://testnet.binance.vision/api/v3/order",
      "https://testnet.binance.vision.evil.example/api/v3/order",
      "https://evil.example/?u=https://testnet.binance.vision",
    ]) {
      expect(() => assertTestnetUrl(bad)).toThrow(/non-testnet/);
    }
  });
});

describe("exchangeInfo parsing", () => {
  it("extracts the filters the planner needs", () => {
    const f = parseSymbolFilters({
      symbol: "BTCUSDT",
      status: "TRADING",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      filters: [
        { filterType: "PRICE_FILTER", minPrice: "0.01000000", maxPrice: "1000000.00000000", tickSize: "0.01000000" },
        { filterType: "LOT_SIZE", minQty: "0.00001000", maxQty: "9000.00000000", stepSize: "0.00001000" },
        { filterType: "MARKET_LOT_SIZE", minQty: "0.00000000", maxQty: "133.97193096", stepSize: "0.00000000" },
        { filterType: "PERCENT_PRICE_BY_SIDE", bidMultiplierUp: "1.2", bidMultiplierDown: "0.5", askMultiplierUp: "2", askMultiplierDown: "0.8" },
        { filterType: "NOTIONAL", minNotional: "5.00000000", applyMinToMarket: true, maxNotional: "9000000.00000000" },
      ],
    });
    expect(f.stepSize).toBe("0.00001000");
    expect(f.tickSize).toBe("0.01000000");
    expect(f.marketMaxQty).toBe("133.97193096");
    expect(f.minNotional).toBe(5);
    expect(f.askMultiplierDown).toBe(0.8);
    expect(f.maxAlgoOrders).toBe(0); // not published for this symbol
  });

  it("reads MAX_NUM_ALGO_ORDERS", () => {
    const f = parseSymbolFilters({
      symbol: "BTCUSDT",
      status: "TRADING",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      filters: [{ filterType: "MAX_NUM_ALGO_ORDERS", maxNumAlgoOrders: 5 }],
    });
    expect(f.maxAlgoOrders).toBe(5);
  });

  it("falls back to MIN_NOTIONAL", () => {
    const f = parseSymbolFilters({
      symbol: "X",
      status: "TRADING",
      baseAsset: "X",
      quoteAsset: "USDT",
      filters: [{ filterType: "MIN_NOTIONAL", minNotional: "10.00000000" }],
    });
    expect(f.minNotional).toBe(10);
  });
});

describe("tickets", () => {
  const ticket = (ticketId: string, expiresAt: number): RebalanceTicket => ({
    ticketId,
    kind: "REBALANCE",
    expiresAt,
    orders: [],
    capUsd: 2000,
    capped: false,
    stepsRemaining: 0,
    maxDriftBefore: 10,
    maxDriftAfter: 1,
    notes: [],
  });
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      return (error as AppError).code;
    }
    return "NO_ERROR";
  };

  it("expires after 30 seconds", () => {
    const book = new TicketBook();
    const t = book.issue("u1", ticket, 1000);
    expect(t.expiresAt).toBe(1000 + TICKET_TTL_MS);
    expect(TICKET_TTL_MS).toBe(30_000);
    expect(code(() => book.consume("u1", t.ticketId, "REBALANCE", 1000 + TICKET_TTL_MS))).toBe("TICKET_EXPIRED");
  });

  it("is single use", () => {
    const book = new TicketBook();
    const t = book.issue("u1", ticket, 1000);
    expect(book.consume("u1", t.ticketId, "REBALANCE", 2000).ticketId).toBe(t.ticketId);
    expect(code(() => book.consume("u1", t.ticketId, "REBALANCE", 2001))).toBe("TICKET_EXPIRED");
  });

  it("is bound to the user and the kind", () => {
    const book = new TicketBook();
    const t = book.issue("u1", ticket, 1000);
    expect(code(() => book.consume("u2", t.ticketId, "REBALANCE", 2000))).toBe("TICKET_EXPIRED");
    expect(code(() => book.consume("u1", t.ticketId, "GUARD", 2000))).toBe("TICKET_EXPIRED");
    // A foreign or wrong-kind attempt must not burn the owner's ticket.
    expect(book.consume("u1", t.ticketId, "REBALANCE", 2000).kind).toBe("REBALANCE");
  });

  it("keeps one live ticket per user: a new preview revokes the older one", () => {
    const book = new TicketBook();
    const first = book.issue("u1", ticket, 1000);
    const other = book.issue("u2", ticket, 1000);
    const second = book.issue("u1", ticket, 1500);
    expect(code(() => book.consume("u1", first.ticketId, "REBALANCE", 2000))).toBe("TICKET_EXPIRED");
    expect(book.consume("u1", second.ticketId, "REBALANCE", 2000).ticketId).toBe(second.ticketId);
    expect(book.peek("u2", other.ticketId)).not.toBeNull();
    book.discardAll("u2");
    expect(book.peek("u2", other.ticketId)).toBeNull();
  });

  it("can be dismissed only by its owner", () => {
    const book = new TicketBook();
    const t = book.issue("u1", ticket, 1000);
    book.discard("u2", t.ticketId);
    expect(book.peek("u1", t.ticketId)).not.toBeNull();
    book.discard("u1", t.ticketId);
    expect(book.peek("u1", t.ticketId)).toBeNull();
  });
});

describe("store", () => {
  it("encrypts secrets at rest and round-trips them", () => {
    const dir = tempDir();
    const store = new Store(dir);
    const secret = "S3cretValueThatMustNotAppearOnDisk";
    store.upsertUser({
      id: "42",
      chatId: 42,
      username: "u",
      firstName: "U",
      apiKeyEnc: store.encrypt("KeyValueThatMustNotAppearOnDisk1"),
      apiSecretEnc: store.encrypt(secret),
      settings: structuredClone(DEFAULT_SETTINGS),
      receipts: [],
      driftHistory: [],
      alert: { driftAbove: false, unprotected: [] },
      createdAt: 1,
    });
    const raw = readFileSync(join(dir, "store.json"), "utf8");
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain("KeyValueThatMustNotAppearOnDisk1");
    expect(statSync(join(dir, "store.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, ".key")).mode & 0o777).toBe(0o600);

    const reopened = new Store(dir);
    expect(reopened.decrypt(reopened.getUser("42")?.apiSecretEnc ?? "")).toBe(secret);
    expect(() => new Store(dir, "another-key").decrypt(reopened.getUser("42")?.apiSecretEnc ?? "")).toThrow();
  });

  it("stores only a hash of the session token and deletes sessions on unpair", () => {
    const dir = tempDir();
    const store = new Store(dir, "env-key");
    store.upsertUser({
      id: "7",
      chatId: 7,
      username: null,
      firstName: null,
      apiKeyEnc: store.encrypt("k"),
      apiSecretEnc: store.encrypt("s"),
      settings: structuredClone(DEFAULT_SETTINGS),
      receipts: [],
      driftHistory: [],
      alert: { driftAbove: false, unprotected: [] },
      createdAt: 1,
    });
    const token = store.createSession("7");
    expect(readFileSync(join(dir, "store.json"), "utf8")).not.toContain(token);
    expect(store.userForToken(token)?.id).toBe("7");
    expect(store.userForToken("nope")).toBeNull();
    // A new session replaces the old one, and sessions age out.
    const newer = store.createSession("7", 5000);
    expect(store.userForToken(token)).toBeNull();
    expect(store.userForToken(newer, 5000 + SESSION_MAX_AGE_MS)?.id).toBe("7");
    expect(store.userForToken(newer, 5001 + SESSION_MAX_AGE_MS)).toBeNull();
    store.deleteUser("7");
    expect(store.userForToken(newer, 6000)).toBeNull();
  });

  it("burns a pairing code after repeated failed attempts", () => {
    const store = new Store(tempDir(), "env-key");
    const pairCode = store.createPairCode({ chatId: 3, username: null, firstName: null }, 600_000, 1000);
    for (let i = 0; i < PAIR_CODE_MAX_MISSES - 1; i++) store.missPairCode(pairCode);
    expect(store.peekPairCode(pairCode, 2000)?.chatId).toBe(3);
    store.missPairCode(pairCode);
    expect(store.peekPairCode(pairCode, 2000)).toBeNull();
  });

  it("issues 6-digit pairing codes that expire and replace older ones", () => {
    const store = new Store(tempDir(), "env-key");
    const first = store.createPairCode({ chatId: 1, username: null, firstName: null }, 600_000, 1000);
    expect(first).toMatch(/^\d{6}$/);
    expect(store.peekPairCode(first, 2000)?.chatId).toBe(1);
    expect(store.peekPairCode(first, 601_000)).toBeNull();
    const second = store.createPairCode({ chatId: 1, username: null, firstName: null }, 600_000, 3000);
    if (second !== first) expect(store.peekPairCode(first, 4000)).toBeNull();
    expect(store.peekPairCode(second, 4000)?.chatId).toBe(1);
  });

  it("keeps at most 48 drift samples and picks up external writes", () => {
    const dir = tempDir();
    const store = new Store(dir, "env-key");
    const user = {
      id: "9",
      chatId: 9,
      username: null,
      firstName: null,
      apiKeyEnc: store.encrypt("k"),
      apiSecretEnc: store.encrypt("s"),
      settings: structuredClone(DEFAULT_SETTINGS),
      receipts: [],
      driftHistory: [],
      alert: { driftAbove: false, unprotected: [] },
      createdAt: 1,
    };
    store.upsertUser(user);
    for (let i = 0; i < 60; i++) store.addDriftSample("9", i);
    expect(store.getUser("9")?.driftHistory.length).toBe(48);
    expect(store.getUser("9")?.driftHistory.at(-1)).toBe(59);

    const other = new Store(dir, "env-key");
    other.upsertUser({ ...user, id: "10", chatId: 10 });
    expect(store.getUser("10")?.chatId).toBe(10);
  });
});

describe("watcher de-duplication", () => {
  const armed = { driftAbove: false, unprotected: [] as string[] };

  it("alerts once per crossing and re-arms in band", () => {
    const first = decideAlerts(armed, { maxDriftPct: 8, thresholdPct: 5, unprotected: [] });
    expect(first.driftAlert).toBe(true);
    const second = decideAlerts(first.next, { maxDriftPct: 9, thresholdPct: 5, unprotected: [] });
    expect(second.driftAlert).toBe(false);
    const back = decideAlerts(second.next, { maxDriftPct: 3, thresholdPct: 5, unprotected: [] });
    expect(back.driftAlert).toBe(false);
    expect(back.next.driftAbove).toBe(false);
    expect(decideAlerts(back.next, { maxDriftPct: 6, thresholdPct: 5, unprotected: [] }).driftAlert).toBe(true);
  });

  it("does not re-alert while drift hovers around the threshold", () => {
    let state = armed;
    let alerts = 0;
    for (const sample of [5.01, 4.99, 5.02, 4.98, 5.01, 5.0, 5.03]) {
      const decision = decideAlerts(state, { maxDriftPct: sample, thresholdPct: 5, unprotected: [] });
      if (decision.driftAlert) alerts += 1;
      state = decision.next;
    }
    expect(alerts).toBe(1);
    // Clearly back in band re-arms it.
    state = decideAlerts(state, { maxDriftPct: 4.4, thresholdPct: 5, unprotected: [] }).next;
    expect(decideAlerts(state, { maxDriftPct: 5.2, thresholdPct: 5, unprotected: [] }).driftAlert).toBe(true);
  });

  it("does not alert at exactly the threshold", () => {
    expect(decideAlerts(armed, { maxDriftPct: 5, thresholdPct: 5, unprotected: [] }).driftAlert).toBe(false);
  });

  it("alerts only for newly unprotected assets", () => {
    const first = decideAlerts(armed, { maxDriftPct: 0, thresholdPct: 5, unprotected: ["BTC"] });
    expect(first.newUnprotected).toEqual(["BTC"]);
    const second = decideAlerts(first.next, { maxDriftPct: 0, thresholdPct: 5, unprotected: ["BTC", "ETH"] });
    expect(second.newUnprotected).toEqual(["ETH"]);
    const cleared = decideAlerts(second.next, { maxDriftPct: 0, thresholdPct: 5, unprotected: ["ETH"] });
    expect(cleared.newUnprotected).toEqual([]);
    expect(decideAlerts(cleared.next, { maxDriftPct: 0, thresholdPct: 5, unprotected: ["BTC", "ETH"] }).newUnprotected).toEqual(["BTC"]);
  });
});

describe("http", () => {
  const errorCode = async (res: Response) => ((await res.json()) as ApiError).error.code;
  const app = createApp(new Core(new Store(tempDir(), "env-key"), new TicketBook()), "drifttap_g2_bot");

  it("serves health without auth", async () => {
    const res = await app.request("/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, exchange: "binance-spot-testnet", botUsername: "drifttap_g2_bot" });
  });

  it("answers CORS preflight for any origin", async () => {
    const res = await app.request("/api/state", {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5174",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization,content-type",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("authorization");
  });

  it("rejects protected routes without a session as ApiError", async () => {
    for (const [method, path] of [
      ["GET", "/api/state"],
      ["POST", "/api/rebalance/preview"],
      ["POST", "/api/rebalance/execute"],
      ["POST", "/api/guard/preview"],
      ["POST", "/api/guard/execute"],
      ["POST", "/api/orders/cancel-all"],
      ["POST", "/api/unpair"],
    ] as const) {
      const res = await app.request(path, { method, headers: { Authorization: "Bearer nope" } });
      expect(res.status).toBe(401);
      expect(await errorCode(res)).toBe("UNAUTHORIZED");
    }
  });

  it("rejects bad pairing input without calling the exchange", async () => {
    const post = (body: unknown) =>
      app.request("/api/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(await errorCode(await post({}))).toBe("BAD_REQUEST");
    expect(await errorCode(await post({ code: "12", apiKey: "a", apiSecret: "b" }))).toBe("PAIR_CODE_INVALID");
    // A malformed key is reported before the code is looked at (no code oracle).
    expect(await errorCode(await post({ code: "000000", apiKey: "a", apiSecret: "b" }))).toBe("BINANCE_KEY_INVALID");
    expect(await errorCode(await post({ code: "000000", apiKey: "a".repeat(64), apiSecret: "b".repeat(64) }))).toBe(
      "PAIR_CODE_INVALID",
    );
  });

  it("rate-limits pairing attempts", () => {
    const limiter = new PairLimiter();
    for (let i = 0; i < 8; i++) {
      expect(limiter.allowed("1.2.3.4", 1000)).toBe(true);
      limiter.fail("1.2.3.4", 1000);
    }
    expect(limiter.allowed("1.2.3.4", 1000)).toBe(false);
    // One noisy client never blocks another: there is no global ceiling.
    for (let i = 0; i < 500; i++) limiter.fail(`10.0.0.${i}`, 1000);
    expect(limiter.allowed("5.6.7.8", 1000)).toBe(true);
    expect(limiter.allowed("1.2.3.4", 1000 + 10 * 60_000 + 1)).toBe(true);
  });
});
