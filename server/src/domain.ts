/**
 * Pure domain logic: drift, rebalance ticket planning and guard (OCO) planning.
 * No I/O, no clock, no randomness. Everything here is unit tested.
 */
import type {
  Asset,
  AssetRow,
  GuardPosition,
  OpenOrderRow,
  Settings,
  TicketOrder,
} from "../../shared/api.ts";
import { floorToStep, round, roundToStep } from "./decimal.ts";

export const QUOTE: Asset = "USDT";

/** Stop-limit price sits this far below the stop trigger so the limit can fill. */
export const STOP_LIMIT_GAP = 0.002;
/** Share of quote balance kept back when sizing buys (fees and slippage). */
export const QUOTE_BUFFER = 0.002;
/** Execution is refused when the reference price moved more than this since preview. */
export const PRICE_TOLERANCE = 0.005;

export const DEFAULT_SETTINGS: Settings = {
  targets: { BTC: 50, ETH: 30, USDT: 20 },
  guard: { stopPct: 2, takePct: 4 },
  capUsd: 2000,
  driftThresholdPct: 5,
};

export const LIMITS = {
  capUsd: { min: 10, max: 5000 },
  stopPct: { min: 1, max: 15 },
  takePct: { min: 1, max: 50 },
  maxTargets: 8,
} as const;

export interface SymbolFilters {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  status: string;
  /** LOT_SIZE */
  stepSize: string;
  minQty: string;
  maxQty: string;
  /** MARKET_LOT_SIZE (a zero step means LOT_SIZE applies) */
  marketStepSize: string;
  marketMinQty: string;
  marketMaxQty: string;
  /** PRICE_FILTER */
  tickSize: string;
  minPrice: string;
  maxPrice: string;
  /** NOTIONAL or MIN_NOTIONAL */
  minNotional: number;
  maxNotional: number;
  applyMinToMarket: boolean;
  /** PERCENT_PRICE_BY_SIDE */
  bidMultiplierUp: number;
  bidMultiplierDown: number;
  askMultiplierUp: number;
  askMultiplierDown: number;
  /** MAX_NUM_ALGO_ORDERS: open stop / take-profit orders allowed per symbol (0 = not published). */
  maxAlgoOrders: number;
}

export interface BalanceInput {
  asset: Asset;
  free: number;
  locked: number;
}

/** Last prices keyed by symbol, e.g. { BTCUSDT: 59400 }. */
export type PriceMap = Record<string, number>;
export type FilterMap = Record<string, SymbolFilters>;

export interface Portfolio {
  totalUsd: number;
  assets: AssetRow[];
  maxDriftPct: number;
  inBand: boolean;
}

export function symbolFor(asset: Asset): string {
  return `${asset}${QUOTE}`;
}

/** Non-quote target assets, in `targets` order. */
export function tradedAssets(targets: Record<Asset, number>): Asset[] {
  return Object.keys(targets).filter((asset) => asset !== QUOTE);
}

/* ------------------------------------------------------------------ */
/* Drift                                                               */
/* ------------------------------------------------------------------ */

export function computePortfolio(
  settings: Pick<Settings, "targets" | "driftThresholdPct">,
  balances: BalanceInput[],
  prices: PriceMap,
): Portfolio {
  const byAsset = new Map(balances.map((b) => [b.asset, b]));
  const raw = Object.entries(settings.targets).map(([asset, targetPct]) => {
    const balance = byAsset.get(asset);
    const free = balance?.free ?? 0;
    const locked = balance?.locked ?? 0;
    const priceUsd = asset === QUOTE ? 1 : (prices[symbolFor(asset)] ?? 0);
    const qty = free + locked;
    return { asset, free, locked, qty, priceUsd, targetPct, value: qty * priceUsd };
  });
  const total = raw.reduce((sum, row) => sum + row.value, 0);
  let maxDrift = 0;
  const assets: AssetRow[] = raw.map((row) => {
    const weight = total > 0 ? (row.value / total) * 100 : 0;
    const drift = total > 0 ? weight - row.targetPct : 0;
    maxDrift = Math.max(maxDrift, Math.abs(drift));
    return {
      asset: row.asset,
      qty: round(row.qty, 8),
      free: round(row.free, 8),
      locked: round(row.locked, 8),
      priceUsd: row.priceUsd,
      valueUsd: round(row.value, 2),
      weightPct: round(weight, 2),
      targetPct: row.targetPct,
      driftPct: round(drift, 2),
    };
  });
  const maxDriftPct = round(maxDrift, 2);
  return {
    totalUsd: round(total, 2),
    assets,
    maxDriftPct,
    inBand: maxDriftPct <= settings.driftThresholdPct,
  };
}

