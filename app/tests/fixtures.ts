import type { GuardTicket, RebalanceTicket, Receipt, StateResponse } from "../../shared/api";

export function makeState(overrides: Partial<StateResponse> = {}): StateResponse {
  return {
    updatedAt: 1_700_000_000_000,
    telegram: { username: "drift_demo", firstName: "Demo" },
    settings: { targets: { BTC: 50, ETH: 30, USDT: 20 }, guard: { stopPct: 2, takePct: 4 }, capUsd: 2000, driftThresholdPct: 5 },
    portfolio: {
      totalUsd: 71045,
      assets: [
        { asset: "BTC", qty: 1, free: 1, locked: 0, priceUsd: 59400, valueUsd: 59400, weightPct: 83.61, targetPct: 50, driftPct: 33.61 },
        { asset: "ETH", qty: 1, free: 1, locked: 0, priceUsd: 1645, valueUsd: 1645, weightPct: 2.32, targetPct: 30, driftPct: -27.68 },
        { asset: "USDT", qty: 10000, free: 10000, locked: 0, priceUsd: 1, valueUsd: 10000, weightPct: 14.08, targetPct: 20, driftPct: -5.92 },
      ],
      maxDriftPct: 33.61,
      inBand: false,
      driftHistory: [3, 4, 6, 9, 14, 20, 27, 33.61],
    },
    guard: {
      positions: [
        { asset: "BTC", symbol: "BTCUSDT", qty: 1, protectedQty: 0, unprotectedQty: 1, unprotectedUsd: 59400, protected: false, refPrice: 59400, stopPrice: 58212, takePrice: 61776 },
        { asset: "ETH", symbol: "ETHUSDT", qty: 1, protectedQty: 0, unprotectedQty: 1, unprotectedUsd: 1645, protected: false, refPrice: 1645, stopPrice: 1612.1, takePrice: 1710.8 },
      ],
      unprotectedCount: 2,
    },
    openOrders: [],
    lastReceipt: null,
    ...overrides,
  };
}

export const OCO_ORDERS: StateResponse["openOrders"] = [
  { symbol: "BTCUSDT", orderId: 7001, orderListId: 301, side: "SELL", type: "LIMIT_MAKER", qty: 0.03367, price: 61776, stopPrice: 0 },
  { symbol: "BTCUSDT", orderId: 7002, orderListId: 301, side: "SELL", type: "STOP_LOSS_LIMIT", qty: 0.03367, price: 58095.57, stopPrice: 58212 },
];

export function makeRebalanceTicket(expiresAt: number): RebalanceTicket {
  return {
    ticketId: "tk_1",
    kind: "REBALANCE",
    expiresAt,
    orders: [
      { symbol: "BTCUSDT", side: "SELL", qty: 0.03367, estPrice: 59400, estUsd: 2000 },
      { symbol: "ETHUSDT", side: "BUY", qty: 1.2158, estPrice: 1645, estUsd: 1999.99 },
    ],
    capUsd: 2000,
    capped: true,
    stepsRemaining: 11,
    maxDriftBefore: 33.61,
    maxDriftAfter: 30.8,
    notes: ["Capped at $2,000 per order"],
  };
}

export function makeGuardTicket(expiresAt: number): GuardTicket {
  return {
    ticketId: "tk_2",
    kind: "GUARD",
    expiresAt,
    asset: "BTC",
    symbol: "BTCUSDT",
    qty: 0.03367,
    refPrice: 59400,
    stopPrice: 58212,
    stopLimitPrice: 58095.57,
    takePrice: 61776,
    stopPct: 2,
    takePct: 4,
    estUsd: 2000,
    capped: true,
    notes: [],
  };
}

export function makeReceipt(kind: Receipt["kind"] = "REBALANCE"): Receipt {
  return {
    id: "rc_1",
    at: 1_700_000_000_000,
    kind,
    source: "GLASSES",
    ok: true,
    lines: ["SOLD 0.03367 BTC @ 59,400 = $2,000.00", "BOUGHT 1.2158 ETH @ 1,645 = $1,999.99"],
    orderIds: [7001, 7002],
  };
}
