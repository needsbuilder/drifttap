/**
 * Telegram bot over long polling (getUpdates). No webhook, no SDK.
 * Writes from Telegram go through the same two-step tickets as the glasses.
 */
import type { GuardTicket, RebalanceTicket, Receipt, StateResponse } from "../../shared/api.ts";
import { getSymbolFilters } from "./binance.ts";
import { Core, PAIR_CODE_TTL_MS, fmtNum, fmtPrice, fmtUsd } from "./core.ts";
import { QUOTE, parseCap, parseGuardRule, parseTargets, symbolFor, tradedAssets } from "./domain.ts";
import { log } from "./env.ts";
import { toAppError } from "./errors.ts";
import type { UserRecord } from "./store.ts";

const API = "https://api.telegram.org";
const POLL_TIMEOUT_S = 25;

interface TgUser {
  id: number;
  username?: string;
  first_name?: string;
}
interface TgMessage {
  message_id: number;
  chat: { id: number; type: string };
  from?: TgUser;
  text?: string;
}
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: { id: string; from: TgUser; data?: string; message?: TgMessage };
}
type Button = { text: string; callback_data: string };
type Keyboard = { inline_keyboard: Button[][] };

const COMMANDS = [
  { command: "start", description: "Link your glasses (get a pairing code)" },
  { command: "status", description: "Balances, drift and guard status" },
  { command: "target", description: "Set target weights: /target BTC 50 ETH 30 USDT 20" },
  { command: "guard", description: "Set the guard rule: /guard 2 4 (stop %, take %)" },
  { command: "cap", description: "Set the per-order cap in USDT: /cap 2000" },
  { command: "unlink", description: "Delete your stored key and sessions" },
  { command: "help", description: "How DriftTap works" },
];

const HELP = [
  "<b>DriftTap</b> runs rule-based tickets on <b>Binance Spot Testnet</b> only.",
  "",
  "/start - link your glasses with a 6-digit code",
  "/status - balances, drift and guard status",
  "/target BTC 50 ETH 30 USDT 20 - target weights (sum 100)",
  "/guard 2 4 - guard rule: stop 2% below, take 4% above",
  "/cap 2000 - cap for any single order, in USDT (10..5000)",
  "/unlink - delete your stored key and sessions",
  "",
  "Every write is two-step: preview, then confirm. Testnet funds only. Nothing here is investment advice.",
].join("\n");

/** First line of every status message. Refresh uses it to tell a status message from a receipt. */
const STATUS_TITLE = "DriftTap - Binance Spot Testnet";

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const MAIN_KEYBOARD: Keyboard = {
  inline_keyboard: [
    [
      { text: "Rebalance", callback_data: "rb" },
      { text: "Guard", callback_data: "gd" },
    ],
    [
      { text: "Panic Cancel All", callback_data: "pc" },
      { text: "Refresh", callback_data: "rf" },
    ],
  ],
};

/** The ticket kind travels in the button, so a confirm is routed even after the ticket is gone. */
function confirmKeyboard(ticketId: string, kind: "REBALANCE" | "GUARD"): Keyboard {
  return {
    inline_keyboard: [
      [
        { text: "Confirm", callback_data: `${kind === "GUARD" ? "cxg" : "cxr"}:${ticketId}` },
        { text: "Dismiss", callback_data: `dx:${ticketId}` },
      ],
    ],
  };
}

