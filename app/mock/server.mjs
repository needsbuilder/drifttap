// DriftTap mock backend for glasses app development.
// Same routes and shapes as shared/api.ts, in-memory, no exchange calls.
//
//   node mock/server.mjs            -> http://localhost:3102
//
// Pairing: any 6-digit code except 000000, with a non-empty key and secret.
// A fixed token "mock-token" is always valid so headless runs can skip pairing.
// Test hooks (mock only):
//   POST /__mock/reset                  restore the initial account
//   POST /__mock/fail  {"code":"..."}   make the next execute call fail once
//   POST /__mock/set   {"inBand":true}  move balances onto the targets

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

const PORT = Number(process.env.PORT ?? 3102);
const BOT_USERNAME = "drifttap_g2_bot";
const TICKET_TTL_MS = Number(process.env.MOCK_TICKET_TTL_MS ?? 30_000);
const QUOTE = "USDT";
const LOT = { BTC: 0.00001, ETH: 0.0001 };
const TICK = 0.01;
const MIN_NOTIONAL = 10;

let db;
function reset() {
  db = {
    sessions: new Map([["mock-token", { username: "drift_demo", firstName: "Demo" }]]),
    prices: { BTC: 59400, ETH: 1645, USDT: 1 },
    balances: { BTC: { free: 1, locked: 0 }, ETH: { free: 1, locked: 0 }, USDT: { free: 10000, locked: 0 } },
    settings: {
      targets: { BTC: 50, ETH: 30, USDT: 20 },
      guard: { stopPct: 2, takePct: 4 },
      capUsd: 2000,
      driftThresholdPct: 5,
    },
    openOrders: [],
    tickets: new Map(),
    lastReceipt: null,
    nextOrderId: 7001,
    nextListId: 301,
    failNext: null,
    history: [],
  };
  // A plausible climb toward the current drift for the sparkline.
  const now = computePortfolio().maxDriftPct;
  for (let i = 0; i < 47; i++) {
    const t = i / 46;
    const wobble = Math.sin(i * 1.3) * 0.9 + Math.sin(i * 0.37) * 1.4;
    db.history.push(round(Math.max(0.4, 3 + (now - 3) * t * t + wobble), 2));
  }
  db.history.push(now);
}

const round = (n, d) => Math.round(n * 10 ** d) / 10 ** d;
const floorTo = (n, step) => Math.floor(n / step + 1e-9) * step;
const usd = (n, d = 2) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtQty = (n, asset) => n.toFixed(asset === "BTC" ? 5 : 4);

function computePortfolio() {
  const { targets } = db.settings;
  const rows = Object.keys(targets).map((asset) => {
    const b = db.balances[asset] ?? { free: 0, locked: 0 };
    const qty = b.free + b.locked;
    const priceUsd = db.prices[asset] ?? 0;
    return { asset, qty, free: b.free, locked: b.locked, priceUsd, valueUsd: qty * priceUsd };
  });
  const totalUsd = rows.reduce((s, r) => s + r.valueUsd, 0);
  let maxDriftPct = 0;
  const assets = rows.map((r) => {
    const weightPct = totalUsd > 0 ? (r.valueUsd / totalUsd) * 100 : 0;
    const targetPct = targets[r.asset];
    const driftPct = weightPct - targetPct;
    maxDriftPct = Math.max(maxDriftPct, Math.abs(driftPct));
    return {
      ...r,
      qty: round(r.qty, 8),
      free: round(r.free, 8),
      locked: round(r.locked, 8),
      valueUsd: round(r.valueUsd, 2),
      weightPct: round(weightPct, 2),
      targetPct,
      driftPct: round(driftPct, 2),
    };
  });
  maxDriftPct = round(maxDriftPct, 2);
  return {
    totalUsd: round(totalUsd, 2),
    assets,
    maxDriftPct,
    inBand: maxDriftPct <= db.settings.driftThresholdPct,
    driftHistory: db.history.slice(-48),
  };
}

