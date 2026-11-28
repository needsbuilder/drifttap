/**
 * Execution paths of Core against a scripted Binance (global fetch is stubbed,
 * nothing leaves the process). Covers what the pure domain tests cannot: how a
 * ticket is turned into orders and how each exchange answer becomes a receipt.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Core } from "../src/core.ts";
import { DEFAULT_SETTINGS } from "../src/domain.ts";
import type { AppError } from "../src/errors.ts";
import { Store, type UserRecord } from "../src/store.ts";
import { TicketBook } from "../src/tickets.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

interface Call {
  method: string;
  path: string;
  params: URLSearchParams;
}

type Reply = { status?: number; body: unknown } | "network";

/** Scripted exchange. Tests override single routes through `on`. */
class FakeBinance {
  calls: Call[] = [];
  balances: Record<string, { free: number; locked: number }> = {
    BTC: { free: 1, locked: 0 },
    ETH: { free: 1, locked: 0 },
    USDT: { free: 10000, locked: 0 },
  };
  prices: Record<string, number> = { BTCUSDT: 59400, ETHUSDT: 1645 };
  openOrders: Record<string, unknown>[] = [];
  nextOrderId = 100;
  on: Partial<Record<string, (call: Call) => Reply>> = {};

  writes(): Call[] {
    return this.calls.filter((c) => c.method === "POST");
  }

  #default(call: Call): Reply {
    const { method, path, params } = call;
    const key = `${method} ${path}`;
    switch (key) {
      case "GET /api/v3/time":
        return { body: { serverTime: Date.now() } };
      case "GET /api/v3/exchangeInfo": {
        const symbol = params.get("symbol") ?? "";
        const step = symbol === "BTCUSDT" ? "0.00001000" : "0.00010000";
        return {
          body: {
            symbols: [
              {
                symbol,
                status: "TRADING",
                baseAsset: symbol.replace("USDT", ""),
                quoteAsset: "USDT",
                filters: [
                  { filterType: "PRICE_FILTER", minPrice: "0.01", maxPrice: "1000000", tickSize: "0.01000000" },
                  { filterType: "LOT_SIZE", minQty: step, maxQty: "9000", stepSize: step },
                  { filterType: "NOTIONAL", minNotional: "5.00000000", applyMinToMarket: true, maxNotional: "9000000" },
                  { filterType: "PERCENT_PRICE_BY_SIDE", bidMultiplierUp: "5", bidMultiplierDown: "0.2", askMultiplierUp: "5", askMultiplierDown: "0.2" },
                  { filterType: "MAX_NUM_ALGO_ORDERS", maxNumAlgoOrders: 5 },
                ],
              },
            ],
          },
        };
      }
      case "GET /api/v3/ticker/price": {
        const symbols = JSON.parse(params.get("symbols") ?? "[]") as string[];
        return { body: symbols.map((symbol) => ({ symbol, price: String(this.prices[symbol] ?? 0) })) };
      }
      case "GET /api/v3/account":
        return {
          body: {
            canTrade: true,
            balances: Object.entries(this.balances).map(([asset, b]) => ({ asset, free: String(b.free), locked: String(b.locked) })),
          },
        };
      case "GET /api/v3/openOrders": {
        const symbol = params.get("symbol");
        return { body: this.openOrders.filter((o) => !symbol || o.symbol === symbol) };
      }
      case "DELETE /api/v3/openOrders": {
        const symbol = params.get("symbol");
        this.openOrders = this.openOrders.filter((o) => o.symbol !== symbol);
        return { body: [] };
      }
      case "POST /api/v3/order": {
        const symbol = params.get("symbol") ?? "";
        const price = this.prices[symbol] ?? 0;
        const quoteQty = params.get("quoteOrderQty");
        const qty = quoteQty ? Math.floor((Number(quoteQty) / price) * 1e4) / 1e4 : Number(params.get("quantity"));
        return {
          body: {
            symbol,
            orderId: this.nextOrderId++,
            status: "FILLED",
            side: params.get("side"),
            origQty: String(qty),
            executedQty: String(qty),
            cummulativeQuoteQty: String(qty * price),
          },
        };
      }
      case "POST /api/v3/orderList/oco":
        return {
          body: {
            orderListId: 777,
            listStatusType: "EXEC_STARTED",
            listOrderStatus: "EXECUTING",
            symbol: params.get("symbol"),
            orders: [
              { symbol: params.get("symbol"), orderId: 901, clientOrderId: "a" },
              { symbol: params.get("symbol"), orderId: 902, clientOrderId: "b" },
            ],
          },
        };
      default:
        return { status: 400, body: { code: -2013, msg: "Order does not exist." } };
    }
  }

  fetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const call: Call = { method: init?.method ?? "GET", path: url.pathname, params: url.searchParams };
    this.calls.push(call);
    expect(url.origin).toBe("https://testnet.binance.vision");
    expect(init?.redirect).toBe("error");
    const reply = (this.on[`${call.method} ${call.path}`] ?? ((c: Call) => this.#default(c)))(call);
    if (reply === "network") throw new TypeError("fetch failed");
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  };
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "drifttap-core-"));
  dirs.push(dir);
  const store = new Store(dir, "env-key");
  const core = new Core(store, new TicketBook());
  const user: UserRecord = {
    id: "1",
    chatId: 1,
    username: "u",
    firstName: "U",
    apiKeyEnc: store.encrypt("k".repeat(64)),
    apiSecretEnc: store.encrypt("s".repeat(64)),
    settings: structuredClone(DEFAULT_SETTINGS),
    receipts: [],
    driftHistory: [],
    alert: { driftAbove: false, unprotected: [] },
    createdAt: 1,
  };
  store.upsertUser(user);
  return { core, store, user };
}

const codeOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    return (error as AppError).code;
  }
  return "NO_ERROR";
};

let binance: FakeBinance;
beforeEach(() => {
  binance = new FakeBinance();
  vi.stubGlobal("fetch", binance.fetch);
});
afterEach(() => vi.unstubAllGlobals());

describe("rebalance execution", () => {
  it("sells by base quantity and buys by quote amount, never above the cap", async () => {
    const { core, user } = setup();
    const ticket = await core.previewRebalance(user);
    // A thin book: the buy fills 3% above the last trade price.
    binance.on["POST /api/v3/order"] = (call) => {
      const symbol = call.params.get("symbol") ?? "";
      const last = binance.prices[symbol] ?? 0;
      const quoteQty = call.params.get("quoteOrderQty");
      const fill = quoteQty ? last * 1.03 : last;
      const qty = quoteQty ? Math.floor((Number(quoteQty) / fill) * 1e4) / 1e4 : Number(call.params.get("quantity"));
      return {
        body: { symbol, orderId: binance.nextOrderId++, status: "FILLED", side: call.params.get("side"), origQty: String(qty), executedQty: String(qty), cummulativeQuoteQty: String(qty * fill) },
      };
    };
    const { receipt } = await core.executeRebalance(user, ticket.ticketId, "GLASSES");
    const [sell, buy] = binance.writes();
    expect(sell?.params.get("side")).toBe("SELL");
    expect(sell?.params.get("quantity")).toBe("0.03367");
    expect(sell?.params.get("quoteOrderQty")).toBeNull();
    expect(buy?.params.get("side")).toBe("BUY");
    expect(buy?.params.get("quantity")).toBeNull();
    expect(Number(buy?.params.get("quoteOrderQty"))).toBeLessThanOrEqual(2000);
    expect(Number(buy?.params.get("quoteOrderQty"))).toBeGreaterThan(1900);
    // Every write carries a client id so it can be looked up after a timeout.
    for (const write of binance.writes()) expect(write.params.get("newClientOrderId")).toMatch(/^dt[0-9a-f]{20}$/);
    expect(receipt.ok).toBe(true);
    expect(receipt.orderIds).toEqual([100, 101]);
    const spent = Number(receipt.lines[1]?.split("= $")[1]?.replace(/,/g, ""));
    expect(spent).toBeLessThanOrEqual(2000);
  });

  it("sizes a sell-funded buy from the quote that is really free after the sell", async () => {
    const { core, user } = setup();
    binance.balances = { BTC: { free: 1, locked: 0 }, ETH: { free: 0, locked: 0 }, USDT: { free: 0, locked: 0 } };
    const ticket = await core.previewRebalance(user);
    // The sell brought in less than estimated.
    binance.balances.USDT = { free: 1900, locked: 0 };
    const { receipt } = await core.executeRebalance(user, ticket.ticketId, "GLASSES");
    const buy = binance.writes()[1];
    expect(Number(buy?.params.get("quoteOrderQty"))).toBeLessThanOrEqual(1900);
    expect(receipt.ok).toBe(true);
  });

  it("reports an unfilled market order as not OK and stops before the buy", async () => {
    const { core, user } = setup();
    const ticket = await core.previewRebalance(user);
    binance.on["POST /api/v3/order"] = (call) => ({
      body: { symbol: call.params.get("symbol"), orderId: 55, status: "EXPIRED", side: "SELL", origQty: "0.03367", executedQty: "0", cummulativeQuoteQty: "0" },
    });
    const { receipt } = await core.executeRebalance(user, ticket.ticketId, "GLASSES");
    expect(binance.writes().length).toBe(1);
    expect(receipt.ok).toBe(false);
    expect(receipt.lines[0]).toContain("NOT FILLED (EXPIRED)");
  });

  it("labels a partial fill", async () => {
    const { core, user } = setup();
    const ticket = await core.previewRebalance(user);
    binance.on["POST /api/v3/order"] = (call) => ({
      body: { symbol: call.params.get("symbol"), orderId: 56, status: "EXPIRED", side: "SELL", origQty: "0.03367", executedQty: "0.01", cummulativeQuoteQty: "594" },
    });
    const { receipt } = await core.executeRebalance(user, ticket.ticketId, "GLASSES");
    expect(receipt.ok).toBe(false);
    expect(receipt.lines[0]).toContain("PARTIAL of 0.03367");
    expect(binance.writes().length).toBe(1);
  });

  it("looks a timed-out order up by its client id and builds the receipt from the real status", async () => {
    const { core, user } = setup();
    const ticket = await core.previewRebalance(user);
    let sent = 0;
    binance.on["POST /api/v3/order"] = () => {
      sent += 1;
      return sent === 1 ? "network" : { body: { symbol: "ETHUSDT", orderId: 61, status: "FILLED", side: "BUY", origQty: "1.2", executedQty: "1.2", cummulativeQuoteQty: "1974" } };
    };
    binance.on["GET /api/v3/order"] = (call) => {
      expect(call.params.get("origClientOrderId")).toBe(binance.writes()[0]?.params.get("newClientOrderId"));
      return { body: { symbol: "BTCUSDT", orderId: 60, status: "FILLED", side: "SELL", origQty: "0.03367", executedQty: "0.03367", cummulativeQuoteQty: "1999.99" } };
    };
    const { receipt } = await core.executeRebalance(user, ticket.ticketId, "GLASSES");
    expect(receipt.ok).toBe(true);
    expect(receipt.orderIds).toEqual([60, 61]);
  });

  it("says status unknown, not failed, when neither the order nor the lookup gets an answer", async () => {
    const { core, user } = setup();
    const ticket = await core.previewRebalance(user);
    binance.on["POST /api/v3/order"] = () => "network";
    binance.on["GET /api/v3/order"] = () => "network";
    const { receipt } = await core.executeRebalance(user, ticket.ticketId, "TELEGRAM");
    expect(receipt.ok).toBe(false);
    expect(receipt.lines[0]).toContain("status unknown");
    expect(receipt.lines[0]).not.toContain("failed");
    expect(binance.writes().length).toBe(1);
  });

  it("reports a definite failure when the exchange confirms the order never arrived", async () => {
    const { core, user } = setup();
    const ticket = await core.previewRebalance(user);
    binance.on["POST /api/v3/order"] = () => "network";
    binance.on["GET /api/v3/order"] = () => ({ status: 400, body: { code: -2013, msg: "Order does not exist." } });
    expect(await codeOf(core.executeRebalance(user, ticket.ticketId, "GLASSES"))).toBe("EXCHANGE_ERROR");
  });
});

