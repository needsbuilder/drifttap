/**
 * Application service shared by the HTTP API, the Telegram bot and the watcher.
 * It is the only place that turns a ticket into exchange orders.
 */
import { randomBytes } from "node:crypto";
import type {
  Asset,
  CancelAllResponse,
  ExecuteResponse,
  GuardPosition,
  GuardTicket,
  OpenOrderRow,
  PairResponse,
  RebalanceTicket,
  Receipt,
  StateResponse,
} from "../../shared/api.ts";
import {
  BinanceClient,
  BinanceError,
  getFilters,
  getPrices,
  type MarketSize,
  type RawOpenOrder,
} from "./binance.ts";
import { floorToStep, round } from "./decimal.ts";
import {
  DEFAULT_SETTINGS,
  QUOTE_BUFFER,
  clampQtyToCap,
  guardCapQty,
  computeGuardPositions,
  computePortfolio,
  planGuard,
  planRebalance,
  priceMoved,
  symbolFor,
  tradedAssets,
  QUOTE,
  type FilterMap,
  type Portfolio,
  type PriceMap,
} from "./domain.ts";
import { AppError, toAppError } from "./errors.ts";
import type { Store, UserRecord } from "./store.ts";
import type { TicketBook } from "./tickets.ts";

export type Source = Receipt["source"];
export const PAIR_CODE_TTL_MS = 10 * 60_000;

export interface Snapshot {
  portfolio: Portfolio;
  positions: GuardPosition[];
  openOrders: OpenOrderRow[];
  filters: FilterMap;
  prices: PriceMap;
}

