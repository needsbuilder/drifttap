import { describe, expect, it } from "vitest";
import type { OpenOrderRow, Settings } from "../../shared/api.ts";
import {
  DEFAULT_SETTINGS,
  clampQtyToCap,
  computeGuardPositions,
  computePortfolio,
  guardPrices,
  parseCap,
  parseGuardRule,
  parseTargets,
  planGuard,
  planRebalance,
  priceMoved,
  protectedQtyFor,
  type BalanceInput,
  type FilterMap,
  type SymbolFilters,
} from "../src/domain.ts";

function filtersFor(symbol: string, base: string, stepSize: string): SymbolFilters {
  return {
    symbol,
    baseAsset: base,
    quoteAsset: "USDT",
    status: "TRADING",
    stepSize,
    minQty: stepSize,
    maxQty: "9000.00000000",
    marketStepSize: "0.00000000",
    marketMinQty: "0.00000000",
    marketMaxQty: "100.00000000",
    tickSize: "0.01000000",
    minPrice: "0.01000000",
    maxPrice: "1000000.00000000",
    minNotional: 5,
    maxNotional: 9000000,
    applyMinToMarket: true,
    bidMultiplierUp: 1.2,
    bidMultiplierDown: 0.5,
    askMultiplierUp: 2,
    askMultiplierDown: 0.8,
    maxAlgoOrders: 5,
  };
}

const FILTERS: FilterMap = {
  BTCUSDT: filtersFor("BTCUSDT", "BTC", "0.00001000"),
  ETHUSDT: filtersFor("ETHUSDT", "ETH", "0.00010000"),
};
const PRICES = { BTCUSDT: 59400, ETHUSDT: 1645 };
const settings = (patch: Partial<Settings> = {}): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), ...patch });
const bal = (asset: string, free: number, locked = 0): BalanceInput => ({ asset, free, locked });
const TESTNET = [bal("BTC", 1), bal("ETH", 1), bal("USDT", 10000), bal("DUST", 123)];

function oco(listId: number, symbol: string, qty: number, firstOrderId: number): OpenOrderRow[] {
  return [
    { symbol, orderId: firstOrderId, orderListId: listId, side: "SELL", type: "STOP_LOSS_LIMIT", qty, price: 58000, stopPrice: 58200 },
    { symbol, orderId: firstOrderId + 1, orderListId: listId, side: "SELL", type: "LIMIT_MAKER", qty, price: 61800, stopPrice: 0 },
  ];
}

describe("computePortfolio", () => {
  it("computes weights and signed drift for target assets only", () => {
    const p = computePortfolio(settings(), TESTNET, PRICES);
    expect(p.totalUsd).toBe(71045);
    expect(p.assets.map((a) => a.asset)).toEqual(["BTC", "ETH", "USDT"]);
    const [btc, eth, usdt] = p.assets;
    expect(btc?.weightPct).toBeCloseTo(83.61, 2);
    expect(btc?.driftPct).toBeCloseTo(33.61, 2);
    expect(eth?.driftPct).toBeCloseTo(-27.68, 2);
    expect(usdt?.priceUsd).toBe(1);
    expect(usdt?.driftPct).toBeCloseTo(-5.92, 2);
    expect(p.maxDriftPct).toBeCloseTo(33.61, 2);
    expect(p.inBand).toBe(false);
  });

  it("counts locked balance and reports in band at target", () => {
    const p = computePortfolio(settings(), [bal("BTC", 0.3, 0.2), bal("ETH", 10.9422), bal("USDT", 11880)], PRICES);
    expect(p.assets[0]?.qty).toBe(0.5);
    expect(p.assets[0]?.locked).toBe(0.2);
    expect(p.maxDriftPct).toBeLessThan(0.5);
    expect(p.inBand).toBe(true);
  });

  it("handles an empty account and missing assets", () => {
    const p = computePortfolio(settings(), [], PRICES);
    expect(p.totalUsd).toBe(0);
    expect(p.maxDriftPct).toBe(0);
    expect(p.assets.every((a) => a.qty === 0 && a.driftPct === 0)).toBe(true);
  });
});