export function renderStatus(state: StateResponse): string {
  const rows = state.portfolio.assets.map((row) => {
    const drift = `${row.driftPct >= 0 ? "+" : ""}${row.driftPct.toFixed(1)}`;
    return `${row.asset.padEnd(6)}${`${row.weightPct.toFixed(1)}%`.padStart(7)}${`${row.targetPct}%`.padStart(7)}${drift.padStart(7)}`;
  });
  const table = [`${"ASSET".padEnd(6)}${"NOW".padStart(7)}${"TARGET".padStart(7)}${"DRIFT".padStart(7)}`, ...rows].join("\n");
  const guardLines = state.guard.positions.map((p) =>
    p.protected
      ? `${p.asset}: protected (${fmtNum(p.protectedQty)} in OCO)`
      : `${p.asset}: ${fmtNum(p.unprotectedQty)} unprotected (${fmtUsd(p.unprotectedUsd)})`,
  );
  const { settings, portfolio } = state;
  return [
    `<b>DriftTap</b>${STATUS_TITLE.slice("DriftTap".length)}`,
    `<pre>${escapeHtml(table)}</pre>`,
    `Total ${fmtUsd(portfolio.totalUsd)}`,
    `Max drift ${portfolio.maxDriftPct.toFixed(1)} pts (${portfolio.inBand ? "in band" : "out of band"}, band ${settings.driftThresholdPct})`,
    "",
    "<b>Guard</b>",
    ...(guardLines.length > 0 ? guardLines : ["No positions"]),
    `Open orders: ${state.openOrders.length}`,
    "",
    `Rule: stop -${settings.guard.stopPct}% / take +${settings.guard.takePct}%, cap ${fmtUsd(settings.capUsd)} per order`,
    `Updated ${new Date(state.updatedAt).toISOString().slice(11, 19)} UTC`,
  ].join("\n");
}

export function renderRebalancePreview(ticket: RebalanceTicket): string {
  const orders = ticket.orders.map(
    (o) => `${o.side} ${fmtNum(o.qty)} ${o.symbol.slice(0, -QUOTE.length)} @ ~${fmtPrice(o.estPrice)} = ${fmtUsd(o.estUsd)}`,
  );
  return [
    "<b>Rebalance preview</b> (MARKET, testnet)",
    ...orders.map(escapeHtml),
    // A bare ">" is not valid in Telegram HTML, so the arrow is written as an entity.
    `Max drift ${ticket.maxDriftBefore.toFixed(1)} -&gt; ${ticket.maxDriftAfter.toFixed(1)} pts`,
    ...(ticket.capped ? [`About ${ticket.stepsRemaining} more step(s) after this one`] : []),
    ...ticket.notes.map(escapeHtml),
    "Confirm within 30 seconds.",
  ].join("\n");
}

export function renderGuardPreview(ticket: GuardTicket): string {
  return [
    "<b>Guard preview</b> (SELL OCO, testnet)",
    `${fmtNum(ticket.qty)} ${ticket.asset} (${fmtUsd(ticket.estUsd)}) at ref ${fmtPrice(ticket.refPrice)}`,
    `Stop ${fmtNum(ticket.stopPrice, 2)} (-${ticket.stopPct}%), limit ${fmtNum(ticket.stopLimitPrice, 2)}`,
    `Take ${fmtNum(ticket.takePrice, 2)} (+${ticket.takePct}%)`,
    ...ticket.notes.map(escapeHtml),
    "Confirm within 30 seconds.",
  ].join("\n");
}

export function renderReceipt(receipt: Receipt): string {
  const title = receipt.kind === "CANCEL_ALL" ? "CANCEL ALL" : receipt.kind;
  return [
    `<b>${title}</b> via ${receipt.source} - ${receipt.ok ? "OK" : "FAILED"}`,
    ...receipt.lines.map(escapeHtml),
    ...(receipt.orderIds.length > 0 ? [`Order ids: ${receipt.orderIds.join(", ")}`] : []),
  ].join("\n");
}

export class TelegramBot {
  readonly #token: string;
  readonly #core: Core;
  #running = false;
  #abort: AbortController | null = null;

  constructor(token: string, core: Core) {
    this.#token = token;
    this.#core = core;
  }

  get enabled(): boolean {
    return this.#token.length > 0;
  }