function computeGuard() {
  const { guard } = db.settings;
  const positions = [];
  for (const asset of Object.keys(db.settings.targets)) {
    if (asset === QUOTE) continue;
    const b = db.balances[asset];
    const qty = b.free + b.locked;
    if (qty <= 0) continue;
    const symbol = asset + QUOTE;
    const protectedQty = db.openOrders
      .filter((o) => o.symbol === symbol && o.side === "SELL" && o.type === "LIMIT_MAKER" && o.orderListId !== -1)
      .reduce((s, o) => s + o.qty, 0);
    const refPrice = db.prices[asset];
    const unprotectedQty = Math.max(0, qty - protectedQty);
    const unprotectedUsd = unprotectedQty * refPrice;
    positions.push({
      asset,
      symbol,
      qty: round(qty, 8),
      protectedQty: round(protectedQty, 8),
      unprotectedQty: round(unprotectedQty, 8),
      unprotectedUsd: round(unprotectedUsd, 2),
      protected: unprotectedUsd < MIN_NOTIONAL,
      refPrice,
      stopPrice: round(floorTo(refPrice * (1 - guard.stopPct / 100), TICK), 2),
      takePrice: round(floorTo(refPrice * (1 + guard.takePct / 100), TICK), 2),
    });
  }
  return { positions, unprotectedCount: positions.filter((p) => !p.protected).length };
}

function state(session) {
  return {
    updatedAt: Date.now(),
    telegram: { username: session.username, firstName: session.firstName },
    settings: db.settings,
    portfolio: computePortfolio(),
    guard: computeGuard(),
    openOrders: db.openOrders,
    lastReceipt: db.lastReceipt,
  };
}

function simulateDriftAfter(orders) {
  const saved = JSON.parse(JSON.stringify(db.balances));
  for (const o of orders) applyMarket(o);
  const after = computePortfolio().maxDriftPct;
  db.balances = saved;
  return after;
}

function applyMarket(o) {
  const base = o.symbol.replace(QUOTE, "");
  const sign = o.side === "BUY" ? 1 : -1;
  db.balances[base].free += sign * o.qty;
  db.balances[QUOTE].free -= sign * o.qty * o.estPrice;
}

function previewRebalance() {
  const p = computePortfolio();
  const { capUsd } = db.settings;
  if (p.inBand) throw apiError(409, "NOTHING_TO_DO", "Portfolio is inside the drift band");
  const orders = [];
  let capped = false;
  let steps = 0;
  for (const row of p.assets) {
    if (row.asset === QUOTE) continue;
    const deltaUsd = ((row.targetPct - row.weightPct) / 100) * p.totalUsd;
    const want = Math.abs(deltaUsd);
    if (want < MIN_NOTIONAL) continue;
    if (want > capUsd) capped = true;
    steps = Math.max(steps, Math.ceil(want / capUsd) - 1);
    const qty = round(floorTo(Math.min(want, capUsd) / row.priceUsd, LOT[row.asset]), 8);
    if (qty * row.priceUsd < MIN_NOTIONAL) continue;
    orders.push({
      symbol: row.asset + QUOTE,
      side: deltaUsd > 0 ? "BUY" : "SELL",
      qty,
      estPrice: row.priceUsd,
      estUsd: round(qty * row.priceUsd, 2),
    });
  }
  if (orders.length === 0) throw apiError(409, "NOTHING_TO_DO", "No order passes the exchange minimum");
  orders.sort((a, b) => (a.side === b.side ? 0 : a.side === "SELL" ? -1 : 1));
  const ticket = {
    ticketId: "tk_" + randomBytes(6).toString("hex"),
    kind: "REBALANCE",
    expiresAt: Date.now() + TICKET_TTL_MS,
    orders,
    capUsd,
    capped,
    stepsRemaining: steps,
    maxDriftBefore: p.maxDriftPct,
    maxDriftAfter: simulateDriftAfter(orders),
    notes: capped ? [`Capped at $${usd(capUsd, 0)} per order`] : [],
  };
  db.tickets.set(ticket.ticketId, ticket);
  return ticket;
}