describe("planRebalance", () => {
  const plan = (s: Settings, balances: BalanceInput[]) =>
    planRebalance({ portfolio: computePortfolio(s, balances, PRICES), settings: s, filters: FILTERS });

  it("puts sells first, rounds down to the lot step and caps every order", () => {
    const r = plan(settings(), TESTNET);
    expect(r.orders.map((o) => `${o.side} ${o.symbol}`)).toEqual(["SELL BTCUSDT", "BUY ETHUSDT"]);
    const [sell, buy] = r.orders;
    expect(sell?.qty).toBe(0.03367); // floor(2000 / 59400, 0.00001)
    // USDT is below its own target, so the buy is funded by the sell proceeds
    // only: floor(2000 * (1 - 0.002) / 1645, 0.0001).
    expect(buy?.qty).toBe(1.2133);
    for (const o of r.orders) {
      expect(o.estUsd).toBeLessThanOrEqual(2000);
      expect(o.qty * o.estPrice).toBeLessThanOrEqual(2000 + 1e-9);
    }
    expect(r.capped).toBe(true);
    expect(r.capUsd).toBe(2000);
    expect(r.notes[0]).toBe("Capped at $2,000 per order");
    // BTC needs to shed about $23,877: 12 taps in total, 11 after this one.
    expect(r.stepsRemaining).toBe(11);
    expect(r.maxDriftBefore).toBeCloseTo(33.61, 2);
    expect(r.maxDriftAfter).toBeLessThan(r.maxDriftBefore);
    expect(r.maxDriftAfter).toBeCloseTo(30.79, 1);
  });

  it("finishes in one step when the cap is not binding", () => {
    const s = settings({ capUsd: 5000, driftThresholdPct: 1 });
    const r = plan(s, [bal("BTC", 0.45), bal("ETH", 10.9422), bal("USDT", 12000)]);
    expect(r.orders.length).toBeGreaterThan(0);
    expect(r.capped).toBe(false);
    expect(r.stepsRemaining).toBe(0);
    expect(r.maxDriftAfter).toBeLessThan(0.5);
  });

  it("promises no further taps once the projected drift is inside the band", () => {
    // The demo account on 2026-11-29: BTC 58.2% / ETH 27.7% / USDT 14.1% of about $71k, cap $5,000.
    // One capped tap brings max drift from 8.2 to about 1.2 points, inside the 5 point band.
    const s = settings({ capUsd: 5000 });
    const r = plan(s, [bal("BTC", 0.6953), bal("ETH", 11.95), bal("USDT", 10000)]);
    expect(r.orders.length).toBeGreaterThan(0);
    expect(r.maxDriftAfter).toBeLessThanOrEqual(s.driftThresholdPct);
    expect(r.stepsRemaining).toBe(0);
    expect(r.capped).toBe(false);
  });

  it("returns no orders when in band", () => {
    const r = plan(settings(), [bal("BTC", 0.5), bal("ETH", 10.9422), bal("USDT", 11880)]);
    expect(r.orders).toEqual([]);
    expect(r.maxDriftAfter).toBe(r.maxDriftBefore);
  });

  it("skips legs below the minimum notional", () => {
    // Tiny portfolio: BTC far over target, ETH leg worth under $5.
    const s = settings({ targets: { BTC: 50, ETH: 2, USDT: 48 }, driftThresholdPct: 1 });
    const r = plan(s, [bal("BTC", 0.002), bal("ETH", 0), bal("USDT", 40)]);
    expect(r.orders.map((o) => o.symbol)).toEqual(["BTCUSDT"]);
    expect(r.orders.every((o) => o.estUsd >= 5)).toBe(true);
  });

  it("never sells more than the free balance", () => {
    const r = plan(settings(), [bal("BTC", 0.01, 0.99), bal("ETH", 1), bal("USDT", 10000)]);
    const sell = r.orders.find((o) => o.side === "SELL");
    expect(sell?.qty).toBe(0.01);
    expect(r.notes.some((n) => n.includes("locked"))).toBe(true);
  });

  it("limits buys to free quote plus sell proceeds", () => {
    const s = settings({ targets: { BTC: 50, ETH: 50, USDT: 0 }, capUsd: 5000 });
    const r = plan(s, [bal("BTC", 0.02), bal("ETH", 0), bal("USDT", 300)]);
    const buys = r.orders.filter((o) => o.side === "BUY");
    const spent = buys.reduce((sum, o) => sum + o.estUsd, 0);
    const proceeds = r.orders.filter((o) => o.side === "SELL").reduce((sum, o) => sum + o.estUsd, 0);
    expect(proceeds).toBeGreaterThan(0);
    expect(spent).toBeLessThanOrEqual(300 + proceeds);
    expect(spent).toBeGreaterThan(300); // sell proceeds are usable because sells go first
    expect(r.notes.some((n) => n.includes("limited by free USDT"))).toBe(true);
  });

  it("does not drain the quote balance when the overweight asset is locked in guard orders", () => {
    // BTC is fully locked in OCOs, so its sell leg cannot run. USDT sits at its
    // target, so there is no surplus to buy ETH with: the ticket must be empty.
    const r = plan(settings(), [bal("BTC", 0, 1.2), bal("ETH", 8), bal("USDT", 21000)]);
    expect(r.orders).toEqual([]);
    expect(r.maxDriftAfter).toBe(r.maxDriftBefore);
    expect(r.notes.some((n) => n.includes("locked in open orders"))).toBe(true);
  });

  it("spends only the quote surplus over its target when no sell funds the buy", () => {
    // USDT is about $3,088 over its 20% target, BTC is locked.
    const r = plan(settings({ capUsd: 5000 }), [bal("BTC", 0, 1), bal("ETH", 8), bal("USDT", 22000)]);
    const total = 59400 + 8 * 1645 + 22000;
    const surplus = 22000 - 0.2 * total;
    const buy = r.orders.find((o) => o.side === "BUY");
    expect(r.orders.length).toBe(1);
    expect(buy?.estUsd).toBeLessThanOrEqual(surplus);
    expect(buy?.estUsd).toBeGreaterThan(surplus * 0.99);
    expect(r.maxDriftAfter).toBeLessThanOrEqual(r.maxDriftBefore);
  });

  it("produces quantities that are exact multiples of the step", () => {
    const r = plan(settings({ capUsd: 1234.56 }), TESTNET);
    for (const o of r.orders) {
      const step = o.symbol === "BTCUSDT" ? 1e5 : 1e4;
      expect(Number.isInteger(Math.round(o.qty * step * 1e6) / 1e6)).toBe(true);
    }
  });
});