  async #call<T>(method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    // The token is part of the URL: never log the URL or raw fetch errors with it.
    const response = await fetch(`${API}/bot${this.#token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(15_000),
    });
    const json = (await response.json()) as { ok: boolean; result?: T; description?: string };
    if (!json.ok) throw new Error(`Telegram ${method}: ${json.description ?? response.status}`);
    return json.result as T;
  }

  /** Resolves true when Telegram accepted the message. Never throws. */
  async send(chatId: number, html: string, keyboard?: Keyboard): Promise<boolean> {
    if (!this.enabled || !chatId) return false;
    try {
      await this.#call("sendMessage", {
        chat_id: chatId,
        text: html,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        ...(keyboard ? { reply_markup: keyboard } : {}),
      });
      return true;
    } catch (error) {
      // Errors thrown by #call carry Telegram's own description and no token.
      const message = (error as Error).message;
      log("telegram", `send failed: ${message.startsWith("Telegram ") ? message.slice(0, 120) : (error as Error).name}`);
      return false;
    }
  }

  /** Removes the inline buttons of a message and leaves its text alone. */
  async #clearButtons(message: TgMessage): Promise<void> {
    try {
      await this.#call("editMessageReplyMarkup", {
        chat_id: message.chat.id,
        message_id: message.message_id,
        reply_markup: { inline_keyboard: [] },
      });
    } catch {
      // Already without buttons, or the message is gone.
    }
  }

  async #edit(message: TgMessage, html: string, keyboard?: Keyboard): Promise<void> {
    try {
      await this.#call("editMessageText", {
        chat_id: message.chat.id,
        message_id: message.message_id,
        text: html,
        parse_mode: "HTML",
        reply_markup: keyboard ?? { inline_keyboard: [] },
      });
    } catch {
      // "message is not modified" and deleted messages are fine to ignore.
    }
  }

  async #answer(callbackId: string, text?: string): Promise<void> {
    try {
      await this.#call("answerCallbackQuery", { callback_query_id: callbackId, ...(text ? { text } : {}) });
    } catch {
      // Expired callback queries are harmless.
    }
  }

  pushReceipt(user: UserRecord, receipt: Receipt): void {
    void this.send(user.chatId, renderReceipt(receipt), MAIN_KEYBOARD);
  }

  /** Alert with action buttons, used by the background watcher. */
  async alert(user: UserRecord, html: string): Promise<boolean> {
    // No bot or no chat (dev pairing): there is nowhere to deliver to and nothing to retry.
    if (!this.enabled || !user.chatId) return true;
    return this.send(user.chatId, html, MAIN_KEYBOARD);
  }

  async start(): Promise<void> {
    if (!this.enabled) {
      log("telegram", "TELEGRAM_BOT_TOKEN is not set: bot disabled");
      return;
    }
    this.#running = true;
    try {
      await this.#call("deleteWebhook", { drop_pending_updates: false });
      await this.#call("setMyCommands", { commands: COMMANDS });
      log("telegram", "bot ready (long polling)");
    } catch (error) {
      log("telegram", `setup failed: ${(error as Error).message.slice(0, 120)}`);
    }
    void this.#loop();
  }

  stop(): void {
    this.#running = false;
    this.#abort?.abort();
  }

  async #loop(): Promise<void> {
    let offset = this.#core.store.telegramOffset;
    while (this.#running) {
      try {
        this.#abort = new AbortController();
        const timer = setTimeout(() => this.#abort?.abort(), (POLL_TIMEOUT_S + 10) * 1000);
        const updates = await this.#call<TgUpdate[]>(
          "getUpdates",
          { offset, timeout: POLL_TIMEOUT_S, allowed_updates: ["message", "callback_query"] },
          this.#abort.signal,
        ).finally(() => clearTimeout(timer));
        for (const update of updates) {
          offset = update.update_id + 1;
          await this.handleUpdate(update).catch((error) => {
            log("telegram", `handler error: ${toAppError(error).code}`);
          });
        }
        if (updates.length > 0) this.#core.store.setTelegramOffset(offset);
      } catch (error) {
        if (!this.#running) break;
        log("telegram", `poll error: ${(error as Error).name}`);
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
  }

  /** Routes one update exactly as the polling loop does. Public so tests can drive it directly. */
  async handleUpdate(update: TgUpdate): Promise<void> {
    if (update.message?.text && update.message.chat.type === "private") {
      await this.#onMessage(update.message);
    } else if (update.message?.text?.startsWith("/")) {
      await this.send(update.message.chat.id, "DriftTap only works in a private chat with the bot.");
    } else if (update.callback_query) {
      await this.#onCallback(update.callback_query);
    }
  }

  async #sendStatus(user: UserRecord, prefix?: string): Promise<void> {
    try {
      const state = await this.#core.state(user);
      await this.send(user.chatId, `${prefix ? `${prefix}\n\n` : ""}${renderStatus(state)}`, MAIN_KEYBOARD);
    } catch (error) {
      await this.send(user.chatId, `${prefix ? `${prefix}\n\n` : ""}${escapeHtml(toAppError(error).message)}`);
    }
  }

  async #onMessage(message: TgMessage): Promise<unknown> {
    const chatId = message.chat.id;
    const [rawCommand = "", ...args] = (message.text ?? "").trim().split(/\s+/);
    const command = rawCommand.split("@")[0]?.toLowerCase() ?? "";
    const store = this.#core.store;
    const user = store.getUserByChat(chatId);

    if (command === "/help") return this.send(chatId, HELP);

    if (command === "/start") {
      if (user) return this.#sendStatus(user, "Already linked. Send /unlink to remove the stored key.");
      const code = store.createPairCode(
        { chatId, username: message.from?.username ?? null, firstName: message.from?.first_name ?? null },
        PAIR_CODE_TTL_MS,
      );
      return this.send(
        chatId,
        [
          "<b>Welcome to DriftTap</b>",
          "",
          `Your pairing code: <code>${code}</code> (valid 10 minutes)`,
          "",
          "1. Create a Spot Testnet key at https://testnet.binance.vision",
          "2. Open DriftTap in the Even app on your phone",
          "3. Enter this code with your testnet API key and secret",
          "",
          "The key stays on the DriftTap server, encrypted. It never reaches the glasses, and only the Binance Spot Testnet is ever called.",
        ].join("\n"),
      );
    }

    if (!command.startsWith("/")) {
      return this.send(chatId, user ? "Send /status or /help." : "Send /start to link your glasses.");
    }
    if (!user) return this.send(chatId, "Not linked yet. Send /start to get a pairing code.");

    switch (command) {
      case "/status":
        return this.#sendStatus(user);
      case "/target": {
        const parsed = parseTargets(args);
        if (!parsed.ok) return this.send(chatId, escapeHtml(parsed.error));
        for (const asset of tradedAssets(parsed.value)) {
          let filters: Awaited<ReturnType<typeof getSymbolFilters>>;
          try {
            filters = await getSymbolFilters(symbolFor(asset));
          } catch {
            // The exchange did not answer: that says nothing about the symbol.
            return this.send(chatId, `Could not check ${escapeHtml(symbolFor(asset))} on the Spot Testnet right now. Targets unchanged, try again.`);
          }
          if (!filters || filters.status !== "TRADING") {
            return this.send(chatId, `${escapeHtml(symbolFor(asset))} is not tradable on the Spot Testnet. Targets unchanged.`);
          }
        }
        this.#core.updateSettings(user, (u) => {
          u.settings.targets = parsed.value;
          u.alert = { driftAbove: false, unprotected: [] };
        });
        const summary = Object.entries(parsed.value).map(([a, w]) => `${a} ${w}%`).join(" / ");
        return this.#sendStatus(user, `Targets set: ${escapeHtml(summary)}`);
      }
      case "/guard": {
        const parsed = parseGuardRule(args);
        if (!parsed.ok) return this.send(chatId, escapeHtml(parsed.error));
        this.#core.updateSettings(user, (u) => {
          u.settings.guard = parsed.value;
        });
        return this.send(chatId, `Guard rule set: stop -${parsed.value.stopPct}% / take +${parsed.value.takePct}%`, MAIN_KEYBOARD);
      }
      case "/cap": {
        const parsed = parseCap(args);
        if (!parsed.ok) return this.send(chatId, escapeHtml(parsed.error));
        this.#core.updateSettings(user, (u) => {
          u.settings.capUsd = parsed.value;
        });
        return this.send(chatId, `Cap set: ${fmtUsd(parsed.value)} per order`, MAIN_KEYBOARD);
      }
      case "/unlink":
        this.#core.unpair(user);
        return this.send(chatId, "Unlinked. Your stored key and sessions are deleted. Open orders on the testnet are untouched. Send /start to link again.");
      default:
        return this.send(chatId, "Unknown command. Send /help.");
    }
  }

  async #onCallback(query: NonNullable<TgUpdate["callback_query"]>): Promise<void> {
    const message = query.message;
    const chatId = message?.chat.id ?? query.from.id;
    const user = this.#core.store.getUserByChat(chatId);
    if (!user) {
      await this.#answer(query.id, "Not linked. Send /start.");
      return;
    }
    const [action = "", ticketId = ""] = (query.data ?? "").split(":");
    try {
      switch (action) {
        case "rb": {
          const ticket = await this.#core.previewRebalance(user);
          await this.#answer(query.id);
          await this.send(chatId, renderRebalancePreview(ticket), confirmKeyboard(ticket.ticketId, "REBALANCE"));
          return;
        }
        case "gd": {
          const ticket = await this.#core.previewGuard(user);
          await this.#answer(query.id);
          await this.send(chatId, renderGuardPreview(ticket), confirmKeyboard(ticket.ticketId, "GUARD"));
          return;
        }
        case "cxr":
        case "cxg": {
          const label = action === "cxg" ? "Guard" : "Rebalance";
          // No live ticket: a second tap on Confirm, an expired preview, or a
          // preview replaced by a newer one. Nothing is sent, and the message
          // text (which may already say "confirmed") is left as it is.
          if (!this.#core.tickets.peek(user.id, ticketId)) {
            await this.#answer(query.id, "Already handled or expired. Preview again if needed.");
            if (message) await this.#clearButtons(message);
            return;
          }
          // Remove the buttons first so a double tap cannot fire twice.
          if (message) await this.#edit(message, `${label}: confirming...`);
          const result =
            action === "cxg"
              ? await this.#core.executeGuard(user, ticketId, "TELEGRAM")
              : await this.#core.executeRebalance(user, ticketId, "TELEGRAM");
          const ok = result.receipt.ok;
          await this.#answer(query.id, ok ? "Done" : "Not fully executed, see receipt");
          if (message) {
            await this.#edit(message, ok ? `${label}: confirmed. Receipt below.` : `${label}: not fully executed. See the receipt below.`);
          }
          return;
        }
        case "dx":
          this.#core.tickets.discard(user.id, ticketId);
          await this.#answer(query.id, "Dismissed");
          if (message) await this.#edit(message, "Dismissed. Nothing was sent.");
          return;
        case "pc": {
          // Cancel is the safe direction, so it runs without a second step.
          const result = await this.#core.cancelAll(user, "TELEGRAM");
          await this.#answer(
            query.id,
            result.receipt.ok
              ? `Cancelled ${result.cancelled} order(s)`
              : `Cancelled ${result.cancelled} order(s), some failed. See receipt.`,
          );
          return;
        }
        case "rf": {
          const state = await this.#core.state(user);
          await this.#answer(query.id, "Refreshed");
          // Only a status message is refreshed in place. On a receipt or an alert
          // the text is a record worth keeping, so the status goes in a new message.
          if (message?.text?.includes(STATUS_TITLE)) await this.#edit(message, renderStatus(state), MAIN_KEYBOARD);
          else await this.send(chatId, renderStatus(state), MAIN_KEYBOARD);
          return;
        }
        default:
          await this.#answer(query.id);
      }
    } catch (error) {
      const appError = toAppError(error);
      await this.#answer(query.id, appError.message.slice(0, 180));
      if (message && (action === "cxr" || action === "cxg" || action === "dx")) {
        await this.#edit(message, `Not executed: ${escapeHtml(appError.message)}`);
      } else if (action === "rb" || action === "gd" || action === "pc") {
        await this.send(chatId, escapeHtml(appError.message), MAIN_KEYBOARD);
      }
    }
  }
}
