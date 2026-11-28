/**
 * Minimal Binance Spot client, hard-pinned to the Spot Testnet.
 * Raw fetch + node:crypto. The host is a constant and every request passes
 * through `assertTestnetUrl`, so no code path can reach a production host.
 * Redirects are refused, so a 3xx can never carry the API key header elsewhere.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { FilterMap, SymbolFilters } from "./domain.ts";

export const BINANCE_BASE = "https://testnet.binance.vision" as const;
const RECV_WINDOW = 5000;
const REQUEST_TIMEOUT_MS = 10_000;
const TIME_SYNC_TTL_MS = 10 * 60_000;
const FILTER_TTL_MS = 60 * 60_000;

/** Throws unless the URL points at the Binance Spot Testnet over HTTPS. */
export function assertTestnetUrl(url: string | URL): URL {
  const parsed = new URL(url);
  if (parsed.origin !== BINANCE_BASE) {
    throw new Error(`Refusing non-testnet host: ${parsed.host}`);
  }
  return parsed;
}

export class BinanceError extends Error {
  readonly code: number;
  readonly status: number;
  constructor(code: number, message: string, status: number) {
    super(message);
    this.name = "BinanceError";
    this.code = code;
    this.status = status;
  }
  /**
   * No HTTP answer at all (timeout, dropped connection). For a write this means
   * the outcome is UNKNOWN, not that the exchange rejected the order.
   */
  get isNetwork(): boolean {
    return this.status === 0;
  }
  /** Rejected API key, signature or permissions. */
  get isAuth(): boolean {
    return this.status === 401 || [-2008, -2014, -2015, -1022, -1002].includes(this.code);
  }
}

type Params = Record<string, string | number | boolean | undefined>;

function encode(params: Params): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  return search.toString();
}

async function request<T>(method: string, pathAndQuery: string, headers?: Record<string, string>): Promise<T> {
  const url = assertTestnetUrl(`${BINANCE_BASE}${pathAndQuery}`);
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new BinanceError(0, `Network error: ${(error as Error).message}`, 0);
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throw new BinanceError(0, `Network error: ${(error as Error).message}`, 0);
  }
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const err = body as { code?: number; msg?: string } | null;
    throw new BinanceError(err?.code ?? 0, err?.msg ?? `HTTP ${response.status}`, response.status);
  }
  return body as T;
}

/* ---------- server time offset ---------- */

let timeOffsetMs = 0;
let lastTimeSync = 0;

export async function syncTime(force = false): Promise<number> {
  if (!force && lastTimeSync > 0 && Date.now() - lastTimeSync < TIME_SYNC_TTL_MS) return timeOffsetMs;
  const before = Date.now();
  const { serverTime } = await request<{ serverTime: number }>("GET", "/api/v3/time");
  const after = Date.now();
  timeOffsetMs = serverTime - Math.round((before + after) / 2);
  lastTimeSync = after;
  return timeOffsetMs;
}

/* ---------- public market data ---------- */

interface RawFilter {
  filterType: string;
  [key: string]: unknown;
}
interface RawSymbol {
  symbol: string;
  status: string;
  baseAsset: string;
  quoteAsset: string;
  filters: RawFilter[];
}

export function parseSymbolFilters(raw: RawSymbol): SymbolFilters {
  const find = (type: string) => raw.filters.find((f) => f.filterType === type);
  const text = (filter: RawFilter | undefined, key: string, fallback: string) =>
    typeof filter?.[key] === "string" ? (filter[key] as string) : fallback;
  const lot = find("LOT_SIZE");
  const marketLot = find("MARKET_LOT_SIZE");
  const price = find("PRICE_FILTER");
  const notional = find("NOTIONAL") ?? find("MIN_NOTIONAL");
  const percent = find("PERCENT_PRICE_BY_SIDE");
  const algo = find("MAX_NUM_ALGO_ORDERS");
  return {
    symbol: raw.symbol,
    baseAsset: raw.baseAsset,
    quoteAsset: raw.quoteAsset,
    status: raw.status,
    stepSize: text(lot, "stepSize", "0.00000001"),
    minQty: text(lot, "minQty", "0"),
    maxQty: text(lot, "maxQty", "1000000000"),
    marketStepSize: text(marketLot, "stepSize", "0"),
    marketMinQty: text(marketLot, "minQty", "0"),
    marketMaxQty: text(marketLot, "maxQty", "0"),
    tickSize: text(price, "tickSize", "0.00000001"),
    minPrice: text(price, "minPrice", "0"),
    maxPrice: text(price, "maxPrice", "0"),
    minNotional: Number(text(notional, "minNotional", "0")),
    maxNotional: Number(text(notional, "maxNotional", "0")),
    applyMinToMarket: notional?.applyMinToMarket !== false,
    bidMultiplierUp: Number(text(percent, "bidMultiplierUp", "5")),
    bidMultiplierDown: Number(text(percent, "bidMultiplierDown", "0.2")),
    askMultiplierUp: Number(text(percent, "askMultiplierUp", "5")),
    askMultiplierDown: Number(text(percent, "askMultiplierDown", "0.2")),
    maxAlgoOrders: typeof algo?.maxNumAlgoOrders === "number" ? algo.maxNumAlgoOrders : 0,
  };
}

