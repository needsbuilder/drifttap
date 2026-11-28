/**
 * DriftTap API contract. Single source of truth shared by `server/` and `app/`.
 * Types only: this file must stay free of runtime code and imports.
 *
 * Base URL (dev): http://localhost:3102
 * Auth: `Authorization: Bearer <sessionToken>` on every route except
 *       GET /api/health and POST /api/pair.
 * Errors: non-2xx responses carry `ApiError`.
 *
 * Safety model (enforced by the server, never by the client):
 *  - Only https://testnet.binance.vision is ever called.
 *  - Every write is two-step: a `preview` creates a short-lived, single-use
 *    ticket; `execute` only accepts that ticket id. The client never sends
 *    symbols, sides, quantities or prices.
 *  - Every single order is capped at `settings.capUsd`: MARKET buys are sent
 *    as a quote amount (the exchange enforces the spend), MARKET sells are
 *    sized at the latest price, and a guard OCO is sized so that its larger
 *    leg (the take profit) stays within the cap.
 */

export type Asset = string; // "BTC" | "ETH" | "USDT" ...

export interface ApiError {
  error: { code: ApiErrorCode; message: string };
}

export type ApiErrorCode =
  | "UNAUTHORIZED"
  | "BAD_REQUEST"
  | "PAIR_CODE_INVALID"
  | "BINANCE_KEY_INVALID"
  | "TICKET_EXPIRED" // ticket unknown, already used, or older than its TTL
  | "PRICE_MOVED" // price drifted beyond tolerance since preview: preview again
  | "NOTHING_TO_DO" // portfolio in band / position already protected
  | "CAP_EXCEEDED"
  | "EXCHANGE_ERROR" // Binance rejected the request; message has the reason
  | "INTERNAL";

/* ---------- GET /api/health ---------- */
export interface HealthResponse {
  ok: true;
  exchange: "binance-spot-testnet";
  botUsername: string; // without "@"
}

/* ---------- POST /api/pair ----------
 * Step 1: user sends /start to the Telegram bot and receives a 6-digit code.
 * Step 2: the phone-side page posts that code plus the Binance Spot Testnet
 *         API key and secret. The server validates the key against the
 *         testnet, stores it server-side only, and returns a session token.
 */
export interface PairRequest {
  code: string; // 6 digits
  apiKey: string;
  apiSecret: string;
}
export interface PairResponse {
  token: string; // opaque session token; the only credential the client keeps
  telegram: { username: string | null; firstName: string | null };
}

/* ---------- POST /api/unpair ---------- deletes the stored key and session */
export interface OkResponse {
  ok: true;
}

/* ---------- GET /api/state ---------- one call renders the whole HUD */
export interface Settings {
  /** target weights in percent, sum = 100, e.g. { BTC: 50, ETH: 30, USDT: 20 } */
  targets: Record<Asset, number>;
  /** OCO rule: stop below and take-profit above the reference price, in percent */
  guard: { stopPct: number; takePct: number };
  /** hard cap for any single order, in USDT */
  capUsd: number;
  /** drift (percentage points) above which a rebalance is suggested */
  driftThresholdPct: number;
}

export interface AssetRow {
  asset: Asset;
  qty: number; // free + locked
  free: number;
  locked: number;
  priceUsd: number; // 1 for the quote asset
  valueUsd: number;
  weightPct: number; // current share of the tracked portfolio
  targetPct: number;
  driftPct: number; // weightPct - targetPct (percentage points, signed)
}

export interface OpenOrderRow {
  symbol: string;
  orderId: number;
  orderListId: number; // -1 when not part of an OCO
  side: "BUY" | "SELL";
  type: string; // LIMIT_MAKER, STOP_LOSS_LIMIT, ...
  qty: number;
  price: number;
  stopPrice: number; // 0 when not applicable
}

export interface GuardPosition {
  asset: Asset;
  symbol: string; // e.g. BTCUSDT
  qty: number;
  protectedQty: number; // quantity already covered by open sell OCO orders
  unprotectedQty: number;
  unprotectedUsd: number;
  protected: boolean; // true when the unprotected remainder is below the exchange minimum
  refPrice: number; // current price used as the rule reference
  stopPrice: number; // refPrice * (1 - stopPct/100), rounded to tick
  takePrice: number; // refPrice * (1 + takePct/100), rounded to tick
}

export interface Receipt {
  id: string;
  at: number; // epoch ms
  kind: "REBALANCE" | "GUARD" | "CANCEL_ALL";
  source: "GLASSES" | "TELEGRAM";
  ok: boolean;
  /** one short human line, e.g. "SOLD 0.03366 BTC @ 59,404 = $1,999.54" */
  lines: string[];
  orderIds: number[];
}

export interface StateResponse {
  updatedAt: number; // epoch ms
  telegram: { username: string | null; firstName: string | null };
  settings: Settings;
  portfolio: {
    totalUsd: number;
    assets: AssetRow[]; // one row per target asset, in `targets` order
    maxDriftPct: number; // max |driftPct|
    inBand: boolean; // maxDriftPct <= driftThresholdPct
    /** recent maxDriftPct samples, oldest first, at most 48, for the sparkline */
    driftHistory: number[];
  };
  guard: {
    positions: GuardPosition[]; // non-quote target assets with qty > 0
    unprotectedCount: number;
  };
  openOrders: OpenOrderRow[];
  lastReceipt: Receipt | null;
}

/* ---------- Tickets (two-step writes) ---------- */
export interface TicketOrder {
  symbol: string;
  side: "BUY" | "SELL";
  qty: number; // already rounded to LOT_SIZE
  estPrice: number;
  estUsd: number; // <= capUsd
}

/* POST /api/rebalance/preview  (no body) */
export interface RebalanceTicket {
  ticketId: string;
  kind: "REBALANCE";
  expiresAt: number; // epoch ms, about 30 s after creation
  orders: TicketOrder[]; // MARKET orders, sells first
  capUsd: number;
  capped: boolean; // true when the full rebalance needs more taps
  stepsRemaining: number; // estimated further taps after this one
  maxDriftBefore: number;
  maxDriftAfter: number; // projected
  notes: string[]; // e.g. "Capped at $2,000 per order"
}

/* POST /api/guard/preview  body: { asset?: Asset }  (default: largest unprotected) */
export interface GuardPreviewRequest {
  asset?: Asset;
}
export interface GuardTicket {
  ticketId: string;
  kind: "GUARD";
  expiresAt: number;
  asset: Asset;
  symbol: string;
  qty: number; // rounded to LOT_SIZE; qty * takePrice <= capUsd (so qty * refPrice <= capUsd too)
  refPrice: number;
  stopPrice: number; // trigger
  stopLimitPrice: number; // limit placed once triggered
  takePrice: number;
  stopPct: number;
  takePct: number;
  estUsd: number;
  capped: boolean;
  notes: string[];
}

export type Ticket = RebalanceTicket | GuardTicket;

/* POST /api/rebalance/execute and POST /api/guard/execute */
export interface ExecuteRequest {
  ticketId: string;
}
export interface ExecuteResponse {
  receipt: Receipt;
  state: StateResponse; // fresh state after the write
}

/* POST /api/orders/cancel-all  (no body): cancels every open order of the account
 * (tracked symbols and any symbol a later /target removed) */
export interface CancelAllResponse {
  receipt: Receipt;
  cancelled: number;
  state: StateResponse;
}