function previewGuard(asset) {
  const g = computeGuard();
  const open = g.positions.filter((p) => !p.protected).sort((a, b) => b.unprotectedUsd - a.unprotectedUsd);
  const pos = asset ? open.find((p) => p.asset === asset) : open[0];
  if (!pos) throw apiError(409, "NOTHING_TO_DO", "Every position already has a protective order");
  const { capUsd, guard } = db.settings;
  const free = db.balances[pos.asset].free;
  const maxQty = Math.min(pos.unprotectedQty, free, capUsd / pos.refPrice);
  const qty = round(floorTo(maxQty, LOT[pos.asset]), 8);
  if (qty * pos.refPrice < MIN_NOTIONAL) throw apiError(409, "NOTHING_TO_DO", "Remainder is below the exchange minimum");
  const capped = pos.unprotectedQty * pos.refPrice > capUsd;
  const ticket = {
    ticketId: "tk_" + randomBytes(6).toString("hex"),
    kind: "GUARD",
    expiresAt: Date.now() + TICKET_TTL_MS,
    asset: pos.asset,
    symbol: pos.symbol,
    qty,
    refPrice: pos.refPrice,
    stopPrice: pos.stopPrice,
    stopLimitPrice: round(floorTo(pos.stopPrice * 0.998, TICK), 2),
    takePrice: pos.takePrice,
    stopPct: guard.stopPct,
    takePct: guard.takePct,
    estUsd: round(qty * pos.refPrice, 2),
    capped,
    notes: capped ? [`Capped at $${usd(capUsd, 0)} per order`] : [],
  };
  db.tickets.set(ticket.ticketId, ticket);
  return ticket;
}

function takeTicket(ticketId, kind) {
  const ticket = db.tickets.get(ticketId);
  db.tickets.delete(ticketId);
  if (!ticket || ticket.kind !== kind || ticket.expiresAt < Date.now()) {
    throw apiError(410, "TICKET_EXPIRED", "Ticket expired or already used. Preview again.");
  }
  if (db.failNext) {
    const code = db.failNext;
    db.failNext = null;
    const messages = {
      PRICE_MOVED: "Price moved more than 0.5% since the preview",
      EXCHANGE_ERROR: "Binance: Account has insufficient balance for requested action.",
      CAP_EXCEEDED: "Order would exceed the per-order cap",
    };
    throw apiError(409, code, messages[code] ?? "Mock failure");
  }
  return ticket;
}

function pushReceipt(kind, lines, orderIds) {
  db.lastReceipt = {
    id: "rc_" + randomBytes(5).toString("hex"),
    at: Date.now(),
    kind,
    source: "GLASSES",
    ok: true,
    lines,
    orderIds,
  };
  db.history.push(computePortfolio().maxDriftPct);
  return db.lastReceipt;
}

function executeRebalance(ticketId) {
  const ticket = takeTicket(ticketId, "REBALANCE");
  const lines = [];
  const ids = [];
  for (const o of ticket.orders) {
    applyMarket(o);
    const base = o.symbol.replace(QUOTE, "");
    ids.push(db.nextOrderId++);
    lines.push(
      `${o.side === "SELL" ? "SOLD" : "BOUGHT"} ${fmtQty(o.qty, base)} ${base} @ ${usd(o.estPrice, 0)} = $${usd(o.estUsd)}`,
    );
  }
  return pushReceipt("REBALANCE", lines, ids);
}

function executeGuard(ticketId) {
  const t = takeTicket(ticketId, "GUARD");
  const listId = db.nextListId++;
  const takeId = db.nextOrderId++;
  const stopId = db.nextOrderId++;
  db.balances[t.asset].free -= t.qty;
  db.balances[t.asset].locked += t.qty;
  db.openOrders.push(
    { symbol: t.symbol, orderId: takeId, orderListId: listId, side: "SELL", type: "LIMIT_MAKER", qty: t.qty, price: t.takePrice, stopPrice: 0 },
    { symbol: t.symbol, orderId: stopId, orderListId: listId, side: "SELL", type: "STOP_LOSS_LIMIT", qty: t.qty, price: t.stopLimitPrice, stopPrice: t.stopPrice },
  );
  return pushReceipt(
    "GUARD",
    [
      `OCO SELL ${fmtQty(t.qty, t.asset)} ${t.asset} placed`,
      `STOP ${usd(t.stopPrice)} (-${t.stopPct}%)`,
      `TAKE ${usd(t.takePrice)} (+${t.takePct}%)`,
    ],
    [takeId, stopId],
  );
}

