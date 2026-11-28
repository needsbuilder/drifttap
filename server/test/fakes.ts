/**
 * In-process fakes shared by the test files. Nothing leaves the process.
 *  - FakeBinance: scripted Spot Testnet REST API.
 *  - FakeTelegram: scripted Bot API that validates requests as strictly as the
 *    documentation states them (HTML entities, 4096 characters, 64-byte
 *    callback data, 200-character callback answers) and builds updates in the
 *    exact shape the Bot API delivers them.
 */
import { expect } from "vitest";

export interface Call {
  method: string;
  path: string;
  params: URLSearchParams;
}

export type Reply = { status?: number; body: unknown } | "network";

/** Scripted exchange. Tests override single routes through `on`. */
export class FakeBinance {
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
  /** Symbols the exchange does not list: exchangeInfo answers -1121 for them. */
  invalidSymbols = new Set<string>();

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
        if (this.invalidSymbols.has(symbol)) return { status: 400, body: { code: -1121, msg: "Invalid symbol." } };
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


/* ---------- Telegram ---------- */

export interface TgEntity {
  type: string;
  offset: number;
  length: number;
}
export interface TgButton {
  text: string;
  callback_data: string;
}
export interface TgKeyboard {
  inline_keyboard: TgButton[][];
}
/** A message as the fake server stores it. */
export interface StoredMessage {
  message_id: number;
  chat_id: number;
  date: number;
  /** Text as sent (HTML source). */
  html: string;
  /** Text as the user sees it, after entity parsing. */
  text: string;
  entities: TgEntity[];
  reply_markup: TgKeyboard;
  edits: number;
}
export interface TgCall {
  method: string;
  body: Record<string, unknown>;
}
export interface TgPerson {
  id: number;
  first_name: string;
  username?: string;
}

const HTML_TAGS: Record<string, string> = {
  b: "bold",
  strong: "bold",
  i: "italic",
  em: "italic",
  u: "underline",
  ins: "underline",
  s: "strikethrough",
  strike: "strikethrough",
  del: "strikethrough",
  code: "code",
  pre: "pre",
  a: "text_link",
  blockquote: "blockquote",
  "tg-spoiler": "spoiler",
};
const NAMED_ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"' };

/**
 * Parses Telegram HTML the strict way the documentation describes it: only the
 * supported tags, properly nested, and every other "<", ">" and "&" written as
 * an entity. Throws with a Telegram-style description on anything else.
 */
export function parseTelegramHtml(html: string): { text: string; entities: TgEntity[] } {
  let text = "";
  const entities: TgEntity[] = [];
  const open: { tag: string; offset: number }[] = [];
  const fail = (what: string, at: number): never => {
    throw new Error(`Bad Request: can't parse entities: ${what} at byte offset ${at}`);
  };
  let i = 0;
  while (i < html.length) {
    const ch = html[i] as string;
    if (ch === "<") {
      const end = html.indexOf(">", i);
      if (end < 0) fail("Unclosed start tag", i);
      const inner = html.slice(i + 1, end);
      const closing = inner.startsWith("/");
      const match = /^([a-z][a-z0-9-]*)(\s[^<>]*)?$/.exec(closing ? inner.slice(1) : inner);
      const tag = match?.[1] ?? "";
      if (!match || !(tag in HTML_TAGS)) fail(`Unsupported start tag "${inner.split(/\s/)[0] ?? ""}"`, i);
      if (closing) {
        const last = open.pop();
        if (!last || last.tag !== tag) fail(`Unexpected end tag "${tag}"`, i);
        else if (text.length > last.offset) {
          entities.push({ type: HTML_TAGS[tag] as string, offset: last.offset, length: text.length - last.offset });
        }
      } else {
        open.push({ tag, offset: text.length });
      }
      i = end + 1;
    } else if (ch === ">") {
      fail('Character ">" must be written as &gt;', i);
    } else if (ch === "&") {
      const match = /^&(?:(lt|gt|amp|quot)|#(\d{1,7})|#x([0-9a-fA-F]{1,6}));/.exec(html.slice(i, i + 12));
      if (!match) fail('Character "&" must be written as &amp;', i);
      else {
        text += match[1]
          ? (NAMED_ENTITIES[match[1]] as string)
          : String.fromCodePoint(match[2] ? Number(match[2]) : parseInt(match[3] as string, 16));
        i += match[0].length;
      }
    } else {
      text += ch;
      i += 1;
    }
  }
  const unclosed = open.pop();
  if (unclosed) fail(`Can't find end tag corresponding to start tag "${unclosed.tag}"`, html.length);
  entities.sort((a, b) => a.offset - b.offset || b.length - a.length);
  return { text, entities };
}

export const FAKE_BOT_TOKEN = "123456789:TEST-fake-token-for-vitest-only";
const BOT_USER = { id: 123456789, is_bot: true, first_name: "DriftTap", username: "drifttap_test_bot" };

class TgApiError extends Error {
  readonly errorCode: number;
  constructor(errorCode: number, description: string) {
    super(description);
    this.errorCode = errorCode;
  }
}

export class FakeTelegram {
  /** Every request, in order. */
  calls: TgCall[] = [];
  /** Every request the fake answered with ok: false. The bot swallows most of these, so tests assert on this list. */
  errors: { method: string; description: string }[] = [];
  /** Forces the next requests of a method to fail with this description (cleared by the test). */
  fail: Partial<Record<string, string>> = {};
  commands: { command: string; description: string }[] = [];
  /** Callback answers by callback query id. */
  answers = new Map<string, string | undefined>();
  readonly #messages = new Map<string, StoredMessage>();
  readonly #nextMessageId = new Map<number, number>();
  readonly #openQueries = new Set<string>();
  #nextUpdateId = 870_000_001;
  #nextQueryId = 1;
  #pending: Record<string, unknown>[] = [];
  #wake: (() => void) | null = null;
  #clock = 1_764_360_000;

  /* ----- reading what the bot did ----- */

  /** Bot messages currently in a chat, oldest first. */
  chat(chatId: number): StoredMessage[] {
    return [...this.#messages.values()].filter((m) => m.chat_id === chatId).sort((a, b) => a.message_id - b.message_id);
  }

  last(chatId: number): StoredMessage {
    const message = this.chat(chatId).at(-1);
    if (!message) throw new Error(`No bot message in chat ${chatId}`);
    return message;
  }

  message(chatId: number, messageId: number): StoredMessage {
    const message = this.#messages.get(`${chatId}:${messageId}`);
    if (!message) throw new Error(`No message ${messageId} in chat ${chatId}`);
    return message;
  }

  buttons(message: StoredMessage): string[] {
    return message.reply_markup.inline_keyboard.flat().map((b) => b.text);
  }

  callsOf(method: string): TgCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  /** Polls until the condition holds. Used for sends the code does not await (receipt pushes). */
  async waitFor(condition: () => boolean, what = "condition", timeoutMs = 2000): Promise<void> {
    const started = Date.now();
    while (!condition()) {
      if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }

  /* ----- building updates, shaped exactly as the Bot API sends them ----- */

  #messageId(chatId: number): number {
    const id = this.#nextMessageId.get(chatId) ?? 1;
    this.#nextMessageId.set(chatId, id + 1);
    return id;
  }

  #from(person: TgPerson): Record<string, unknown> {
    return {
      id: person.id,
      is_bot: false,
      first_name: person.first_name,
      ...(person.username ? { username: person.username } : {}),
      language_code: "en",
    };
  }

  /** A text message in the private chat of `person` with the bot. Commands carry a bot_command entity. */
  textUpdate(person: TgPerson, text: string): Record<string, unknown> {
    const command = /^\/[A-Za-z0-9_]{1,32}(@[A-Za-z0-9_]+)?/.exec(text);
    return {
      update_id: this.#nextUpdateId++,
      message: {
        message_id: this.#messageId(person.id),
        from: this.#from(person),
        chat: {
          id: person.id,
          first_name: person.first_name,
          ...(person.username ? { username: person.username } : {}),
          type: "private",
        },
        date: this.#clock++,
        text,
        ...(command ? { entities: [{ offset: 0, length: command[0].length, type: "bot_command" }] } : {}),
      },
    };
  }

  /** A command typed in a group chat. */
  groupTextUpdate(person: TgPerson, groupId: number, text: string): Record<string, unknown> {
    const update = this.textUpdate(person, text) as { message: Record<string, unknown> };
    update.message.chat = { id: groupId, title: "Some group", type: "supergroup" };
    return update;
  }

  /**
   * A tap on an inline button of a bot message. The message is embedded as it
   * looks right now, so an update built before an edit behaves like a second
   * tap that was already on its way.
   */
  tapUpdate(person: TgPerson, message: StoredMessage, buttonText: string): Record<string, unknown> {
    const button = message.reply_markup.inline_keyboard.flat().find((b) => b.text === buttonText);
    if (!button) throw new Error(`Message ${message.message_id} has no "${buttonText}" button`);
    const id = String(4_000_000_000_000_000 + this.#nextQueryId++);
    this.#openQueries.add(id);
    return {
      update_id: this.#nextUpdateId++,
      callback_query: {
        id,
        from: this.#from(person),
        message: {
          message_id: message.message_id,
          from: BOT_USER,
          chat: {
            id: message.chat_id,
            first_name: person.first_name,
            ...(person.username ? { username: person.username } : {}),
            type: "private",
          },
          date: message.date,
          ...(message.edits > 0 ? { edit_date: this.#clock } : {}),
          text: message.text,
          ...(message.entities.length > 0 ? { entities: structuredClone(message.entities) } : {}),
          reply_markup: structuredClone(message.reply_markup),
        },
        chat_instance: "-7129480139281043211",
        data: button.callback_data,
      },
    };
  }

  /** Queues updates for the long-polling loop (getUpdates). */
  deliver(...updates: Record<string, unknown>[]): void {
    this.#pending.push(...updates);
    this.#wake?.();
  }

  get pendingUpdates(): number {
    return this.#pending.length;
  }

  /* ----- the Bot API ----- */

  #keyboard(raw: unknown): TgKeyboard {
    if (raw === undefined) return { inline_keyboard: [] };
    const rows = (raw as TgKeyboard).inline_keyboard;
    if (!Array.isArray(rows)) throw new TgApiError(400, "Bad Request: object expected as reply markup");
    for (const row of rows) {
      for (const button of row) {
        if (typeof button.text !== "string" || button.text.length === 0) {
          throw new TgApiError(400, "Bad Request: inline keyboard button text is empty");
        }
        const bytes = Buffer.byteLength(button.callback_data ?? "", "utf8");
        if (bytes < 1 || bytes > 64) throw new TgApiError(400, "Bad Request: BUTTON_DATA_INVALID");
      }
    }
    return structuredClone({ inline_keyboard: rows });
  }

  #text(body: Record<string, unknown>): { html: string; text: string; entities: TgEntity[] } {
    const html = body.text;
    if (typeof html !== "string" || html.length === 0) throw new TgApiError(400, "Bad Request: message text is empty");
    // The real limit applies after entity parsing; the source is checked too, which is stricter.
    if (html.length > 4096) throw new TgApiError(400, "Bad Request: message is too long");
    if (body.parse_mode === undefined) return { html, text: html, entities: [] };
    if (body.parse_mode !== "HTML") throw new TgApiError(400, `Bad Request: unsupported parse_mode in this fake`);
    try {
      const parsed = parseTelegramHtml(html);
      if (parsed.text.trim().length === 0) throw new Error("Bad Request: message text is empty");
      return { html, ...parsed };
    } catch (error) {
      throw new TgApiError(400, (error as Error).message);
    }
  }

  #toApiMessage(message: StoredMessage): Record<string, unknown> {
    return {
      message_id: message.message_id,
      from: BOT_USER,
      chat: { id: message.chat_id, type: "private" },
      date: message.date,
      text: message.text,
      ...(message.entities.length > 0 ? { entities: message.entities } : {}),
      ...(message.reply_markup.inline_keyboard.length > 0 ? { reply_markup: message.reply_markup } : {}),
    };
  }

  #existing(body: Record<string, unknown>): StoredMessage {
    const message = this.#messages.get(`${String(body.chat_id)}:${String(body.message_id)}`);
    if (!message) throw new TgApiError(400, "Bad Request: message to edit not found");
    return message;
  }

  async #dispatch(method: string, body: Record<string, unknown>, signal: AbortSignal | null): Promise<unknown> {
    const forced = this.fail[method];
    if (forced) throw new TgApiError(forced.startsWith("Forbidden") ? 403 : 400, forced);
    switch (method) {
      case "deleteWebhook":
        return true;
      case "setMyCommands": {
        const commands = body.commands as { command: string; description: string }[];
        for (const c of commands) {
          if (!/^[a-z0-9_]{1,32}$/.test(c.command)) throw new TgApiError(400, "Bad Request: BOT_COMMAND_INVALID");
          if (c.description.length < 1 || c.description.length > 256) {
            throw new TgApiError(400, "Bad Request: BOT_COMMAND_DESCRIPTION_INVALID");
          }
        }
        if (commands.length > 100) throw new TgApiError(400, "Bad Request: BOT_COMMANDS_TOO_MUCH");
        this.commands = commands;
        return true;
      }
      case "getUpdates": {
        const offset = Number(body.offset ?? 0);
        // Confirming an offset drops every older update, as the real API does.
        this.#pending = this.#pending.filter((u) => Number(u.update_id) >= offset);
        if (this.#pending.length === 0) {
          await new Promise<void>((resolve, reject) => {
            this.#wake = resolve;
            signal?.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
          });
          this.#wake = null;
        }
        return structuredClone(this.#pending);
      }
      case "sendMessage": {
        const chatId = body.chat_id;
        if (typeof chatId !== "number" || !Number.isInteger(chatId)) throw new TgApiError(400, "Bad Request: chat not found");
        const parsed = this.#text(body);
        const message: StoredMessage = {
          message_id: this.#messageId(chatId),
          chat_id: chatId,
          date: this.#clock++,
          ...parsed,
          reply_markup: this.#keyboard(body.reply_markup),
          edits: 0,
        };
        this.#messages.set(`${chatId}:${message.message_id}`, message);
        return this.#toApiMessage(message);
      }
      case "editMessageText": {
        const message = this.#existing(body);
        const parsed = this.#text(body);
        const keyboard = this.#keyboard(body.reply_markup);
        if (parsed.text === message.text && JSON.stringify(keyboard) === JSON.stringify(message.reply_markup)) {
          throw new TgApiError(
            400,
            "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message",
          );
        }
        Object.assign(message, parsed, { reply_markup: keyboard, edits: message.edits + 1 });
        return this.#toApiMessage(message);
      }
      case "editMessageReplyMarkup": {
        const message = this.#existing(body);
        const keyboard = this.#keyboard(body.reply_markup);
        if (JSON.stringify(keyboard) === JSON.stringify(message.reply_markup)) {
          throw new TgApiError(400, "Bad Request: message is not modified");
        }
        message.reply_markup = keyboard;
        message.edits += 1;
        return this.#toApiMessage(message);
      }
      case "answerCallbackQuery": {
        const id = String(body.callback_query_id);
        if (!this.#openQueries.delete(id)) {
          throw new TgApiError(400, "Bad Request: query is too old and response timeout expired or query ID is invalid");
        }
        const text = body.text as string | undefined;
        if (text !== undefined && (text.length === 0 || text.length > 200)) {
          throw new TgApiError(400, "Bad Request: MESSAGE_TOO_LONG");
        }
        this.answers.set(id, text);
        return true;
      }
      default:
        throw new TgApiError(404, "Not Found: method not found");
    }
  }

  fetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(url.pathname);
    expect(url.origin).toBe("https://api.telegram.org");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    if (!match || match[1] !== FAKE_BOT_TOKEN) {
      return new Response(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }), { status: 401 });
    }
    const method = match[2] as string;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    this.calls.push({ method, body });
    // A transport failure whose message carries the URL, token included, as undici errors can.
    if (this.fail[method] === "network") throw new TypeError(`fetch failed: ${url.href}`);
    try {
      const result = await this.#dispatch(method, body, init?.signal ?? null);
      return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    } catch (error) {
      if (!(error instanceof TgApiError)) throw error;
      this.errors.push({ method, description: error.message });
      return new Response(JSON.stringify({ ok: false, error_code: error.errorCode, description: error.message }), {
        status: error.errorCode,
      });
    }
  };
}

/** One fetch for both fakes, routed by host, as the single global fetch the server code uses. */
export function routeFetch(binance: FakeBinance, telegram: FakeTelegram): typeof fetch {
  return (async (input: string | URL, init?: RequestInit) =>
    new URL(String(input)).host === "api.telegram.org" ? telegram.fetch(input, init) : binance.fetch(input, init)) as typeof fetch;
}