describe("guard", () => {
  it("rounds stop, stop-limit and take prices to the tick", () => {
    const g = guardPrices(59404.33, { stopPct: 2, takePct: 4 }, "0.01000000");
    expect(g.stopPrice).toBe(58216.24); // 58216.2434 floored
    expect(g.stopLimitPrice).toBe(58099.8); // 58216.24 * 0.998 = 58099.80752 floored
    expect(g.takePrice).toBe(61780.5); // 61780.5032 rounded
    expect(g.stopLimitPrice).toBeLessThan(g.stopPrice);
  });

  it("counts each OCO once, ignoring plain orders and buys", () => {
    const orders: OpenOrderRow[] = [
      ...oco(1, "BTCUSDT", 0.03, 10),
      ...oco(2, "BTCUSDT", 0.02, 20),
      ...oco(3, "ETHUSDT", 0.5, 30),
      { symbol: "BTCUSDT", orderId: 40, orderListId: -1, side: "SELL", type: "LIMIT", qty: 0.1, price: 70000, stopPrice: 0 },
      { symbol: "BTCUSDT", orderId: 41, orderListId: 9, side: "BUY", type: "LIMIT_MAKER", qty: 0.1, price: 50000, stopPrice: 0 },
    ];
    expect(protectedQtyFor("BTCUSDT", orders)).toBeCloseTo(0.05, 8);
    expect(protectedQtyFor("ETHUSDT", orders)).toBe(0.5);
  });

  const positionsFor = (s: Settings, balances: BalanceInput[], openOrders: OpenOrderRow[] = []) => {
    const portfolio = computePortfolio(s, balances, PRICES);
    return { portfolio, positions: computeGuardPositions({ portfolio, openOrders, settings: s, filters: FILTERS }) };
  };

  it("lists non-quote assets with a balance and their unprotected remainder", () => {
    const s = settings();
    const { positions } = positionsFor(s, [bal("BTC", 0.97, 0.03), bal("ETH", 0), bal("USDT", 10000)], oco(1, "BTCUSDT", 0.03, 10));
    expect(positions.map((p) => p.asset)).toEqual(["BTC"]); // ETH has no balance, USDT is the quote
    const btc = positions[0];
    expect(btc?.protectedQty).toBe(0.03);
    expect(btc?.unprotectedQty).toBe(0.97);
    expect(btc?.unprotectedUsd).toBe(57618);
    expect(btc?.protected).toBe(false);
    expect(btc?.stopPrice).toBe(58212);
    expect(btc?.takePrice).toBe(61776);
  });

  it("marks a position protected when the remainder is below the exchange minimum", () => {
    const s = settings();
    const { positions } = positionsFor(s, [bal("BTC", 0.00005, 0.03), bal("USDT", 100)], oco(1, "BTCUSDT", 0.03, 10));
    expect(positions[0]?.unprotectedQty).toBe(0.00005); // about $2.97, under the $5 minimum
    expect(positions[0]?.protected).toBe(true);
  });

  it("plans the largest unprotected position, capped at capUsd", () => {
    const s = settings();
    const { portfolio, positions } = positionsFor(s, TESTNET);
    const { plan } = planGuard({ positions, portfolio, settings: s, filters: FILTERS });
    expect(plan?.asset).toBe("BTC");
    // The cap covers the larger leg: floor(2000 / 61776, 0.00001), not 2000 / 59400.
    expect(plan?.qty).toBe(0.03237);
    expect((plan?.qty ?? 0) * (plan?.takePrice ?? 0)).toBeLessThanOrEqual(2000);
    expect((plan?.qty ?? 0) * (plan?.refPrice ?? 0)).toBeLessThanOrEqual(2000);
    expect(plan?.estUsd).toBeLessThanOrEqual(2000);
    expect(plan?.capped).toBe(true);
    expect(plan?.stopPrice).toBe(58212);
    expect(plan?.stopLimitPrice).toBe(58095.57);
    expect(plan?.takePrice).toBe(61776);
  });

  it("plans a requested asset without capping when it fits", () => {
    const s = settings();
    const { portfolio, positions } = positionsFor(s, TESTNET);
    const { plan } = planGuard({ positions, portfolio, settings: s, filters: FILTERS, asset: "ETH" });
    expect(plan?.symbol).toBe("ETHUSDT");
    expect(plan?.qty).toBe(1);
    expect(plan?.capped).toBe(false);
    expect(plan?.estUsd).toBe(1645);
  });

  it("returns null for the quote asset, unknown assets and fully protected books", () => {
    const s = settings();
    const { portfolio, positions } = positionsFor(s, TESTNET);
    expect(planGuard({ positions, portfolio, settings: s, filters: FILTERS, asset: "USDT" }).plan).toBeNull();
    expect(planGuard({ positions, portfolio, settings: s, filters: FILTERS, asset: "DOGE" }).plan).toBeNull();
    const covered = positionsFor(s, [bal("BTC", 0, 0.03), bal("USDT", 100)], oco(1, "BTCUSDT", 0.03, 10));
    const none = planGuard({ ...covered, settings: s, filters: FILTERS });
    expect(none.plan).toBeNull();
    expect(none.reason).toBe("Every position is protected");
  });

  it("keeps the take-profit leg within the cap for any allowed rule", () => {
    const s = settings({ guard: { stopPct: 2, takePct: 50 } });
    const { portfolio, positions } = positionsFor(s, TESTNET);
    const { plan } = planGuard({ positions, portfolio, settings: s, filters: FILTERS });
    expect(plan).not.toBeNull();
    expect((plan?.qty ?? 0) * (plan?.takePrice ?? 0)).toBeLessThanOrEqual(2000);
  });

  it("moves on to the next position when the largest one is locked in plain orders", () => {
    const s = settings();
    const limitSell: OpenOrderRow[] = [
      { symbol: "BTCUSDT", orderId: 1, orderListId: -1, side: "SELL", type: "LIMIT", qty: 1, price: 70000, stopPrice: 0 },
    ];
    const { portfolio, positions } = positionsFor(s, [bal("BTC", 0, 1), bal("ETH", 1), bal("USDT", 100)], limitSell);
    const { plan } = planGuard({ positions, portfolio, settings: s, filters: FILTERS, openOrders: limitSell });
    expect(plan?.asset).toBe("ETH");
    expect(plan?.qty).toBe(1);
    const btcOnly = planGuard({ positions, portfolio, settings: s, filters: FILTERS, openOrders: limitSell, asset: "BTC" });
    expect(btcOnly.plan).toBeNull();
    expect(btcOnly.reason).toContain("locked in open orders");
  });

  it("refuses a guard order once the exchange limit of stop orders per symbol is reached", () => {
    const s = settings();
    const five = [1, 2, 3, 4, 5].flatMap((n) => oco(n, "BTCUSDT", 0.03, n * 10));
    const { portfolio, positions } = positionsFor(s, [bal("BTC", 0.85, 0.15), bal("USDT", 100)], five);
    const full = planGuard({ positions, portfolio, settings: s, filters: FILTERS, openOrders: five });
    expect(full.plan).toBeNull();
    expect(full.reason).toContain("OCO limit reached for BTCUSDT (5 of 5)");
    const four = five.slice(0, 8);
    const room = planGuard({ positions, portfolio, settings: s, filters: FILTERS, openOrders: four });
    expect(room.plan?.asset).toBe("BTC");
  });

  it("only uses the free balance", () => {
    const s = settings();
    const locked: OpenOrderRow[] = [
      { symbol: "BTCUSDT", orderId: 1, orderListId: -1, side: "SELL", type: "LIMIT", qty: 0.99, price: 70000, stopPrice: 0 },
    ];
    const { portfolio, positions } = positionsFor(s, [bal("BTC", 0.01, 0.99), bal("USDT", 100)], locked);
    const { plan } = planGuard({ positions, portfolio, settings: s, filters: FILTERS });
    expect(plan?.qty).toBe(0.01);
    expect(plan?.capped).toBe(false);
  });
});