function cancelAll() {
  const n = db.openOrders.length;
  const ids = db.openOrders.map((o) => o.orderId);
  for (const [asset, b] of Object.entries(db.balances)) {
    b.free += b.locked;
    b.locked = 0;
    void asset;
  }
  db.openOrders = [];
  const receipt = pushReceipt("CANCEL_ALL", [n === 0 ? "No open orders" : `Cancelled ${n} open order${n === 1 ? "" : "s"}`], ids);
  return { receipt, cancelled: n };
}

function apiError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400",
};

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", ...CORS });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw apiError(400, "BAD_REQUEST", "Body is not valid JSON");
  }
}

function auth(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
  const session = m && db.sessions.get(m[1]);
  if (!session) throw apiError(401, "UNAUTHORIZED", "Session missing or expired");
  return { token: m[1], session };
}

async function route(req, res) {
  const url = new URL(req.url, "http://localhost");
  const key = `${req.method} ${url.pathname}`;
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS);
    return res.end();
  }
  if (key === "GET /api/health") return send(res, 200, { ok: true, exchange: "binance-spot-testnet", botUsername: BOT_USERNAME });
  if (key === "POST /__mock/reset") {
    reset();
    return send(res, 200, { ok: true });
  }
  if (key === "POST /__mock/fail") {
    db.failNext = (await readJson(req)).code ?? "PRICE_MOVED";
    return send(res, 200, { ok: true });
  }
  if (key === "POST /__mock/set") {
    const body = await readJson(req);
    if (body.inBand) {
      const total = computePortfolio().totalUsd;
      for (const [asset, pct] of Object.entries(db.settings.targets)) {
        db.balances[asset] = { free: ((pct + (asset === "BTC" ? 1.2 : asset === QUOTE ? -1.2 : 0)) / 100) * total / db.prices[asset], locked: 0 };
      }
      db.openOrders = [];
      db.history.push(computePortfolio().maxDriftPct);
    }
    return send(res, 200, { ok: true });
  }
  if (key === "POST /api/pair") {
    const body = await readJson(req);
    if (!/^\d{6}$/.test(body.code ?? "") || body.code === "000000") {
      throw apiError(400, "PAIR_CODE_INVALID", "That code is not valid or has expired. Send /start again.");
    }
    if (!body.apiKey || !body.apiSecret || String(body.apiKey).length < 8) {
      throw apiError(400, "BINANCE_KEY_INVALID", "Binance testnet rejected this API key");
    }
    const token = "s_" + randomBytes(16).toString("hex");
    const session = { username: "drift_demo", firstName: "Demo" };
    db.sessions.set(token, session);
    return send(res, 200, { token, telegram: session });
  }

  const { token, session } = auth(req);
  switch (key) {
    case "POST /api/unpair":
      if (token !== "mock-token") db.sessions.delete(token);
      return send(res, 200, { ok: true });
    case "GET /api/state":
      return send(res, 200, state(session));
    case "POST /api/rebalance/preview":
      return send(res, 200, previewRebalance());
    case "POST /api/guard/preview":
      return send(res, 200, previewGuard((await readJson(req)).asset));
    case "POST /api/rebalance/execute": {
      const receipt = executeRebalance((await readJson(req)).ticketId);
      return send(res, 200, { receipt, state: state(session) });
    }
    case "POST /api/guard/execute": {
      const receipt = executeGuard((await readJson(req)).ticketId);
      return send(res, 200, { receipt, state: state(session) });
    }
    case "POST /api/orders/cancel-all": {
      const { receipt, cancelled } = cancelAll();
      return send(res, 200, { receipt, cancelled, state: state(session) });
    }
    default:
      throw apiError(404, "BAD_REQUEST", `No route for ${key}`);
  }
}

reset();
createServer((req, res) => {
  route(req, res).catch((err) => {
    const status = err.status ?? 500;
    send(res, status, { error: { code: err.code ?? "INTERNAL", message: err.message } });
  });
}).listen(PORT, () => {
  console.log(`DriftTap mock backend on http://localhost:${PORT} (token: mock-token)`);
});