describe("tickets and settings", () => {
  it("lets only the newest preview be confirmed", async () => {
    const { core, user } = setup();
    const first = await core.previewRebalance(user);
    const second = await core.previewRebalance(user);
    expect(await codeOf(core.executeRebalance(user, first.ticketId, "TELEGRAM"))).toBe("TICKET_EXPIRED");
    expect((await core.executeRebalance(user, second.ticketId, "GLASSES")).receipt.ok).toBe(true);
  });

  it("revokes a previewed ticket when a setting changes", async () => {
    const { core, user } = setup();
    const ticket = await core.previewGuard(user);
    core.updateSettings(user, (u) => {
      u.settings.guard = { stopPct: 5, takePct: 10 };
    });
    expect(await codeOf(core.executeGuard(user, ticket.ticketId, "TELEGRAM"))).toBe("TICKET_EXPIRED");
    expect(binance.writes().length).toBe(0);
  });
});

describe("guard execution", () => {
  it("places an OCO whose larger leg stays within the cap", async () => {
    const { core, user } = setup();
    const ticket = await core.previewGuard(user);
    const { receipt } = await core.executeGuard(user, ticket.ticketId, "GLASSES");
    const oco = binance.writes()[0];
    const qty = Number(oco?.params.get("quantity"));
    expect(qty * Number(oco?.params.get("abovePrice"))).toBeLessThanOrEqual(2000);
    expect(oco?.params.get("listClientOrderId")).toMatch(/^dt/);
    expect(receipt.ok).toBe(true);
    expect(receipt.orderIds).toEqual([901, 902]);
  });

  it("says status unknown when the OCO request and its lookup both get no answer", async () => {
    const { core, user } = setup();
    const ticket = await core.previewGuard(user);
    binance.on["POST /api/v3/orderList/oco"] = () => "network";
    binance.on["GET /api/v3/orderList"] = () => "network";
    const { receipt } = await core.executeGuard(user, ticket.ticketId, "GLASSES");
    expect(receipt.ok).toBe(false);
    expect(receipt.lines[0]).toContain("status unknown");
  });
});