export function fmtNum(value: number, maxDp = 8): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: maxDp });
}
export function fmtPrice(value: number): string {
  return fmtNum(value, value >= 1000 ? 0 : 2);
}
export function fmtUsd(value: number): string {
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function toOpenOrderRow(order: RawOpenOrder): OpenOrderRow {
  return {
    symbol: order.symbol,
    orderId: order.orderId,
    orderListId: order.orderListId,
    side: order.side,
    type: order.type,
    qty: round(Number(order.origQty) - Number(order.executedQty), 8),
    price: Number(order.price),
    stopPrice: Number(order.stopPrice ?? 0),
  };
}

export class Core {
  readonly store: Store;
  readonly tickets: TicketBook;
  /** Called after every execution from any source (the Telegram bot pushes receipts). */
  onReceipt: (user: UserRecord, receipt: Receipt) => void = () => {};
  readonly #locks = new Map<string, Promise<unknown>>();

  constructor(store: Store, tickets: TicketBook) {
    this.store = store;
    this.tickets = tickets;
  }

  /* ---------- helpers ---------- */

  #user(user: UserRecord): UserRecord {
    const fresh = this.store.getUser(user.id);
    if (!fresh) throw new AppError("UNAUTHORIZED", "Not paired");
    return fresh;
  }

  #client(user: UserRecord): BinanceClient {
    return new BinanceClient(this.store.decrypt(user.apiKeyEnc), this.store.decrypt(user.apiSecretEnc));
  }

  /** Serializes writes per user so two taps can never interleave orders. */
  async #locked<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(userId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    this.#locks.set(userId, run);
    try {
      return await run;
    } finally {
      if (this.#locks.get(userId) === run) this.#locks.delete(userId);
    }
  }

  #receipt(user: UserRecord, partial: Omit<Receipt, "id" | "at">): Receipt {
    const receipt: Receipt = { id: randomBytes(6).toString("hex"), at: Date.now(), ...partial };
    this.store.addReceipt(user.id, receipt);
    try {
      this.onReceipt(user, receipt);
    } catch {
      // Notification failures must never break an execution result.
    }
    return receipt;
  }

  /* ---------- read side ---------- */

  async snapshot(input: UserRecord): Promise<Snapshot> {
    const user = this.#user(input);
    const client = this.#client(user);
    const symbols = tradedAssets(user.settings.targets).map(symbolFor);
    // Open orders are read for the whole account, not only the target symbols:
    // an order on an asset that /target removed must stay visible and cancellable.
    const [account, prices, filters, rawOrders] = await Promise.all([
      client.account(),
      getPrices(symbols),
      getFilters(symbols),
      client.openOrders(),
    ]);
    const tracked = new Set(Object.keys(user.settings.targets));
    const balances = account.balances
      .filter((b) => tracked.has(b.asset))
      .map((b) => ({ asset: b.asset, free: Number(b.free), locked: Number(b.locked) }));
    const portfolio = computePortfolio(user.settings, balances, prices);
    const openOrders = rawOrders.map(toOpenOrderRow);
    const positions = computeGuardPositions({ portfolio, openOrders, settings: user.settings, filters });
    return { portfolio, positions, openOrders, filters, prices };
  }

  toState(input: UserRecord, snap: Snapshot): StateResponse {
    const user = this.#user(input);
    const history = user.driftHistory.length > 0 ? user.driftHistory : [snap.portfolio.maxDriftPct];
    return {
      updatedAt: Date.now(),
      telegram: { username: user.username, firstName: user.firstName },
      settings: user.settings,
      portfolio: { ...snap.portfolio, driftHistory: history },
      guard: {
        positions: snap.positions,
        unprotectedCount: snap.positions.filter((p) => !p.protected).length,
      },
      openOrders: snap.openOrders,
      lastReceipt: user.receipts.at(-1) ?? null,
    };
  }

  async state(user: UserRecord): Promise<StateResponse> {
    return this.toState(user, await this.snapshot(user));
  }

  /** State after a write, with a fresh drift sample so the sparkline shows the effect. */
  async #stateAfterWrite(user: UserRecord): Promise<StateResponse> {
    const snap = await this.snapshot(user);
    this.store.addDriftSample(user.id, snap.portfolio.maxDriftPct);
    return this.toState(user, snap);
  }

  /* ---------- pairing ---------- */

  async pair(code: string, apiKey: string, apiSecret: string): Promise<PairResponse> {
    if (!/^\d{6}$/.test(code)) throw new AppError("PAIR_CODE_INVALID", "Enter the 6-digit code from the bot");
    // The key format is checked before the code, so a malformed request learns
    // nothing about whether a code is live.
    if (!/^[A-Za-z0-9]{16,128}$/.test(apiKey) || !/^[A-Za-z0-9]{16,128}$/.test(apiSecret)) {
      throw new AppError("BINANCE_KEY_INVALID", "That does not look like a Binance Spot Testnet key");
    }
    const entry = this.store.peekPairCode(code);
    if (!entry) throw new AppError("PAIR_CODE_INVALID", "Code is wrong or expired. Send /start to the bot again.");
    try {
      const account = await new BinanceClient(apiKey, apiSecret).account();
      if (!account.canTrade) throw new AppError("BINANCE_KEY_INVALID", "This key cannot trade on the testnet");
    } catch (error) {
      const rejected = error instanceof AppError || (error instanceof BinanceError && error.isAuth);
      // A rejected key counts against the code; the code burns after a few misses.
      if (rejected) this.store.missPairCode(code);
      if (error instanceof AppError) throw error;
      if (rejected) throw new AppError("BINANCE_KEY_INVALID", "Binance Spot Testnet rejected this key");
      throw toAppError(error);
    }
    this.store.deletePairCode(code);
    const id = String(entry.chatId);
    const existing = this.store.getUser(id);
    this.store.upsertUser({
      id,
      chatId: entry.chatId,
      username: entry.username,
      firstName: entry.firstName,
      apiKeyEnc: this.store.encrypt(apiKey),
      apiSecretEnc: this.store.encrypt(apiSecret),
      settings: existing?.settings ?? structuredClone(DEFAULT_SETTINGS),
      receipts: existing?.receipts ?? [],
      driftHistory: existing?.driftHistory ?? [],
      alert: { driftAbove: false, unprotected: [] },
      createdAt: existing?.createdAt ?? Date.now(),
    });
    const token = this.store.createSession(id);
    return { token, telegram: { username: entry.username, firstName: entry.firstName } };
  }

  unpair(user: UserRecord): void {
    this.tickets.discardAll(user.id);
    this.store.deleteUser(user.id);
  }

  /** Applies a settings change. Any ticket previewed under the old rules is revoked. */
  updateSettings(user: UserRecord, change: (record: UserRecord) => void): void {
    this.tickets.discardAll(user.id);
    this.store.updateUser(user.id, change);
  }

  /* ---------- rebalance ---------- */

  /**
   * Previews run under the same per-user lock as executions, so a plan is
   * always computed from balances that already include every finished order.
   */
  async previewRebalance(input: UserRecord): Promise<RebalanceTicket> {
    return this.#locked(input.id, async () => {
      const user = this.#user(input);
      const snap = await this.snapshot(user);
      const plan = planRebalance({ portfolio: snap.portfolio, settings: user.settings, filters: snap.filters });
      if (plan.orders.length === 0) {
        throw new AppError(
          "NOTHING_TO_DO",
          snap.portfolio.inBand ? "Portfolio is in band" : (plan.notes[0] ?? "No order above the exchange minimum"),
        );
      }
      return this.tickets.issue(user.id, (ticketId, expiresAt) => ({
        ticketId,
        kind: "REBALANCE",
        expiresAt,
        ...plan,
      }));
    });
  }

  async executeRebalance(input: UserRecord, ticketId: string, source: Source): Promise<ExecuteResponse> {
    return this.#locked(input.id, async () => {
      const user = this.#user(input);
      const ticket = this.tickets.consume(user.id, ticketId, "REBALANCE");
      const capUsd = Math.min(ticket.capUsd, user.settings.capUsd);
      if (ticket.orders.some((order) => order.estUsd > capUsd)) {
        throw new AppError("CAP_EXCEEDED", "The cap changed since the preview. Preview again.");
      }
      const symbols = [...new Set(ticket.orders.map((order) => order.symbol))];
      const [prices, filters] = await Promise.all([getPrices(symbols), getFilters(symbols)]).catch((e) => {
        throw toAppError(e);
      });
      for (const order of ticket.orders) {
        if (priceMoved(order.estPrice, prices[order.symbol] ?? 0)) {
          throw new AppError("PRICE_MOVED", `${order.symbol} moved more than 0.5% since the preview. Preview again.`);
        }
      }

      const client = this.#client(user);
      const lines: string[] = [];
      const orderIds: number[] = [];
      let failure: AppError | null = null;
      /** A leg was skipped, partly filled or its status is unknown: the receipt is not OK. */
      let incomplete = false;
      /** Free quote balance, read once the sells are done so buys use real proceeds. */
      let quoteFree: number | null = null;
      for (const order of ticket.orders) {
        const symbolFilters = filters[order.symbol];
        const fresh = prices[order.symbol] ?? order.estPrice;
        const step = symbolFilters?.stepSize ?? "0.00000001";
        const base = order.symbol.slice(0, -QUOTE.length);
        try {
          let size: MarketSize;
          let requestedQty = 0;
          if (order.side === "SELL") {
            // Cap is re-validated against the fresh price: quantity can only shrink.
            requestedQty = Number(floorToStep(clampQtyToCap(order.qty, fresh, capUsd, step), step));
            size = { quantity: floorToStep(requestedQty, step) };
          } else {
            if (quoteFree === null) {
              const account = await client.account();
              quoteFree = Number(account.balances.find((b) => b.asset === QUOTE)?.free ?? 0);
            }
            // Buys are sent as a quote amount: the exchange enforces the spend,
            // so the cap holds exactly whatever the order book looks like.
            const budget = Math.floor(Math.min(order.estUsd, capUsd, quoteFree * (1 - QUOTE_BUFFER)) * 100) / 100;
            if (budget < Math.max(symbolFilters?.minNotional ?? 0, 0.01)) {
              lines.push(`BUY ${base} skipped: not enough free ${QUOTE}`);
              incomplete = true;
              continue;
            }
            size = { quoteOrderQty: budget.toFixed(2) };
          }
          const outcome = await client.marketOrder(order.symbol, order.side, size);
          if (!outcome.known) {
            lines.push(`${order.side} ${base}: no answer from Binance, status unknown. Check balances.`);
            incomplete = true;
            break;
          }
          const result = outcome.result;
          const filled = Number(result.executedQty);
          const quote = Number(result.cummulativeQuoteQty);
          const avg = filled > 0 ? quote / filled : fresh;
          orderIds.push(result.orderId);
          let line = `${order.side === "SELL" ? "SOLD" : "BOUGHT"} ${fmtNum(filled)} ${base} @ ${fmtPrice(avg)} = ${fmtUsd(quote)}`;
          if (order.side === "BUY") quoteFree = Math.max(0, (quoteFree ?? 0) - quote);
          const short = order.side === "SELL" && filled < requestedQty;
          if (result.status !== "FILLED" || short) {
            line +=
              filled > 0
                ? ` PARTIAL${order.side === "SELL" ? ` of ${fmtNum(requestedQty)}` : ""} (${result.status})`
                : ` NOT FILLED (${result.status})`;
            lines.push(line);
            // Later legs were sized on this one: stop instead of trading on a guess.
            incomplete = true;
            break;
          }
          lines.push(line);
        } catch (error) {
          failure = toAppError(error);
          lines.push(`${order.side} ${base} failed: ${failure.message}`);
          break;
        }
      }
      // Balances changed: nothing previewed before this point may still be confirmed.
      this.tickets.discardAll(user.id);
      const ok = !failure && !incomplete;
      const receipt = this.#receipt(user, { kind: "REBALANCE", source, ok, lines, orderIds });
      if (failure && orderIds.length === 0 && !incomplete) throw failure;
      return { receipt, state: await this.#stateAfterWrite(user) };
    });
  }

  /* ---------- guard ---------- */

  async previewGuard(input: UserRecord, asset?: Asset): Promise<GuardTicket> {
    return this.#locked(input.id, async () => {
      const user = this.#user(input);
      const wanted = asset?.toUpperCase();
      if (wanted !== undefined && !tradedAssets(user.settings.targets).includes(wanted)) {
        throw new AppError("BAD_REQUEST", `${wanted} is not one of your target assets`);
      }
      const snap = await this.snapshot(user);
      const { plan, reason } = planGuard({
        positions: snap.positions,
        portfolio: snap.portfolio,
        settings: user.settings,
        filters: snap.filters,
        openOrders: snap.openOrders,
        asset: wanted,
      });
      if (!plan) throw new AppError("NOTHING_TO_DO", reason);
      return this.tickets.issue(user.id, (ticketId, expiresAt) => ({
        ticketId,
        kind: "GUARD",
        expiresAt,
        ...plan,
      }));
    });
  }

  async executeGuard(input: UserRecord, ticketId: string, source: Source): Promise<ExecuteResponse> {
    return this.#locked(input.id, async () => {
      const user = this.#user(input);
      const ticket = this.tickets.consume(user.id, ticketId, "GUARD");
      if (ticket.estUsd > user.settings.capUsd) {
        throw new AppError("CAP_EXCEEDED", "The cap changed since the preview. Preview again.");
      }
      const [prices, filters] = await Promise.all([getPrices([ticket.symbol]), getFilters([ticket.symbol])]).catch(
        (e) => {
          throw toAppError(e);
        },
      );
      const fresh = prices[ticket.symbol] ?? 0;
      if (priceMoved(ticket.refPrice, fresh)) {
        throw new AppError("PRICE_MOVED", `${ticket.symbol} moved more than 0.5% since the preview. Preview again.`);
      }
      const symbolFilters = filters[ticket.symbol];
      if (!symbolFilters) throw new AppError("EXCHANGE_ERROR", `No market data for ${ticket.symbol}`);
      // Both legs stay within the cap: the quantity is bounded by the take-profit
      // price (the larger leg), and it can only shrink here, never grow.
      const capQty = Number(floorToStep(guardCapQty(user.settings.capUsd, ticket.takePrice), symbolFilters.stepSize));
      const qty = Math.min(ticket.qty, capQty);

      const lines: string[] = [];
      const orderIds: number[] = [];
      let failure: AppError | null = null;
      let unknown = false;
      try {
        const outcome = await this.#client(user).ocoSell({
          symbol: ticket.symbol,
          quantity: floorToStep(qty, symbolFilters.stepSize),
          takePrice: floorToStep(ticket.takePrice, symbolFilters.tickSize),
          stopPrice: floorToStep(ticket.stopPrice, symbolFilters.tickSize),
          stopLimitPrice: floorToStep(ticket.stopLimitPrice, symbolFilters.tickSize),
        });
        if (outcome.known) {
          const result = outcome.result;
          orderIds.push(...result.orders.map((o) => o.orderId));
          lines.push(
            `GUARD ${fmtNum(qty)} ${ticket.asset}: stop ${fmtPrice(ticket.stopPrice)} / take ${fmtPrice(ticket.takePrice)}`,
            `OCO #${result.orderListId} placed (-${ticket.stopPct}% / +${ticket.takePct}%)`,
          );
        } else {
          unknown = true;
          lines.push(`GUARD ${ticket.asset}: no answer from Binance, status unknown. Check open orders.`);
        }
      } catch (error) {
        failure = toAppError(error);
        lines.push(`GUARD ${ticket.asset} failed: ${failure.message}`);
      }
      this.tickets.discardAll(user.id);
      const receipt = this.#receipt(user, { kind: "GUARD", source, ok: !failure && !unknown, lines, orderIds });
      if (failure) throw failure;
      return { receipt, state: await this.#stateAfterWrite(user) };
    });
  }

  /* ---------- cancel all ---------- */

  /** Cancels every open order of the account, including symbols no longer in the targets. */
  async cancelAll(input: UserRecord, source: Source): Promise<CancelAllResponse> {
    return this.#locked(input.id, async () => {
      const user = this.#user(input);
      const client = this.#client(user);
      const open = await client.openOrders().catch((e) => {
        throw toAppError(e);
      });
      const bySymbol = new Map<string, number[]>();
      for (const order of open) bySymbol.set(order.symbol, [...(bySymbol.get(order.symbol) ?? []), order.orderId]);
      const orderIds: number[] = [];
      const lines: string[] = [];
      let failure: AppError | null = null;
      for (const [symbol, ids] of bySymbol) {
        try {
          await client.cancelOpenOrders(symbol);
          orderIds.push(...ids);
          lines.push(`CANCELLED ${ids.length} on ${symbol}`);
        } catch (error) {
          failure = toAppError(error);
          lines.push(`Cancel on ${symbol} failed: ${failure.message}`);
        }
      }
      this.tickets.discardAll(user.id);
      const cancelled = orderIds.length;
      lines.unshift(cancelled > 0 ? `CANCELLED ${cancelled} open order${cancelled === 1 ? "" : "s"}` : "No open orders");
      const receipt = this.#receipt(user, { kind: "CANCEL_ALL", source, ok: !failure, lines, orderIds });
      if (failure && cancelled === 0) throw failure;
      return { receipt, cancelled, state: await this.#stateAfterWrite(user) };
    });
  }
}