describe("execution checks", () => {
  it("flags price moves beyond 0.5%", () => {
    expect(priceMoved(100, 100.5)).toBe(false);
    expect(priceMoved(100, 100.51)).toBe(true);
    expect(priceMoved(100, 99.49)).toBe(true);
    expect(priceMoved(100, 0)).toBe(true);
  });

  it("only ever shrinks quantity to respect the cap", () => {
    expect(clampQtyToCap(0.03367, 59400, 2000, "0.00001")).toBe(0.03367);
    expect(clampQtyToCap(0.03367, 59600, 2000, "0.00001")).toBe(0.03355);
    expect(0.03355 * 59600).toBeLessThanOrEqual(2000);
  });
});

describe("settings parsing", () => {
  it("accepts valid targets and adds the quote asset", () => {
    expect(parseTargets(["btc", "50", "ETH", "30", "USDT", "20"])).toEqual({
      ok: true,
      value: { BTC: 50, ETH: 30, USDT: 20 },
    });
    expect(parseTargets(["BTC", "60", "ETH", "40"])).toEqual({ ok: true, value: { BTC: 60, ETH: 40, USDT: 0 } });
  });

  it("rejects bad targets", () => {
    expect(parseTargets(["BTC", "50", "ETH", "30"]).ok).toBe(false); // sum 80
    expect(parseTargets(["BTC", "50", "BTC", "50"]).ok).toBe(false);
    expect(parseTargets(["BTC", "-10", "USDT", "110"]).ok).toBe(false);
    expect(parseTargets(["BTC"]).ok).toBe(false);
    expect(parseTargets(["USDT", "100"]).ok).toBe(false);
    expect(parseTargets(["B$C", "100"]).ok).toBe(false);
  });

  it("bounds the guard rule and the cap", () => {
    expect(parseGuardRule(["2", "4"])).toEqual({ ok: true, value: { stopPct: 2, takePct: 4 } });
    expect(parseGuardRule(["0.1", "4"]).ok).toBe(false);
    expect(parseGuardRule(["2", "80"]).ok).toBe(false);
    expect(parseGuardRule(["2"]).ok).toBe(false);
    expect(parseCap(["2000"])).toEqual({ ok: true, value: 2000 });
    expect(parseCap(["9"]).ok).toBe(false);
    expect(parseCap(["5001"]).ok).toBe(false);
    expect(parseCap(["abc"]).ok).toBe(false);
  });
});