const filterCache = new Map<string, { at: number; filters: SymbolFilters | null }>();

/** Filters for one symbol, or null when the symbol does not exist on the testnet. */
export async function getSymbolFilters(symbol: string): Promise<SymbolFilters | null> {
  const cached = filterCache.get(symbol);
  if (cached && Date.now() - cached.at < FILTER_TTL_MS) return cached.filters;
  let filters: SymbolFilters | null = null;
  try {
    const info = await request<{ symbols: RawSymbol[] }>(
      "GET",
      `/api/v3/exchangeInfo?${encode({ symbol })}`,
    );
    const raw = info.symbols.find((s) => s.symbol === symbol);
    filters = raw ? parseSymbolFilters(raw) : null;
  } catch (error) {
    // -1121 Invalid symbol: cache the miss. Anything else is a real failure.
    if (!(error instanceof BinanceError) || error.code !== -1121) throw error;
  }
  filterCache.set(symbol, { at: Date.now(), filters });
  return filters;
}

export async function getFilters(symbols: string[]): Promise<FilterMap> {
  const entries = await Promise.all(symbols.map(async (s) => [s, await getSymbolFilters(s)] as const));
  const map: FilterMap = {};
  for (const [symbol, filters] of entries) if (filters) map[symbol] = filters;
  return map;
}

export async function getPrices(symbols: string[]): Promise<Record<string, number>> {
  if (symbols.length === 0) return {};
  const rows = await request<{ symbol: string; price: string }[]>(
    "GET",
    `/api/v3/ticker/price?${encode({ symbols: JSON.stringify(symbols) })}`,
  );
  const prices: Record<string, number> = {};
  for (const row of rows) prices[row.symbol] = Number(row.price);
  return prices;
}

/* ---------- signed account and trading endpoints ---------- */

export interface RawBalance {
  asset: string;
  free: string;
  locked: string;
}
export interface RawOpenOrder {
  symbol: string;
  orderId: number;
  orderListId: number;
  side: "BUY" | "SELL";
  type: string;
  origQty: string;
  executedQty: string;
  price: string;
  stopPrice?: string;
  status: string;
}
export interface RawOrderResult {
  symbol: string;
  orderId: number;
  status: string;
  side: "BUY" | "SELL";
  origQty: string;
  executedQty: string;
  cummulativeQuoteQty: string;
  fills?: { price: string; qty: string; commission: string; commissionAsset: string }[];
}
export interface RawOcoResult {
  orderListId: number;
  listStatusType: string;
  listOrderStatus: string;
  symbol: string;
  orders: { symbol: string; orderId: number; clientOrderId: string }[];
  orderReports?: { orderId: number; type: string; side: string; price: string; stopPrice?: string; status: string }[];
}

/**
 * Outcome of a write. `unknown` means the request got no answer and the
 * follow-up lookup could not settle it either: the order may or may not exist.
 */
export type WriteOutcome<T> = { known: true; result: T } | { known: false };

/** MARKET size: base quantity for sells, quote amount (hard spend limit) for buys. */
export type MarketSize = { quantity: string } | { quoteOrderQty: string };

/** Client order id, so a write that timed out can be looked up afterwards. */
export function newClientId(): string {
  return `dt${randomBytes(10).toString("hex")}`;
}

export interface OcoSellParams {
  symbol: string;
  /** decimal strings, already rounded to LOT_SIZE / tick */
  quantity: string;
  takePrice: string;
  stopPrice: string;
  stopLimitPrice: string;
}

export class BinanceClient {
  readonly #apiKey: string;
  readonly #apiSecret: string;

  constructor(apiKey: string, apiSecret: string) {
    if (!apiKey || !apiSecret) throw new Error("Missing Binance testnet API key or secret");
    this.#apiKey = apiKey;
    this.#apiSecret = apiSecret;
  }

