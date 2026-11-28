/**
 * DEV ONLY, read only. Demo pre-flight helper: answers "how many taps would the
 * rebalance take with these rules?" without changing anything.
 *
 * It reads the live balances and prices from GET /api/state, then runs the same
 * pure planner the server uses (src/domain.ts) with the targets and cap given on
 * the command line. It never previews, never executes and never writes settings.
 *
 *   DRIFTTAP_TOKEN=<session> npx tsx scripts/whatif.ts --target "BTC 65 ETH 21 USDT 14" --cap 5000
 *   DRIFTTAP_TOKEN=<session> npx tsx scripts/whatif.ts            (current rules of that session)
 *   DRIFTTAP_TOKEN=<session> npx tsx scripts/whatif.ts --suggest  (print a one-tap /target line)
 */
import type { Settings, StateResponse } from "../../shared/api.ts";
import { getFilters } from "../src/binance.ts";
import {
  QUOTE,
  computePortfolio,
  guardCapQty,
  guardPrices,
  parseCap,
  parseTargets,
  planRebalance,
  symbolFor,
  tradedAssets,
  type FilterMap,
} from "../src/domain.ts";

const API = process.env.API_URL ?? "http://localhost:3102";
const TOKEN = process.env.DRIFTTAP_TOKEN ?? "";
const MAX_TAPS = 12;

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

interface Sim {
  taps: string[];
  driftPath: number[];
  inBandAfter: boolean;
}

/** Applies the planner tap after tap on a copy of the balances, at today's prices. */
function simulate(state: StateResponse, settings: Settings, filters: FilterMap): Sim {
  const balances = state.portfolio.assets.map((row) => ({ asset: row.asset, free: row.free, locked: row.locked }));
  for (const asset of Object.keys(settings.targets)) {
    if (!balances.some((b) => b.asset === asset)) balances.push({ asset, free: 0, locked: 0 });
  }
  const prices: Record<string, number> = {};
  for (const row of state.portfolio.assets) if (row.asset !== QUOTE) prices[symbolFor(row.asset)] = row.priceUsd;

  const taps: string[] = [];
  let portfolio = computePortfolio(settings, balances, prices);
  const driftPath = [portfolio.maxDriftPct];
  for (let tap = 0; tap < MAX_TAPS && !portfolio.inBand; tap += 1) {
    const plan = planRebalance({ portfolio, settings, filters });
    if (plan.orders.length === 0) break;
    for (const order of plan.orders) {
      const asset = order.symbol.slice(0, -QUOTE.length);
      const base = balances.find((b) => b.asset === asset);
      const quote = balances.find((b) => b.asset === QUOTE);
      if (!base || !quote) continue;
      const sign = order.side === "BUY" ? 1 : -1;
      base.free += sign * order.qty;
      quote.free -= sign * order.estUsd;
    }
    taps.push(plan.orders.map((o) => `${o.side} ${o.qty} ${o.symbol.slice(0, -QUOTE.length)} ~$${o.estUsd.toFixed(0)}`).join(", "));
    portfolio = computePortfolio(settings, balances, prices);
    driftPath.push(portfolio.maxDriftPct);
  }
  return { taps, driftPath, inBandAfter: portfolio.inBand };
}

/**
 * Targets that sit one capped order away from today's weights: the largest
 * non-quote asset is `shiftPct` points above its target, the smallest non-quote
 * asset the same amount below, everything else on target. Whole numbers only.
 */
function suggest(state: StateResponse, capUsd: number): Record<string, number> | null {
  const rows = state.portfolio.assets;
  const traded = rows.filter((r) => r.asset !== QUOTE && r.valueUsd > 0).sort((a, b) => b.weightPct - a.weightPct);
  if (traded.length < 2 || state.portfolio.totalUsd <= 0) return null;
  const heavy = traded[0];
  const light = traded[traded.length - 1];
  if (!heavy || !light) return null;
  const shift = Math.floor((capUsd / state.portfolio.totalUsd) * 100);
  const targets: Record<string, number> = {};
  for (const row of rows) targets[row.asset] = Math.round(row.weightPct);
  targets[heavy.asset] = Math.round(heavy.weightPct) - shift;
  // Whatever is left goes to the light asset so the weights still sum to 100.
  targets[light.asset] = 0;
  targets[light.asset] = 100 - Object.values(targets).reduce((a, b) => a + b, 0);
  return targets;
}

async function main(): Promise<void> {
  if (!TOKEN) throw new Error("Set DRIFTTAP_TOKEN to a session token");
  const response = await fetch(`${API}/api/state`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  if (!response.ok) throw new Error(`GET /api/state: HTTP ${response.status}`);
  const state = (await response.json()) as StateResponse;

  let capUsd = state.settings.capUsd;
  const capArg = arg("--cap");
  if (capArg !== undefined) {
    const parsed = parseCap([capArg]);
    if (!parsed.ok) throw new Error(parsed.error);
    capUsd = parsed.value;
  }

  let targets = state.settings.targets;
  const targetArg = arg("--target");
  if (targetArg !== undefined) {
    const parsed = parseTargets(targetArg.trim().split(/\s+/));
    if (!parsed.ok) throw new Error(parsed.error);
    targets = parsed.value;
  } else if (process.argv.includes("--suggest")) {
    const suggested = suggest(state, capUsd);
    if (!suggested) throw new Error("Need at least two non-quote assets with a balance");
    targets = suggested;
  }

  const settings: Settings = { ...state.settings, targets, capUsd };
  const filters = await getFilters(tradedAssets(targets).map(symbolFor));
  const sim = simulate(state, settings, filters);

  const now = state.portfolio.assets.map((r) => `${r.asset} ${r.weightPct.toFixed(1)}%`).join(" / ");
  const targetLine = Object.entries(targets).map(([a, w]) => `${a} ${w}`).join(" ");
  console.log(`Total     $${state.portfolio.totalUsd.toFixed(0)}  (${now})`);
  console.log(`Rules     /target ${targetLine}   /cap ${capUsd}   band ${settings.driftThresholdPct}`);
  console.log(`Drift     ${sim.driftPath.map((d) => d.toFixed(1)).join(" > ")} pts`);
  console.log(`Taps      ${sim.taps.length}${sim.inBandAfter ? " (ends in band)" : " (still out of band)"}`);
  sim.taps.forEach((tap, i) => console.log(`  tap ${i + 1}:  ${tap}`));

  for (const asset of tradedAssets(targets)) {
    const row = state.portfolio.assets.find((r) => r.asset === asset);
    const symbolFilters = filters[symbolFor(asset)];
    if (!row || !symbolFilters || row.priceUsd <= 0) continue;
    const prices = guardPrices(row.priceUsd, settings.guard, symbolFilters.tickSize);
    const perOrder = guardCapQty(capUsd, prices.takePrice);
    const orders = perOrder > 0 ? Math.ceil(row.qty / perOrder) : 0;
    const limit = symbolFilters.maxAlgoOrders;
    console.log(
      `Guard     ${asset}: one order covers about ${perOrder.toFixed(5)} of ${row.qty} ` +
        `(${orders} orders for the full position${limit > 0 ? `, exchange allows ${limit} per symbol` : ""})`,
    );
  }
}

main().catch((error: Error) => {
  console.error(`whatif failed: ${error.message}`);
  process.exit(1);
});
