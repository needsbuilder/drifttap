/**
 * The Telegram layer end to end, in process: real update payloads go through
 * TelegramBot.handleUpdate (and, in the last block, through the real
 * long-polling loop), the Core runs against the scripted exchange, and every
 * Bot API request is validated by the strict fake in ./fakes.ts.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecuteResponse, PairResponse, RebalanceTicket } from "../../shared/api.ts";
import { Core } from "../src/core.ts";
import { createApp } from "../src/http.ts";
import { Store } from "../src/store.ts";
import { TelegramBot, type TgUpdate } from "../src/telegram.ts";
import { TicketBook } from "../src/tickets.ts";
import { Watcher } from "../src/watcher.ts";
import {
  FAKE_BOT_TOKEN,
  FakeBinance,
  FakeTelegram,
  parseTelegramHtml,
  routeFetch,
  type StoredMessage,
  type TgPerson,
} from "./fakes.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** A first name full of HTML, to prove no profile field can break a message. */
const ALICE: TgPerson = { id: 5550001, first_name: "<b>Al & ice</i>", username: "alice_g2" };
const BOB: TgPerson = { id: 5550002, first_name: "Bob" };
const MAIN_BUTTONS = ["Rebalance", "Guard", "Panic Cancel All", "Refresh"];
const KEY = "K".repeat(64);
const SECRET = "S".repeat(64);

let binance: FakeBinance;
let tg: FakeTelegram;
let logs: string[];

beforeEach(() => {
  binance = new FakeBinance();
  tg = new FakeTelegram();
  logs = [];
  vi.stubGlobal("fetch", routeFetch(binance, tg));
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void logs.push(args.join(" ")));
});