  async #signed<T>(method: string, path: string, params: Params = {}, retried = false): Promise<T> {
    const offset = await syncTime();
    const query = encode({ ...params, recvWindow: RECV_WINDOW, timestamp: Date.now() + offset });
    const signature = createHmac("sha256", this.#apiSecret).update(query).digest("hex");
    try {
      return await request<T>(method, `${path}?${query}&signature=${signature}`, {
        "X-MBX-APIKEY": this.#apiKey,
      });
    } catch (error) {
      // -1021: timestamp outside recvWindow. Resync the clock once and retry.
      if (!retried && error instanceof BinanceError && error.code === -1021) {
        await syncTime(true);
        return this.#signed<T>(method, path, params, true);
      }
      throw error;
    }
  }

  /** GET /api/v3/account with omitZeroBalances (the testnet account carries hundreds of dust assets). */
  async account(): Promise<{ canTrade: boolean; balances: RawBalance[] }> {
    return this.#signed("GET", "/api/v3/account", { omitZeroBalances: true });
  }

  /** Open orders on one symbol, or on every symbol of the account when omitted. */
  async openOrders(symbol?: string): Promise<RawOpenOrder[]> {
    return this.#signed("GET", "/api/v3/openOrders", { symbol });
  }

  async openOrderLists(): Promise<{ orderListId: number; symbol: string; listOrderStatus: string }[]> {
    return this.#signed("GET", "/api/v3/openOrderList");
  }

  /**
   * Runs a write that carries a client id. When the request gets no answer
   * (timeout), the order is looked up once by that id: found means it was
   * accepted, "does not exist" (-2013 / -2018) means it never arrived, and
   * anything else leaves the outcome unknown.
   */
  async #write<T>(send: () => Promise<T>, lookup: () => Promise<T>): Promise<WriteOutcome<T>> {
    try {
      return { known: true, result: await send() };
    } catch (error) {
      if (!(error instanceof BinanceError) || !error.isNetwork) throw error;
      try {
        return { known: true, result: await lookup() };
      } catch (lookupError) {
        if (lookupError instanceof BinanceError && [-2013, -2018].includes(lookupError.code)) throw error;
        return { known: false };
      }
    }
  }

  /**
   * POST /api/v3/order, MARKET, full fill report. Sells are sized in base
   * quantity. Buys are sized with `quoteOrderQty`, so the exchange itself
   * guarantees the spend never exceeds that amount whatever the book looks like.
   */
  async marketOrder(symbol: string, side: "BUY" | "SELL", size: MarketSize): Promise<WriteOutcome<RawOrderResult>> {
    const newClientOrderId = newClientId();
    return this.#write(
      () =>
        this.#signed<RawOrderResult>("POST", "/api/v3/order", {
          symbol,
          side,
          type: "MARKET",
          ...size,
          newClientOrderId,
          newOrderRespType: "FULL",
        }),
      () => this.#signed<RawOrderResult>("GET", "/api/v3/order", { symbol, origClientOrderId: newClientOrderId }),
    );
  }

  /**
   * POST /api/v3/orderList/oco (current endpoint). For a SELL OCO the leg above
   * the market is the take profit (LIMIT_MAKER) and the leg below is the stop
   * (STOP_LOSS_LIMIT with trigger, limit and timeInForce).
   */
  async ocoSell(params: OcoSellParams): Promise<WriteOutcome<RawOcoResult>> {
    const listClientOrderId = newClientId();
    return this.#write(
      () =>
        this.#signed<RawOcoResult>("POST", "/api/v3/orderList/oco", {
          symbol: params.symbol,
          side: "SELL",
          quantity: params.quantity,
          listClientOrderId,
          aboveType: "LIMIT_MAKER",
          abovePrice: params.takePrice,
          belowType: "STOP_LOSS_LIMIT",
          belowStopPrice: params.stopPrice,
          belowPrice: params.stopLimitPrice,
          belowTimeInForce: "GTC",
          newOrderRespType: "RESULT",
        }),
      () => this.#signed<RawOcoResult>("GET", "/api/v3/orderList", { origClientOrderId: listClientOrderId }),
    );
  }

  /** DELETE /api/v3/openOrders: cancels every open order (including OCO lists) on one symbol. */
  async cancelOpenOrders(symbol: string): Promise<unknown[]> {
    return this.#signed("DELETE", "/api/v3/openOrders", { symbol });
  }

  /** DELETE /api/v3/orderList: cancels one OCO list. */
  async cancelOrderList(symbol: string, orderListId: number): Promise<RawOcoResult> {
    return this.#signed("DELETE", "/api/v3/orderList", { symbol, orderListId });
  }
}