/* ------------------------------------------------------------------ */
/* Rebalance                                                           */
/* ------------------------------------------------------------------ */

export interface RebalancePlan {
  orders: TicketOrder[];
  capUsd: number;
  capped: boolean;
  stepsRemaining: number;
  maxDriftBefore: number;
  maxDriftAfter: number;
  notes: string[];
}

function fmtUsd(value: number): string {
  return `$${value.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

/** Step used for MARKET orders: MARKET_LOT_SIZE when it defines one, else LOT_SIZE. */
function marketStep(filters: SymbolFilters): string {
  return Number(filters.marketStepSize) > 0 ? filters.marketStepSize : filters.stepSize;
}

interface Leg {
  asset: Asset;
  symbol: string;
  side: "BUY" | "SELL";
  wantUsd: number;
  price: number;
  free: number;
  locked: number;
  filters: SymbolFilters;
}

/**
 * Sizes one MARKET leg. Returns null when the leg is below the exchange minimum.
 * Quantity is rounded DOWN to the lot step, so qty * price never exceeds `budgetUsd`.
 */
function sizeLeg(leg: Leg, budgetUsd: number): TicketOrder | null {
  if (budgetUsd <= 0 || leg.price <= 0) return null;
  let rawQty = budgetUsd / leg.price;
  if (leg.side === "SELL") rawQty = Math.min(rawQty, leg.free);
  const marketMax = Number(leg.filters.marketMaxQty);
  if (marketMax > 0) rawQty = Math.min(rawQty, marketMax);
  rawQty = Math.min(rawQty, Number(leg.filters.maxQty));
  const qtyText = floorToStep(rawQty, marketStep(leg.filters));
  const qty = Number(qtyText);
  const estUsd = qty * leg.price;
  const minQty = Math.max(Number(leg.filters.minQty), Number(leg.filters.marketMinQty));
  if (qty <= 0 || qty < minQty) return null;
  if (estUsd < leg.filters.minNotional) return null;
  return {
    symbol: leg.symbol,
    side: leg.side,
    qty,
    estPrice: leg.price,
    estUsd: Math.min(round(estUsd, 2), budgetUsd),
  };
}

export function planRebalance(input: {
  portfolio: Portfolio;
  settings: Settings;
  filters: FilterMap;
}): RebalancePlan {
  const { portfolio, settings, filters } = input;
  const capUsd = settings.capUsd;
  const notes: string[] = [];
  const empty: RebalancePlan = {
    orders: [],
    capUsd,
    capped: false,
    stepsRemaining: 0,
    maxDriftBefore: portfolio.maxDriftPct,
    maxDriftAfter: portfolio.maxDriftPct,
    notes,
  };
  if (portfolio.totalUsd <= 0) {
    notes.push("No tracked balance");
    return empty;
  }
  if (portfolio.inBand) {
    notes.push(`In band: max drift ${portfolio.maxDriftPct} <= ${settings.driftThresholdPct}`);
    return empty;
  }

  const total = portfolio.totalUsd;
  const legs: Leg[] = [];
  for (const row of portfolio.assets) {
    if (row.asset === QUOTE) continue;
    const symbol = symbolFor(row.asset);
    const symbolFilters = filters[symbol];
    if (!symbolFilters) {
      notes.push(`${row.asset}: no market data, skipped`);
      continue;
    }
    const deltaUsd = (row.targetPct / 100) * total - row.valueUsd;
    if (deltaUsd === 0) continue;
    legs.push({
      asset: row.asset,
      symbol,
      side: deltaUsd < 0 ? "SELL" : "BUY",
      wantUsd: Math.abs(deltaUsd),
      price: row.priceUsd,
      free: row.free,
      locked: row.locked,
      filters: symbolFilters,
    });
  }

  const bySizeDesc = (a: Leg, b: Leg) => b.wantUsd - a.wantUsd;
  const sells = legs.filter((leg) => leg.side === "SELL").sort(bySizeDesc);
  const buys = legs.filter((leg) => leg.side === "BUY").sort(bySizeDesc);

  const orders: TicketOrder[] = [];
  let stepsRemaining = 0;
  let capHit = false;
  const account = (leg: Leg, order: TicketOrder | null, limitedByCap: boolean) => {
    if (!order) {
      if (leg.wantUsd >= leg.filters.minNotional) {
        const lockedOut =
          leg.side === "SELL" && leg.locked > 0 && leg.free * leg.price < Math.min(leg.wantUsd, capUsd);
        notes.push(
          lockedOut
            ? `${leg.asset} SELL skipped: balance is locked in open orders`
            : `${leg.asset} ${leg.side} skipped: below exchange minimum or no free balance`,
        );
      }
      return;
    }
    orders.push(order);
    if (limitedByCap) {
      capHit = true;
      const left = leg.wantUsd - order.estUsd;
      if (left >= leg.filters.minNotional) {
        stepsRemaining = Math.max(stepsRemaining, Math.ceil(left / capUsd));
      }
    }
  };

  let sellProceeds = 0;
  for (const leg of sells) {
    const budget = Math.min(leg.wantUsd, capUsd);
    const order = sizeLeg(leg, budget);
    if (order && leg.free * leg.price < budget) {
      notes.push(`${leg.asset}: part of the balance is locked in open orders`);
    }
    account(leg, order, leg.wantUsd > capUsd);
    if (order) sellProceeds += order.estUsd;
  }

  // Buys are funded by this ticket's sell proceeds plus the quote SURPLUS over
  // its own target, never by quote the target says to keep. Otherwise a sell
  // leg that is locked in guard orders would let buys drain the quote balance
  // tap after tap without improving the portfolio.
  const quoteRow = portfolio.assets.find((row) => row.asset === QUOTE);
  const quoteFree = quoteRow?.free ?? 0;
  const quoteSurplus = Math.max(0, (quoteRow?.valueUsd ?? 0) - ((quoteRow?.targetPct ?? 0) / 100) * total);
  const bySurplus = quoteSurplus < quoteFree;
  let quoteAvailable = (Math.min(quoteFree, quoteSurplus) + sellProceeds) * (1 - QUOTE_BUFFER);
  for (const leg of buys) {
    const capBudget = Math.min(leg.wantUsd, capUsd);
    const budget = Math.min(capBudget, quoteAvailable);
    if (budget < capBudget) {
      notes.push(
        bySurplus
          ? `${leg.asset} BUY limited: ${QUOTE} is kept at its target, buys use sell proceeds`
          : `${leg.asset} BUY limited by free ${QUOTE}`,
      );
    }
    const order = sizeLeg(leg, budget);
    account(leg, order, leg.wantUsd > capUsd);
    if (order) quoteAvailable -= order.estUsd;
  }

  if (capHit) notes.unshift(`Capped at ${fmtUsd(capUsd)} per order`);

  // Projection: assume every order fills at its estimated price.
  const values = new Map(portfolio.assets.map((row) => [row.asset, row.valueUsd]));
  for (const order of orders) {
    const asset = order.symbol.slice(0, -QUOTE.length);
    const sign = order.side === "BUY" ? 1 : -1;
    values.set(asset, (values.get(asset) ?? 0) + sign * order.estUsd);
    values.set(QUOTE, (values.get(QUOTE) ?? 0) - sign * order.estUsd);
  }
  let maxAfter = 0;
  for (const row of portfolio.assets) {
    const weight = ((values.get(row.asset) ?? 0) / total) * 100;
    maxAfter = Math.max(maxAfter, Math.abs(weight - row.targetPct));
  }

  // Once the projected drift is inside the band, a further tap would only answer
  // "in band", so the ticket must not promise more steps.
  if (orders.length > 0 && maxAfter <= settings.driftThresholdPct) stepsRemaining = 0;

  return {
    orders,
    capUsd,
    capped: capHit && stepsRemaining > 0,
    stepsRemaining,
    maxDriftBefore: portfolio.maxDriftPct,
    maxDriftAfter: orders.length > 0 ? round(maxAfter, 2) : portfolio.maxDriftPct,
    notes,
  };
}

/* ------------------------------------------------------------------ */
/* Guard                                                               */
/* ------------------------------------------------------------------ */

export interface GuardPrices {
  stopPrice: number;
  stopLimitPrice: number;
  takePrice: number;
}

export function guardPrices(
  refPrice: number,
  rule: Settings["guard"],
  tickSize: string,
): GuardPrices {
  const stopText = roundToStep(refPrice * (1 - rule.stopPct / 100), tickSize, "floor");
  const stopLimitText = roundToStep(Number(stopText) * (1 - STOP_LIMIT_GAP), tickSize, "floor");
  const takeText = roundToStep(refPrice * (1 + rule.takePct / 100), tickSize, "round");
  return {
    stopPrice: Number(stopText),
    stopLimitPrice: Number(stopLimitText),
    takePrice: Number(takeText),
  };
}

/**
 * Quantity already covered by open SELL OCO orders on `symbol`.
 * Both legs of one OCO share an orderListId and cover the same coins, so each
 * list is counted once.
 */
export function protectedQtyFor(symbol: string, openOrders: OpenOrderRow[]): number {
  const perList = new Map<number, number>();
  for (const order of openOrders) {
    if (order.symbol !== symbol || order.side !== "SELL" || order.orderListId === -1) continue;
    perList.set(order.orderListId, Math.max(perList.get(order.orderListId) ?? 0, order.qty));
  }
  let sum = 0;
  for (const qty of perList.values()) sum += qty;
  return sum;
}

export function computeGuardPositions(input: {
  portfolio: Portfolio;
  openOrders: OpenOrderRow[];
  settings: Settings;
  filters: FilterMap;
}): GuardPosition[] {
  const positions: GuardPosition[] = [];
  for (const row of input.portfolio.assets) {
    if (row.asset === QUOTE || row.qty <= 0) continue;
    const symbol = symbolFor(row.asset);
    const symbolFilters = input.filters[symbol];
    if (!symbolFilters || row.priceUsd <= 0) continue;
    const prices = guardPrices(row.priceUsd, input.settings.guard, symbolFilters.tickSize);
    const protectedQty = Math.min(row.qty, protectedQtyFor(symbol, input.openOrders));
    const unprotectedQty = Number(floorToStep(Math.max(0, row.qty - protectedQty), "0.00000001"));
    const placeable = Number(floorToStep(unprotectedQty, symbolFilters.stepSize));
    const belowMinimum =
      placeable < Number(symbolFilters.minQty) ||
      placeable * prices.stopLimitPrice < symbolFilters.minNotional;
    positions.push({
      asset: row.asset,
      symbol,
      qty: row.qty,
      protectedQty: round(protectedQty, 8),
      unprotectedQty,
      unprotectedUsd: round(unprotectedQty * row.priceUsd, 2),
      protected: belowMinimum,
      refPrice: row.priceUsd,
      stopPrice: prices.stopPrice,
      takePrice: prices.takePrice,
    });
  }
  return positions;
}

export interface GuardPlan extends GuardPrices {
  asset: Asset;
  symbol: string;
  qty: number;
  refPrice: number;
  stopPct: number;
  takePct: number;
  estUsd: number;
  capped: boolean;
  notes: string[];
}

/** A plan, or the reason why no guard order can be placed right now. */
export type GuardPlanResult = { plan: GuardPlan; reason?: undefined } | { plan: null; reason: string };

/** Order types that count toward MAX_NUM_ALGO_ORDERS. */
const ALGO_TYPES = new Set(["STOP_LOSS", "STOP_LOSS_LIMIT", "TAKE_PROFIT", "TAKE_PROFIT_LIMIT"]);

export function openAlgoOrders(symbol: string, openOrders: OpenOrderRow[]): number {
  return openOrders.filter((order) => order.symbol === symbol && ALGO_TYPES.has(order.type)).length;
}

/** Largest OCO quantity whose biggest leg (the take profit) stays within the cap. */
export function guardCapQty(capUsd: number, takePrice: number): number {
  return takePrice > 0 ? capUsd / takePrice : 0;
}

function planGuardFor(
  position: GuardPosition,
  input: { portfolio: Portfolio; settings: Settings; filters: FilterMap; openOrders: OpenOrderRow[] },
): GuardPlanResult {
  const { portfolio, settings, filters } = input;
  const symbolFilters = filters[position.symbol];
  const row = portfolio.assets.find((r) => r.asset === position.asset);
  if (!symbolFilters || !row) return { plan: null, reason: `${position.asset}: no market data` };

  // Every SELL OCO holds one stop order, and the exchange limits those per symbol.
  const algoOpen = openAlgoOrders(position.symbol, input.openOrders);
  if (symbolFilters.maxAlgoOrders > 0 && algoOpen >= symbolFilters.maxAlgoOrders) {
    return {
      plan: null,
      reason: `OCO limit reached for ${position.symbol} (${algoOpen} of ${symbolFilters.maxAlgoOrders}). Raise /cap or cancel orders.`,
    };
  }

  const prices = guardPrices(position.refPrice, settings.guard, symbolFilters.tickSize);
  const notes: string[] = [];
  // The cap covers the largest leg: the take profit sits above the reference price.
  const capQty = guardCapQty(settings.capUsd, prices.takePrice);
  let rawQty = position.unprotectedQty;
  if (row.free < rawQty) {
    rawQty = row.free;
    notes.push(`${position.asset}: part of the balance is locked in open orders`);
  }
  const capped = rawQty > capQty;
  if (capped) {
    rawQty = capQty;
    notes.push(`Capped at ${fmtUsd(settings.capUsd)} per order`);
  }
  rawQty = Math.min(rawQty, Number(symbolFilters.maxQty));
  const qty = Number(floorToStep(rawQty, symbolFilters.stepSize));
  if (qty <= 0 || qty < Number(symbolFilters.minQty) || qty * prices.stopLimitPrice < symbolFilters.minNotional) {
    return {
      plan: null,
      reason:
        row.free < position.unprotectedQty
          ? `${position.asset}: balance is locked in open orders`
          : `${position.asset}: below the exchange minimum`,
    };
  }
  // PERCENT_PRICE_BY_SIDE: sell prices must stay inside the allowed band.
  if (
    prices.stopLimitPrice < position.refPrice * symbolFilters.askMultiplierDown ||
    prices.takePrice > position.refPrice * symbolFilters.askMultiplierUp
  ) {
    return { plan: null, reason: `${position.asset}: guard prices are outside the exchange price band` };
  }
  return {
    plan: {
      asset: position.asset,
      symbol: position.symbol,
      qty,
      refPrice: position.refPrice,
      ...prices,
      stopPct: settings.guard.stopPct,
      takePct: settings.guard.takePct,
      estUsd: Math.min(round(qty * position.refPrice, 2), settings.capUsd),
      capped,
      notes,
    },
  };
}

/**
 * Builds one SELL OCO for an unprotected position. Without `asset` the
 * candidates are tried from the largest unprotected value down, so one position
 * that cannot take an order (locked balance, OCO limit) does not hide the next.
 */
export function planGuard(input: {
  positions: GuardPosition[];
  portfolio: Portfolio;
  settings: Settings;
  filters: FilterMap;
  openOrders?: OpenOrderRow[];
  asset?: Asset;
}): GuardPlanResult {
  const context = { ...input, openOrders: input.openOrders ?? [] };
  const open = input.positions.filter((p) => !p.protected);
  const candidates = input.asset
    ? open.filter((p) => p.asset === input.asset)
    : [...open].sort((a, b) => b.unprotectedUsd - a.unprotectedUsd);
  let firstReason: string | null = null;
  for (const position of candidates) {
    const result = planGuardFor(position, context);
    if (result.plan) return result;
    firstReason ??= result.reason;
  }
  return {
    plan: null,
    reason: firstReason ?? (input.asset ? `${input.asset} is already protected` : "Every position is protected"),
  };
}

/* ------------------------------------------------------------------ */
/* Execution-time checks                                               */
/* ------------------------------------------------------------------ */

/** True when `fresh` differs from `reference` by more than the tolerance. */
export function priceMoved(reference: number, fresh: number, tolerance = PRICE_TOLERANCE): boolean {
  if (!(reference > 0) || !(fresh > 0)) return true;
  return Math.abs(fresh - reference) / reference > tolerance;
}

/**
 * Re-validates the cap at execution time against a fresh price. The quantity
 * can only shrink (the safe direction), never grow.
 */
export function clampQtyToCap(qty: number, freshPrice: number, capUsd: number, step: string): number {
  if (qty * freshPrice <= capUsd) return qty;
  return Number(floorToStep(capUsd / freshPrice, step));
}

/* ------------------------------------------------------------------ */
/* Settings validation (used by the Telegram commands)                 */
/* ------------------------------------------------------------------ */

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** Parses "/target BTC 50 ETH 30 USDT 20" arguments. Symbol existence is checked by the caller. */
export function parseTargets(args: string[]): Parsed<Record<Asset, number>> {
  if (args.length < 2 || args.length % 2 !== 0) {
    return { ok: false, error: "Use pairs like: /target BTC 50 ETH 30 USDT 20" };
  }
  const targets: Record<Asset, number> = {};
  for (let i = 0; i < args.length; i += 2) {
    const asset = (args[i] ?? "").toUpperCase();
    const weight = Number(args[i + 1]);
    if (!/^[A-Z0-9]{2,10}$/.test(asset)) return { ok: false, error: `Invalid asset: ${args[i]}` };
    if (!Number.isFinite(weight) || weight < 0 || weight > 100) {
      return { ok: false, error: `Invalid weight for ${asset}: ${args[i + 1]}` };
    }
    if (asset in targets) return { ok: false, error: `${asset} listed twice` };
    targets[asset] = weight;
  }
  const sum = Object.values(targets).reduce((a, b) => a + b, 0);
  if (Math.abs(sum - 100) > 0.001) return { ok: false, error: `Weights must sum to 100 (got ${round(sum, 2)})` };
  if (!(QUOTE in targets)) targets[QUOTE] = 0;
  if (Object.keys(targets).length > LIMITS.maxTargets) {
    return { ok: false, error: `At most ${LIMITS.maxTargets} assets` };
  }
  if (tradedAssets(targets).length === 0) return { ok: false, error: "Add at least one asset besides USDT" };
  return { ok: true, value: targets };
}

export function parseGuardRule(args: string[]): Parsed<Settings["guard"]> {
  const stopPct = Number(args[0]);
  const takePct = Number(args[1]);
  const { stopPct: s, takePct: t } = LIMITS;
  if (args.length !== 2 || !Number.isFinite(stopPct) || !Number.isFinite(takePct)) {
    return { ok: false, error: "Use: /guard <stop %> <take %>, e.g. /guard 2 4" };
  }
  if (stopPct < s.min || stopPct > s.max) return { ok: false, error: `Stop must be ${s.min}..${s.max} percent` };
  if (takePct < t.min || takePct > t.max) return { ok: false, error: `Take must be ${t.min}..${t.max} percent` };
  return { ok: true, value: { stopPct, takePct } };
}

export function parseCap(args: string[]): Parsed<number> {
  const cap = Number(args[0]);
  const { min, max } = LIMITS.capUsd;
  if (args.length !== 1 || !Number.isFinite(cap)) return { ok: false, error: "Use: /cap <USDT>, e.g. /cap 2000" };
  if (cap < min || cap > max) return { ok: false, error: `Cap must be ${min}..${max} USDT` };
  return { ok: true, value: round(cap, 2) };
}