describe("cancel all", () => {
  it("cancels orders on symbols that are no longer in the targets", async () => {
    const { core, user, store } = setup();
    const row = (symbol: string, orderId: number) => ({ symbol, orderId, orderListId: 5, side: "SELL", type: "LIMIT_MAKER", origQty: "0.03", executedQty: "0", price: "61800", stopPrice: "0", status: "NEW" });
    binance.openOrders = [row("BTCUSDT", 1), row("BTCUSDT", 2), row("ETHUSDT", 3)];
    store.updateUser(user.id, (u) => {
      u.settings.targets = { ETH: 80, USDT: 20 };
    });
    const state = await core.state(user);
    expect(state.openOrders.map((o) => o.orderId)).toEqual([1, 2, 3]);
    const result = await core.cancelAll(user, "TELEGRAM");
    expect(result.cancelled).toBe(3);
    expect(result.receipt.ok).toBe(true);
    expect(result.state.openOrders).toEqual([]);
  });
});

describe("pairing", () => {
  it("replaces the earlier session of the same chat", async () => {
    const { core, store } = setup();
    const key = "A".repeat(64);
    const first = await core.pair(store.createPairCode({ chatId: 9, username: null, firstName: null }, 600_000), key, key);
    expect(store.userForToken(first.token)?.id).toBe("9");
    const second = await core.pair(store.createPairCode({ chatId: 9, username: null, firstName: null }, 600_000), key, key);
    expect(store.userForToken(first.token)).toBeNull();
    expect(store.userForToken(second.token)?.id).toBe("9");
  });

  it("counts a rejected key against the code", async () => {
    const { core, store } = setup();
    const key = "A".repeat(64);
    const code = store.createPairCode({ chatId: 9, username: null, firstName: null }, 600_000);
    binance.on["GET /api/v3/account"] = () => ({ status: 401, body: { code: -2015, msg: "Invalid API-key, IP, or permissions for action." } });
    for (let i = 0; i < 5; i++) expect(await codeOf(core.pair(code, key, key))).toBe("BINANCE_KEY_INVALID");
    expect(await codeOf(core.pair(code, key, key))).toBe("PAIR_CODE_INVALID");
  });
});