afterEach(() => {
  // The bot swallows most Bot API errors, so a rejected request would be
  // invisible to the user-facing assertions. Tests that expect one clear the list.
  // Refreshing an unchanged status is answered by Telegram with "message is not modified";
  // the bot ignores that on purpose (see #edit), so it is not counted here.
  expect(tg.errors.filter((e) => !/message is not modified/.test(e.description))).toEqual([]);
  for (const call of tg.calls) {
    const body = call.body as { text?: string; reply_markup?: { inline_keyboard: { callback_data: string }[][] } };
    if (call.method === "sendMessage" || call.method === "editMessageText") {
      expect((body.text ?? "").length).toBeLessThanOrEqual(4096);
      expect(call.body.parse_mode).toBe("HTML");
    }
    for (const button of body.reply_markup?.inline_keyboard.flat() ?? []) {
      expect(Buffer.byteLength(button.callback_data, "utf8")).toBeLessThanOrEqual(64);
    }
  }
  expect(logs.join("\n")).not.toContain(FAKE_BOT_TOKEN);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function world() {
  const dir = mkdtempSync(join(tmpdir(), "drifttap-tg-"));
  dirs.push(dir);
  const store = new Store(dir, "env-key");
  const core = new Core(store, new TicketBook());
  const bot = new TelegramBot(FAKE_BOT_TOKEN, core);
  // Same wiring as src/index.ts.
  core.onReceipt = (user, receipt) => bot.pushReceipt(user, receipt);
  const watcher = new Watcher(core, (user, html) => bot.alert(user, html));
  const app = createApp(core, "drifttap_test_bot");

  const say = (text: string, person = ALICE) => bot.handleUpdate(tg.textUpdate(person, text) as unknown as TgUpdate);
  const tapUpdate = (message: StoredMessage, label: string, person = ALICE) =>
    tg.tapUpdate(person, message, label) as unknown as TgUpdate;
  /** Taps a button and returns the text of the callback answer the user saw. */
  const tap = async (message: StoredMessage, label: string, person = ALICE) => {
    const update = tapUpdate(message, label, person);
    await bot.handleUpdate(update);
    return answerOf(update);
  };
  const answerOf = (update: TgUpdate) => {
    const id = update.callback_query?.id ?? "";
    expect(tg.answers.has(id)).toBe(true);
    return tg.answers.get(id);
  };
  const post = (path: string, token: string, body?: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  /** The whole real linking flow: /start, read the code from the chat, pair over HTTP. */
  const link = async (person = ALICE) => {
    await say("/start", person);
    const code = /\b\d{6}\b/.exec(tg.last(person.id).text)?.[0] ?? "";
    const response = await app.request("/api/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, apiKey: KEY, apiSecret: SECRET }),
    });
    expect(response.status).toBe(200);
    return { code, token: ((await response.json()) as PairResponse).token };
  };
  const receipts = (chatId: number, title: string) => tg.chat(chatId).filter((m) => m.text.startsWith(title));
  return { store, core, bot, watcher, app, say, tap, tapUpdate, answerOf, post, link, receipts };
}

/** Balances that sit exactly on the default 50 / 30 / 20 targets. */
function setInBand(): void {
  binance.balances = {
    BTC: { free: 50000 / 59400, locked: 0 },
    ETH: { free: 30000 / 1645, locked: 0 },
    USDT: { free: 20000, locked: 0 },
  };
}

describe("the strict HTML check of the fake", () => {
  it("accepts what Telegram documents and rejects the classic mistakes", () => {
    expect(parseTelegramHtml("<b>a</b> &lt;x&gt; &amp; <pre>t</pre>")).toEqual({
      text: "a <x> & t",
      entities: [
        { type: "bold", offset: 0, length: 1 },
        { type: "pre", offset: 8, length: 1 },
      ],
    });
    for (const bad of ["a < b", "a -> b", "R&D", "<b>open", "<b><i>x</b></i>", "<stop %>", "</b>", "<script>x</script>"]) {
      expect(() => parseTelegramHtml(bad), bad).toThrow(/can't parse entities/);
    }
  });
});

describe("linking", () => {
  it("/start issues a 6-digit code and explains the steps", async () => {
    const { say, store } = world();
    await say("/start");
    const reply = tg.last(ALICE.id);
    const code = /\b\d{6}\b/.exec(reply.text)?.[0] ?? "";
    expect(code).toMatch(/^\d{6}$/);
    // The code is a tap-to-copy <code> entity.
    const entity = reply.entities.find((e) => e.type === "code");
    expect(entity && reply.text.slice(entity.offset, entity.offset + entity.length)).toBe(code);
    expect(reply.text).toContain("valid 10 minutes");
    expect(reply.text).toMatch(/1\. .*testnet\.binance\.vision/);
    expect(reply.text).toMatch(/2\. Open DriftTap in the Even app/);
    expect(reply.text).toMatch(/3\. Enter this code with your testnet API key and secret/);
    expect(tg.buttons(reply)).toEqual([]);
    expect(store.peekPairCode(code)).toMatchObject({ chatId: ALICE.id, username: "alice_g2", firstName: ALICE.first_name });
    expect(store.getUserByChat(ALICE.id)).toBeNull();
    // Nothing was asked of the exchange for an unlinked chat.
    expect(binance.calls.length).toBe(0);
  });

  it("a second /start replaces the first code", async () => {
    const { say, store } = world();
    await say("/start");
    const first = /\b\d{6}\b/.exec(tg.last(ALICE.id).text)?.[0] ?? "";
    await say("/start");
    const second = /\b\d{6}\b/.exec(tg.last(ALICE.id).text)?.[0] ?? "";
    expect(second).not.toBe(first);
    expect(store.peekPairCode(first)).toBeNull();
    expect(store.peekPairCode(second)?.chatId).toBe(ALICE.id);
  });

  it("pairing with the code links that chat, once", async () => {
    const { link, store, app } = world();
    const { code, token } = await link();
    const user = store.getUserByChat(ALICE.id);
    expect(user).toMatchObject({ id: String(ALICE.id), chatId: ALICE.id, username: "alice_g2", firstName: ALICE.first_name });
    expect(store.userForToken(token)?.id).toBe(String(ALICE.id));
    // The stored key is not the plain key.
    expect(user?.apiKeyEnc).not.toContain(KEY);
    const again = await app.request("/api/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, apiKey: KEY, apiSecret: SECRET }),
    });
    expect(again.status).toBe(400);
  });

  it("/start when linked shows the status with the action buttons, not a new code", async () => {
    const { link, say } = world();
    await link();
    await say("/start");
    const reply = tg.last(ALICE.id);
    expect(reply.text).toMatch(/^Already linked\. Send \/unlink/);
    expect(reply.text).toContain("DriftTap - Binance Spot Testnet");
    expect(reply.text).not.toMatch(/pairing code/i);
    expect(tg.buttons(reply)).toEqual(MAIN_BUTTONS);
  });

  it("/unlink deletes the key and the session, and old buttons stop working", async () => {
    const { link, say, tap, store, post } = world();
    const { token } = await link();
    await say("/status");
    const status = tg.last(ALICE.id);
    await say("/unlink");
    expect(tg.last(ALICE.id).text).toMatch(/^Unlinked\./);
    expect(store.getUserByChat(ALICE.id)).toBeNull();
    expect(store.userForToken(token)).toBeNull();
    expect((await post("/api/rebalance/preview", token)).status).toBe(401);
    const before = binance.calls.length;
    expect(await tap(status, "Rebalance")).toBe("Not linked. Send /start.");
    expect(await tap(status, "Panic Cancel All")).toBe("Not linked. Send /start.");
    await say("/status");
    expect(tg.last(ALICE.id).text).toBe("Not linked yet. Send /start to get a pairing code.");
    expect(binance.calls.length).toBe(before);
  });
});

describe("an unlinked chat", () => {
  it("is refused politely and never reaches the exchange", async () => {
    const { say, link, tap, tapUpdate, bot, answerOf } = world();
    await link(ALICE);
    await say("/status", ALICE);
    const aliceStatus = tg.last(ALICE.id);
    const before = binance.calls.length;

    await say("hello there", BOB);
    expect(tg.last(BOB.id).text).toBe("Send /start to link your glasses.");
    for (const command of ["/status", "/target BTC 50 USDT 50", "/guard 2 4", "/cap 100", "/unlink", "/nonsense"]) {
      await say(command, BOB);
      expect(tg.last(BOB.id).text, command).toBe("Not linked yet. Send /start to get a pairing code.");
    }
    // A forwarded or forged button tap from a chat that is not linked.
    const forged = tapUpdate({ ...aliceStatus, chat_id: BOB.id }, "Panic Cancel All", BOB);
    await bot.handleUpdate(forged);
    expect(answerOf(forged)).toBe("Not linked. Send /start.");
    expect(binance.calls.length).toBe(before);
    // Alice is untouched by any of it.
    expect(await tap(aliceStatus, "Refresh")).toBe("Refreshed");
  });

  it("gets /help", async () => {
    const { say } = world();
    await say("/help", BOB);
    const help = tg.last(BOB.id).text;
    for (const command of ["/start", "/status", "/target", "/guard", "/cap", "/unlink"]) expect(help).toContain(command);
    expect(help).toContain("Binance Spot Testnet");
    expect(help).toContain("preview, then confirm");
  });

  it("is told to use a private chat when the command comes from a group", async () => {
    const { bot, store } = world();
    await bot.handleUpdate(tg.groupTextUpdate(ALICE, -1001234567890, "/start") as unknown as TgUpdate);
    expect(tg.last(-1001234567890).text).toBe("DriftTap only works in a private chat with the bot.");
    // No pairing code is ever posted into a group.
    expect(tg.last(-1001234567890).text).not.toMatch(/\d{6}/);
    expect(store.getUserByChat(-1001234567890)).toBeNull();
  });
});

describe("commands of a linked chat", () => {
  it("/status shows the table, guard lines and buttons", async () => {
    const { link, say } = world();
    await link();
    for (const command of ["/status", "/STATUS", "/status@drifttap_test_bot", "  /status  "]) {
      await say(command);
      const reply = tg.last(ALICE.id);
      expect(reply.text, command).toMatch(/^DriftTap - Binance Spot Testnet\n/);
      expect(tg.buttons(reply)).toEqual(MAIN_BUTTONS);
    }
    const reply = tg.last(ALICE.id);
    const pre = reply.entities.find((e) => e.type === "pre");
    const table = reply.text.slice(pre?.offset ?? 0, (pre?.offset ?? 0) + (pre?.length ?? 0)).split("\n");
    expect(table[0]).toBe("ASSET     NOW TARGET  DRIFT");
    expect(table[1]).toBe("BTC     83.6%    50%  +33.6");
    expect(table[2]).toBe("ETH      2.3%    30%  -27.7");
    expect(table[3]).toBe("USDT    14.1%    20%   -5.9");
    expect(reply.text).toContain("Total $71,045.00");
    expect(reply.text).toContain("Max drift 33.6 pts (out of band, band 5)");
    expect(reply.text).toContain("BTC: 1 unprotected ($59,400.00)");
    expect(reply.text).toContain("Open orders: 0");
    expect(reply.text).toContain("Rule: stop -2% / take +4%, cap $2,000.00 per order");
  });

  it("answers plain text and unknown commands", async () => {
    const { link, say } = world();
    await link();
    await say("what now <b>?");
    expect(tg.last(ALICE.id).text).toBe("Send /status or /help.");
    await say("/<b>");
    expect(tg.last(ALICE.id).text).toBe("Unknown command. Send /help.");
    await say("/help");
    expect(tg.last(ALICE.id).text).toMatch(/^DriftTap runs rule-based tickets/);
  });

  it("/target accepts valid weights and shows the new status", async () => {
    const { link, say, store } = world();
    await link();
    await say("/target btc 40 eth 40 usdt 20");
    expect(store.getUserByChat(ALICE.id)?.settings.targets).toEqual({ BTC: 40, ETH: 40, USDT: 20 });
    const reply = tg.last(ALICE.id);
    expect(reply.text).toMatch(/^Targets set: BTC 40% \/ ETH 40% \/ USDT 20%\n\nDriftTap - /);
    expect(reply.text).toContain("BTC     83.6%    40%  +43.6");
    expect(tg.buttons(reply)).toEqual(MAIN_BUTTONS);
  });

  it("/target refuses a bad sum, a malformed list and markup in the arguments", async () => {
    const { link, say, store } = world();
    await link();
    const cases: [string, string][] = [
      ["/target BTC 50 ETH 30 USDT 10", "Weights must sum to 100 (got 90)"],
      ["/target", "Use pairs like: /target BTC 50 ETH 30 USDT 20"],
      ["/target BTC", "Use pairs like: /target BTC 50 ETH 30 USDT 20"],
      ["/target BTC 50 BTC 50", "BTC listed twice"],
      ["/target USDT 100", "Add at least one asset besides USDT"],
      ["/target BTC -5 USDT 105", "Invalid weight for BTC: -5"],
      ["/target <b> 50 ETH 50", "Invalid asset: <b>"],
      ["/target BTC <i>&amp; ETH 50", "Invalid weight for BTC: <i>&amp;"],
    ];
    for (const [command, expected] of cases) {
      await say(command);
      expect(tg.last(ALICE.id).text, command).toBe(expected);
    }
    expect(store.getUserByChat(ALICE.id)?.settings.targets).toEqual({ BTC: 50, ETH: 30, USDT: 20 });
  });

  it("/target refuses an asset the testnet does not list", async () => {
    const { link, say, store } = world();
    await link();
    binance.invalidSymbols.add("NOPEUSDT");
    await say("/target BTC 50 NOPE 30 USDT 20");
    expect(tg.last(ALICE.id).text).toBe("NOPEUSDT is not tradable on the Spot Testnet. Targets unchanged.");
    expect(store.getUserByChat(ALICE.id)?.settings.targets).toEqual({ BTC: 50, ETH: 30, USDT: 20 });
  });

  it("/target does not call an asset untradable when the exchange is just unreachable", async () => {
    const { link, say, store } = world();
    await link();
    binance.on["GET /api/v3/exchangeInfo"] = () => "network";
    await say("/target BTC 50 DOWN 30 USDT 20");
    expect(tg.last(ALICE.id).text).toBe(
      "Could not check DOWNUSDT on the Spot Testnet right now. Targets unchanged, try again.",
    );
    expect(store.getUserByChat(ALICE.id)?.settings.targets).toEqual({ BTC: 50, ETH: 30, USDT: 20 });
  });

  it("/target with the maximum of eight assets still fits one message", async () => {
    const { link, say } = world();
    await link();
    Object.assign(binance.prices, { BNBUSDT: 600, SOLUSDT: 150, XRPUSDT: 0.5, ADAUSDT: 0.4, DOGEUSDT: 0.1 });
    Object.assign(binance.balances, { DOGE: { free: 123456.789, locked: 0 }, XRP: { free: 5000, locked: 0 } });
    await say("/target BTC 20 ETH 20 BNB 10 SOL 10 XRP 10 ADA 10 DOGE 10 USDT 10");
    const reply = tg.last(ALICE.id);
    expect(reply.text).toMatch(/^Targets set: /);
    expect(reply.text).toContain("DOGE  ");
    expect(reply.html.length).toBeLessThan(2000);
    await say("/target BTC 20 ETH 20 BNB 10 SOL 10 XRP 10 ADA 10 DOGE 10 LTC 5 USDT 5");
    expect(tg.last(ALICE.id).text).toBe("At most 8 assets");
  });

  it("/guard sets the rule within its bounds", async () => {
    const { link, say, store } = world();
    await link();
    await say("/guard 3 6.5");
    expect(tg.last(ALICE.id).text).toBe("Guard rule set: stop -3% / take +6.5%");
    expect(tg.buttons(tg.last(ALICE.id))).toEqual(MAIN_BUTTONS);
    expect(store.getUserByChat(ALICE.id)?.settings.guard).toEqual({ stopPct: 3, takePct: 6.5 });
    const cases: [string, string][] = [
      ["/guard", "Use: /guard <stop %> <take %>, e.g. /guard 2 4"],
      ["/guard 2", "Use: /guard <stop %> <take %>, e.g. /guard 2 4"],
      ["/guard two four", "Use: /guard <stop %> <take %>, e.g. /guard 2 4"],
      ["/guard 0.5 4", "Stop must be 1..15 percent"],
      ["/guard 16 4", "Stop must be 1..15 percent"],
      ["/guard 2 0", "Take must be 1..50 percent"],
      ["/guard 2 51", "Take must be 1..50 percent"],
    ];
    for (const [command, expected] of cases) {
      await say(command);
      expect(tg.last(ALICE.id).text, command).toBe(expected);
    }
    expect(store.getUserByChat(ALICE.id)?.settings.guard).toEqual({ stopPct: 3, takePct: 6.5 });
  });

  it("/cap sets the cap within 10..5000", async () => {
    const { link, say, store } = world();
    await link();
    for (const [command, cap, shown] of [
      ["/cap 1500", 1500, "$1,500.00"],
      ["/cap 10", 10, "$10.00"],
      ["/cap 5000", 5000, "$5,000.00"],
      ["/cap 99.999", 100, "$100.00"],
    ] as const) {
      await say(command);
      expect(tg.last(ALICE.id).text, command).toBe(`Cap set: ${shown} per order`);
      expect(store.getUserByChat(ALICE.id)?.settings.capUsd).toBe(cap);
    }
    const cases: [string, string][] = [
      ["/cap", "Use: /cap <USDT>, e.g. /cap 2000"],
      ["/cap lots", "Use: /cap <USDT>, e.g. /cap 2000"],
      ["/cap 100 200", "Use: /cap <USDT>, e.g. /cap 2000"],
      ["/cap 9.99", "Cap must be 10..5000 USDT"],
      ["/cap 5000.01", "Cap must be 10..5000 USDT"],
      ["/cap -100", "Cap must be 10..5000 USDT"],
      ["/cap Infinity", "Use: /cap <USDT>, e.g. /cap 2000"],
    ];
    for (const [command, expected] of cases) {
      await say(command);
      expect(tg.last(ALICE.id).text, command).toBe(expected);
    }
    expect(store.getUserByChat(ALICE.id)?.settings.capUsd).toBe(100);
  });

  it("a settings command revokes a preview that is waiting for Confirm", async () => {
    const { link, say, tap } = world();
    await link();
    await say("/status");
    await tap(tg.last(ALICE.id), "Rebalance");
    const preview = tg.last(ALICE.id);
    await say("/cap 100");
    expect(await tap(preview, "Confirm")).toBe("Already handled or expired. Preview again if needed.");
    expect(binance.writes().length).toBe(0);
  });
});

describe("inline buttons", () => {
  it("Rebalance previews, Confirm executes once, a second Confirm tap is rejected", async () => {
    const { link, say, tap, tapUpdate, bot, answerOf, receipts } = world();
    await link();
    await say("/status");
    const status = tg.last(ALICE.id);
    expect(await tap(status, "Rebalance")).toBeUndefined();
    const preview = tg.last(ALICE.id);
    expect(preview.message_id).not.toBe(status.message_id);
    expect(preview.text).toMatch(/^Rebalance preview \(MARKET, testnet\)\n/);
    expect(preview.text).toContain("SELL 0.03367 BTC @ ~59,400 = $2,000.00");
    expect(preview.text).toMatch(/BUY [\d.]+ ETH @ ~1,645 = \$/);
    expect(preview.text).toMatch(/Max drift 33\.6 -> \d+\.\d pts/);
    expect(preview.text).toContain("Confirm within 30 seconds.");
    expect(tg.buttons(preview)).toEqual(["Confirm", "Dismiss"]);
    for (const button of preview.reply_markup.inline_keyboard.flat()) {
      expect(button.callback_data).toMatch(/^(cxr|dx):[0-9a-f]{16}$/);
    }
    expect(binance.writes().length).toBe(0);

    // Two taps leave the phone before the first one is handled.
    const first = tapUpdate(preview, "Confirm");
    const second = tapUpdate(preview, "Confirm");
    await bot.handleUpdate(first);
    expect(answerOf(first)).toBe("Done");
    expect(binance.writes().map((w) => w.params.get("side"))).toEqual(["SELL", "BUY"]);
    expect(tg.message(ALICE.id, preview.message_id).text).toBe("Rebalance: confirmed. Receipt below.");
    expect(tg.buttons(tg.message(ALICE.id, preview.message_id))).toEqual([]);

    await bot.handleUpdate(second);
    expect(answerOf(second)).toBe("Already handled or expired. Preview again if needed.");
    expect(binance.writes().length).toBe(2);
    expect(tg.message(ALICE.id, preview.message_id).text).toBe("Rebalance: confirmed. Receipt below.");
    // Clearing buttons that are already gone is the one tolerated Bot API error.
    expect(tg.errors.map((e) => e.method)).toEqual(["editMessageReplyMarkup"]);
    tg.errors = [];

    await tg.waitFor(() => receipts(ALICE.id, "REBALANCE via TELEGRAM").length > 0, "receipt");
    const [receipt, ...more] = receipts(ALICE.id, "REBALANCE via TELEGRAM");
    expect(more).toEqual([]);
    expect(receipt?.text).toMatch(/^REBALANCE via TELEGRAM - OK\nSOLD 0\.03367 BTC @ 59,400 = \$2,000\.00\nBOUGHT [\d.]+ ETH @ 1,645 = \$[\d,.]+\nOrder ids: 100, 101$/);
    expect(receipt && tg.buttons(receipt)).toEqual(MAIN_BUTTONS);
  });

  it("Guard previews an OCO, Confirm places it once, a second Confirm tap is rejected", async () => {
    const { link, say, tap, tapUpdate, bot, answerOf, receipts } = world();
    await link();
    await say("/status");
    expect(await tap(tg.last(ALICE.id), "Guard")).toBeUndefined();
    const preview = tg.last(ALICE.id);
    expect(preview.text).toMatch(/^Guard preview \(SELL OCO, testnet\)\n/);
    expect(preview.text).toMatch(/\n[\d.]+ BTC \(\$1,9\d\d\.\d\d\) at ref 59,400\n/);
    expect(preview.text).toContain("Stop 58,212 (-2%), limit ");
    expect(preview.text).toContain("Take 61,776 (+4%)");
    expect(tg.buttons(preview)).toEqual(["Confirm", "Dismiss"]);
    expect(preview.reply_markup.inline_keyboard[0]?.[0]?.callback_data).toMatch(/^cxg:[0-9a-f]{16}$/);

    const first = tapUpdate(preview, "Confirm");
    const second = tapUpdate(preview, "Confirm");
    await bot.handleUpdate(first);
    await bot.handleUpdate(second);
    expect(answerOf(first)).toBe("Done");
    expect(answerOf(second)).toBe("Already handled or expired. Preview again if needed.");
    expect(binance.writes().map((w) => w.path)).toEqual(["/api/v3/orderList/oco"]);
    expect(tg.message(ALICE.id, preview.message_id).text).toBe("Guard: confirmed. Receipt below.");
    tg.errors = [];

    await tg.waitFor(() => receipts(ALICE.id, "GUARD via TELEGRAM").length > 0, "receipt");
    const all = receipts(ALICE.id, "GUARD via TELEGRAM");
    expect(all.length).toBe(1);
    expect(all[0]?.text).toMatch(/^GUARD via TELEGRAM - OK\nGUARD [\d.]+ BTC: stop 58,212 \/ take 61,776\nOCO #777 placed \(-2% \/ \+4%\)\nOrder ids: 901, 902$/);
  });

  it("Dismiss drops the ticket and nothing is sent to the exchange", async () => {
    const { link, say, tap, tapUpdate, bot, answerOf } = world();
    await link();
    await say("/status");
    await tap(tg.last(ALICE.id), "Rebalance");
    const preview = tg.last(ALICE.id);
    const lateConfirm = tapUpdate(preview, "Confirm");
    expect(await tap(preview, "Dismiss")).toBe("Dismissed");
    expect(tg.message(ALICE.id, preview.message_id).text).toBe("Dismissed. Nothing was sent.");
    expect(tg.buttons(tg.message(ALICE.id, preview.message_id))).toEqual([]);
    await bot.handleUpdate(lateConfirm);
    expect(answerOf(lateConfirm)).toBe("Already handled or expired. Preview again if needed.");
    expect(tg.message(ALICE.id, preview.message_id).text).toBe("Dismissed. Nothing was sent.");
    expect(binance.writes().length).toBe(0);
    tg.errors = [];
  });

  it("only the newest preview can be confirmed", async () => {
    const { link, say, tap } = world();
    await link();
    await say("/status");
    const status = tg.last(ALICE.id);
    await tap(status, "Rebalance");
    const older = tg.last(ALICE.id);
    await tap(status, "Guard");
    const newer = tg.last(ALICE.id);
    expect(await tap(older, "Confirm")).toBe("Already handled or expired. Preview again if needed.");
    expect(tg.buttons(tg.message(ALICE.id, older.message_id))).toEqual([]);
    expect(tg.message(ALICE.id, older.message_id).text).toMatch(/^Rebalance preview/);
    expect(binance.writes().length).toBe(0);
    expect(await tap(newer, "Confirm")).toBe("Done");
    expect(binance.writes().map((w) => w.path)).toEqual(["/api/v3/orderList/oco"]);
  });

  it("a preview older than 30 seconds cannot be confirmed", async () => {
    const { link, say, tap } = world();
    await link();
    await say("/status");
    await tap(tg.last(ALICE.id), "Rebalance");
    const preview = tg.last(ALICE.id);
    const realNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 31_000);
    expect(await tap(preview, "Confirm")).toBe("Ticket expired. Preview again.");
    expect(tg.message(ALICE.id, preview.message_id).text).toBe("Not executed: Ticket expired. Preview again.");
    expect(tg.buttons(tg.message(ALICE.id, preview.message_id))).toEqual([]);
    expect(binance.writes().length).toBe(0);
  });

  it("Rebalance with nothing to do says so and sends no ticket", async () => {
    const { link, say, tap } = world();
    await link();
    setInBand();
    await say("/status");
    const status = tg.last(ALICE.id);
    expect(status.text).toContain("(in band, band 5)");
    expect(await tap(status, "Rebalance")).toBe("Portfolio is in band");
    const reply = tg.last(ALICE.id);
    expect(reply.text).toBe("Portfolio is in band");
    expect(tg.buttons(reply)).toEqual(MAIN_BUTTONS);
  });

  it("an exchange rejection full of markup still renders, in the preview message and in the receipt", async () => {
    const { link, say, tap, receipts } = world();
    await link();
    await say("/status");
    await tap(tg.last(ALICE.id), "Rebalance");
    const preview = tg.last(ALICE.id);
    const reason = `Filter failure: <LOT_SIZE> & "more" ${"x".repeat(300)}`;
    binance.on["POST /api/v3/order"] = () => ({ status: 400, body: { code: -1013, msg: reason } });
    const answer = await tap(preview, "Confirm");
    expect(answer).toContain("<LOT_SIZE> &");
    expect(answer?.length).toBeLessThanOrEqual(200);
    expect(tg.message(ALICE.id, preview.message_id).text).toContain(`Not executed: Binance: ${reason}`);
    await tg.waitFor(() => receipts(ALICE.id, "REBALANCE via TELEGRAM").length > 0, "receipt");
    const receipt = receipts(ALICE.id, "REBALANCE via TELEGRAM")[0];
    expect(receipt?.text).toContain("REBALANCE via TELEGRAM - FAILED\nSELL BTC failed: Binance: Filter failure: <LOT_SIZE> &");
  });

  it("Panic Cancel All cancels every open order in one tap", async () => {
    const { link, say, tap, receipts } = world();
    await link();
    const row = (symbol: string, orderId: number) => ({ symbol, orderId, orderListId: 5, side: "SELL", type: "LIMIT_MAKER", origQty: "0.03", executedQty: "0", price: "61800", stopPrice: "0", status: "NEW" });
    binance.openOrders = [row("BTCUSDT", 1), row("BTCUSDT", 2), row("ETHUSDT", 3)];
    await say("/status");
    const status = tg.last(ALICE.id);
    expect(status.text).toContain("Open orders: 3");
    expect(await tap(status, "Panic Cancel All")).toBe("Cancelled 3 order(s)");
    expect(binance.calls.filter((c) => c.method === "DELETE").map((c) => c.params.get("symbol"))).toEqual(["BTCUSDT", "ETHUSDT"]);
    await tg.waitFor(() => receipts(ALICE.id, "CANCEL ALL via TELEGRAM").length > 0, "receipt");
    expect(receipts(ALICE.id, "CANCEL ALL via TELEGRAM")[0]?.text).toBe(
      "CANCEL ALL via TELEGRAM - OK\nCANCELLED 3 open orders\nCANCELLED 2 on BTCUSDT\nCANCELLED 1 on ETHUSDT\nOrder ids: 1, 2, 3",
    );
    // A second tap is harmless.
    expect(await tap(status, "Panic Cancel All")).toBe("Cancelled 0 order(s)");
    await tg.waitFor(() => receipts(ALICE.id, "CANCEL ALL via TELEGRAM").length > 1, "second receipt");
    expect(receipts(ALICE.id, "CANCEL ALL via TELEGRAM")[1]?.text).toBe("CANCEL ALL via TELEGRAM - OK\nNo open orders");
  });

  it("Panic Cancel All also revokes a preview that is waiting", async () => {
    const { link, say, tap } = world();
    await link();
    await say("/status");
    const status = tg.last(ALICE.id);
    await tap(status, "Guard");
    const preview = tg.last(ALICE.id);
    await tap(status, "Panic Cancel All");
    expect(await tap(preview, "Confirm")).toBe("Already handled or expired. Preview again if needed.");
    expect(binance.writes().length).toBe(0);
  });

  it("Refresh updates a status message in place", async () => {
    const { link, say, tap } = world();
    await link();
    await say("/status");
    const status = tg.last(ALICE.id);
    const count = tg.chat(ALICE.id).length;
    setInBand();
    expect(await tap(status, "Refresh")).toBe("Refreshed");
    expect(tg.chat(ALICE.id).length).toBe(count);
    const refreshed = tg.message(ALICE.id, status.message_id);
    expect(refreshed.edits).toBe(1);
    expect(refreshed.text).toContain("Total $100,000.00");
    expect(refreshed.text).toContain("(in band, band 5)");
    expect(tg.buttons(refreshed)).toEqual(MAIN_BUTTONS);
  });

  it("Refresh on a receipt keeps the receipt and sends the status as a new message", async () => {
    const { link, say, tap, receipts } = world();
    await link();
    await say("/status");
    await tap(tg.last(ALICE.id), "Panic Cancel All");
    await tg.waitFor(() => receipts(ALICE.id, "CANCEL ALL via TELEGRAM").length > 0, "receipt");
    const receipt = receipts(ALICE.id, "CANCEL ALL via TELEGRAM")[0] as StoredMessage;
    expect(await tap(receipt, "Refresh")).toBe("Refreshed");
    expect(tg.message(ALICE.id, receipt.message_id).text).toBe("CANCEL ALL via TELEGRAM - OK\nNo open orders");
    expect(tg.message(ALICE.id, receipt.message_id).edits).toBe(0);
    expect(tg.last(ALICE.id).text).toMatch(/^DriftTap - Binance Spot Testnet/);
    expect(tg.last(ALICE.id).message_id).toBeGreaterThan(receipt.message_id);
  });

  it("an unknown or empty callback is answered and does nothing", async () => {
    const { link, say, bot, tapUpdate, answerOf } = world();
    await link();
    await say("/status");
    const status = tg.last(ALICE.id);
    // The snapshot is taken once: a stale Confirm strips the buttons from the live message.
    const snapshot = structuredClone(status);
    for (const data of ["zz", "", "cxr", "cxr:nope", "dx:nope"]) {
      const update = tapUpdate(snapshot, "Refresh");
      if (update.callback_query) update.callback_query.data = data;
      await bot.handleUpdate(update);
      answerOf(update);
    }
    expect(binance.writes().length).toBe(0);
    tg.errors = [];
  });
});

describe("receipts for executions that did not come from Telegram", () => {
  it("pushes the receipt of a glasses rebalance, guard and cancel-all to the linked chat", async () => {
    const { link, post, receipts } = world();
    const { token } = await link();
    const before = tg.chat(ALICE.id).length;

    const ticket = (await (await post("/api/rebalance/preview", token)).json()) as RebalanceTicket;
    // A preview alone tells the chat nothing.
    expect(tg.chat(ALICE.id).length).toBe(before);
    const executed = await post("/api/rebalance/execute", token, { ticketId: ticket.ticketId });
    expect(executed.status).toBe(200);
    const { receipt } = (await executed.json()) as ExecuteResponse;
    expect(receipt.source).toBe("GLASSES");
    await tg.waitFor(() => receipts(ALICE.id, "REBALANCE via GLASSES").length > 0, "rebalance receipt");
    const pushed = receipts(ALICE.id, "REBALANCE via GLASSES")[0];
    expect(pushed?.text).toBe(["REBALANCE via GLASSES - OK", ...receipt.lines, "Order ids: 100, 101"].join("\n"));
    expect(pushed && tg.buttons(pushed)).toEqual(MAIN_BUTTONS);

    const guard = (await (await post("/api/guard/preview", token, {})).json()) as { ticketId: string };
    expect((await post("/api/guard/execute", token, { ticketId: guard.ticketId })).status).toBe(200);
    await tg.waitFor(() => receipts(ALICE.id, "GUARD via GLASSES").length > 0, "guard receipt");
    expect(receipts(ALICE.id, "GUARD via GLASSES")[0]?.text).toContain("OCO #777 placed");

    expect((await post("/api/orders/cancel-all", token)).status).toBe(200);
    await tg.waitFor(() => receipts(ALICE.id, "CANCEL ALL via GLASSES").length > 0, "cancel receipt");
    expect(tg.chat(ALICE.id).length).toBe(before + 3);
    // Every push went to the linked chat and nowhere else.
    expect(new Set(tg.callsOf("sendMessage").map((c) => c.body.chat_id))).toEqual(new Set([ALICE.id]));
  });

  it("a failed push never breaks the execution and never logs the token", async () => {
    const { link, post, receipts } = world();
    const { token } = await link();
    const ticket = (await (await post("/api/rebalance/preview", token)).json()) as RebalanceTicket;
    tg.fail.sendMessage = "Forbidden: bot was blocked by the user";
    expect((await post("/api/rebalance/execute", token, { ticketId: ticket.ticketId })).status).toBe(200);
    await tg.waitFor(() => tg.errors.length > 0, "rejected push");
    tg.fail.sendMessage = "network";
    expect((await post("/api/orders/cancel-all", token)).status).toBe(200);
    await tg.waitFor(() => logs.filter((l) => l.includes("send failed")).length >= 2, "second failure log");
    expect(logs.join("\n")).toContain("send failed: Telegram sendMessage: Forbidden: bot was blocked by the user");
    expect(logs.join("\n")).not.toContain("api.telegram.org");
    expect(receipts(ALICE.id, "REBALANCE").length).toBe(0);
    tg.errors = [];
  });

  it("sends nothing for a dev pairing without a chat", async () => {
    const { core, store } = world();
    const pair = await core.pair(store.createPairCode({ chatId: 0, username: null, firstName: null }, 60_000), KEY, SECRET);
    const user = store.userForToken(pair.token);
    expect(user).not.toBeNull();
    if (user) await core.cancelAll(user, "GLASSES");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(tg.calls.length).toBe(0);
  });
});

describe("watcher alerts", () => {
  it("fires once on a crossing, stays quiet, re-arms in band and fires again", async () => {
    const { link, watcher, store } = world();
    await link();
    const count = () => tg.chat(ALICE.id).length;
    const before = count();

    await watcher.tick();
    expect(count()).toBe(before + 1);
    const alert = tg.last(ALICE.id);
    expect(alert.text).toBe(
      [
        "Drift alert: max drift 33.6 pts is above your 5 pt band.",
        "BTC is at 83.6% vs target 50%.",
        "Unprotected position: 1 BTC ($59,400.00) has no open OCO.",
        "Unprotected position: 1 ETH ($1,645.00) has no open OCO.",
      ].join("\n"),
    );
    expect(tg.buttons(alert)).toEqual(MAIN_BUTTONS);
    expect(store.getUserByChat(ALICE.id)?.alert).toEqual({ driftAbove: true, unprotected: ["BTC", "ETH"] });

    // Still out of band: no repeat, however often it is sampled.
    await watcher.tick();
    await watcher.tick();
    expect(count()).toBe(before + 1);

    // Back in band: silent, and the alert re-arms.
    setInBand();
    await watcher.tick();
    expect(count()).toBe(before + 1);
    expect(store.getUserByChat(ALICE.id)?.alert.driftAbove).toBe(false);

    // Crossing again: one new alert, drift only (the positions were already reported).
    binance.prices.BTCUSDT = 80000;
    await watcher.tick();
    expect(count()).toBe(before + 2);
    expect(tg.last(ALICE.id).text).toMatch(/^Drift alert: max drift \d+\.\d pts is above your 5 pt band\.\nBTC is at \d+\.\d% vs target 50%\.$/);
    await watcher.tick();
    expect(count()).toBe(before + 2);
    expect(store.getUserByChat(ALICE.id)?.driftHistory.length).toBe(6); // one sample per tick
  });

  it("retries an alert that Telegram did not accept", async () => {
    const { link, watcher, store } = world();
    await link();
    const before = tg.chat(ALICE.id).length;
    tg.fail.sendMessage = "Too Many Requests: retry after 5";
    await watcher.tick();
    expect(tg.chat(ALICE.id).length).toBe(before);
    expect(store.getUserByChat(ALICE.id)?.alert).toEqual({ driftAbove: false, unprotected: [] });
    tg.fail = {};
    tg.errors = [];
    await watcher.tick();
    expect(tg.chat(ALICE.id).length).toBe(before + 1);
    expect(tg.last(ALICE.id).text).toMatch(/^Drift alert/);
  });

  it("the alert buttons work like the status buttons", async () => {
    const { link, watcher, tap } = world();
    await link();
    await watcher.tick();
    const alert = tg.last(ALICE.id);
    await tap(alert, "Rebalance");
    expect(tg.last(ALICE.id).text).toMatch(/^Rebalance preview/);
    // The alert itself is still in the chat as it was.
    expect(tg.message(ALICE.id, alert.message_id).text).toMatch(/^Drift alert/);
  });

  it("alerts each linked chat about its own account only", async () => {
    const { link, watcher } = world();
    await link(ALICE);
    await link(BOB);
    await watcher.tick();
    expect(tg.last(ALICE.id).text).toMatch(/^Drift alert/);
    expect(tg.last(BOB.id).text).toMatch(/^Drift alert/);
    expect(tg.chat(ALICE.id).filter((m) => m.text.startsWith("Drift alert")).length).toBe(1);
    expect(tg.chat(BOB.id).filter((m) => m.text.startsWith("Drift alert")).length).toBe(1);
  });
});

describe("long polling loop", () => {
  it("registers the commands, handles a whole session from getUpdates and persists the offset", async () => {
    const { bot, store, app, receipts } = world();
    await bot.start();
    try {
      expect(tg.callsOf("deleteWebhook").length).toBe(1);
      expect(tg.commands.map((c) => c.command)).toEqual(["start", "status", "target", "guard", "cap", "unlink", "help"]);

      tg.deliver(tg.textUpdate(ALICE, "/start"));
      await tg.waitFor(() => tg.chat(ALICE.id).length === 1, "pairing code");
      const code = /\b\d{6}\b/.exec(tg.last(ALICE.id).text)?.[0] ?? "";
      const paired = await app.request("/api/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, apiKey: KEY, apiSecret: SECRET }),
      });
      expect(paired.status).toBe(200);

      tg.deliver(tg.textUpdate(ALICE, "/status"));
      await tg.waitFor(() => tg.chat(ALICE.id).length === 2, "status");
      tg.deliver(tg.tapUpdate(ALICE, tg.last(ALICE.id), "Rebalance"));
      await tg.waitFor(() => tg.chat(ALICE.id).length === 3, "preview");
      const preview = tg.last(ALICE.id);

      // A double tap arrives as two updates in one getUpdates batch.
      const first = tg.tapUpdate(ALICE, preview, "Confirm");
      const second = tg.tapUpdate(ALICE, preview, "Confirm");
      tg.deliver(first, second);
      await tg.waitFor(() => tg.answers.size === 3, "both confirm taps answered");
      await tg.waitFor(() => receipts(ALICE.id, "REBALANCE via TELEGRAM").length > 0, "receipt");
      expect(binance.writes().length).toBe(2);
      expect(receipts(ALICE.id, "REBALANCE via TELEGRAM").length).toBe(1);
      expect([...tg.answers.values()]).toEqual([undefined, "Done", "Already handled or expired. Preview again if needed."]);

      const lastId = Number(second.update_id);
      await tg.waitFor(() => store.telegramOffset === lastId + 1, "offset saved");
      const polls = tg.callsOf("getUpdates");
      expect(polls.at(-1)?.body).toMatchObject({ offset: lastId + 1, allowed_updates: ["message", "callback_query"] });
      expect(tg.pendingUpdates).toBe(0);
    } finally {
      bot.stop();
    }
    tg.errors = [];
  });

  it("keeps polling after an update whose handler throws", async () => {
    const { bot, store } = world();
    await bot.start();
    try {
      // Malformed update: a callback query without the mandatory "from".
      tg.deliver({ update_id: 1, callback_query: { id: "x" } }, tg.textUpdate(BOB, "/help"));
      await tg.waitFor(() => tg.chat(BOB.id).length === 1, "help after the bad update");
      expect(logs.some((l) => l.includes("handler error: INTERNAL"))).toBe(true);
      await tg.waitFor(() => store.telegramOffset > 1, "offset saved");
    } finally {
      bot.stop();
    }
  });

  it("does nothing without a token", async () => {
    const { core } = world();
    const disabled = new TelegramBot("", core);
    await disabled.start();
    expect(await disabled.send(ALICE.id, "x")).toBe(false);
    expect(tg.calls.length).toBe(0);
  });
});
