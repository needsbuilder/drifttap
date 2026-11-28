/**
 * Smoke test against the real Binance Spot Testnet, using the keys in server/.env
 * directly (no pairing). Read-only by default.
 *
 *   npm run smoke               account summary + rebalance plan + guard plan
 *   npm run smoke -- --execute  also places ONE ~20 USDT MARKET buy and ONE ~20 USDT
 *                               SELL OCO on BTCUSDT, then cancels that OCO
 */
import { BINANCE_BASE, BinanceClient, getFilters, getPrices } from "../src/binance.ts";
import { floorToStep } from "../src/decimal.ts";
import {
  DEFAULT_SETTINGS,
  computeGuardPositions,
  computePortfolio,
  guardPrices,
  planGuard,
  planRebalance,
  symbolFor,
  tradedAssets,
} from "../src/domain.ts";
import { config } from "../src/env.ts";

const SMOKE_USD = 20;
const execute = process.argv.includes("--execute");
const settings = DEFAULT_SETTINGS;

async function main(): Promise<void> {
  if (!config.devApiKey || !config.devApiSecret) {
    throw new Error("Set BINANCE_TESTNET_API_KEY and BINANCE_TESTNET_API_SECRET in server/.env");
  }
  console.log(`Exchange: ${BINANCE_BASE}`);
  const client = new BinanceClient(config.devApiKey, config.devApiSecret);
  const symbols = tradedAssets(settings.targets).map(symbolFor);

  const readAll = async () => {
    const [account, prices, filters, open] = await Promise.all([
      client.account(),
      getPrices(symbols),
      getFilters(symbols),
      Promise.all(symbols.map((s) => client.openOrders(s))),
    ]);
    const tracked = new Set(Object.keys(settings.targets));
    const balances = account.balances
      .filter((b) => tracked.has(b.asset))
      .map((b) => ({ asset: b.asset, free: Number(b.free), locked: Number(b.locked) }));
    const portfolio = computePortfolio(settings, balances, prices);
    const openOrders = open.flat().map((o) => ({
      symbol: o.symbol,
      orderId: o.orderId,
      orderListId: o.orderListId,
      side: o.side,
      type: o.type,
      qty: Number(o.origQty) - Number(o.executedQty),
      price: Number(o.price),
      stopPrice: Number(o.stopPrice ?? 0),
    }));
    return { account, prices, filters, portfolio, openOrders };
  };

  const before = await readAll();
  console.log(`\nAccount: canTrade=${before.account.canTrade}, non-zero assets=${before.account.balances.length}`);
  console.table(
    before.portfolio.assets.map((r) => ({
      asset: r.asset,
      qty: r.qty,
      locked: r.locked,
      price: r.priceUsd,
      valueUsd: r.valueUsd,
      weight: r.weightPct,
      target: r.targetPct,
      drift: r.driftPct,
    })),
  );
  console.log(
    `Total $${before.portfolio.totalUsd}, max drift ${before.portfolio.maxDriftPct} pts, inBand=${before.portfolio.inBand}`,
  );
  console.log(`Open orders on tracked symbols: ${before.openOrders.length}`);

  const plan = planRebalance({ portfolio: before.portfolio, settings, filters: before.filters });
  console.log("\nRebalance plan (not executed by the smoke test):");
  console.table(plan.orders);
  console.log({
    capped: plan.capped,
    stepsRemaining: plan.stepsRemaining,
    maxDriftBefore: plan.maxDriftBefore,
    maxDriftAfter: plan.maxDriftAfter,
    notes: plan.notes,
  });

  const positions = computeGuardPositions({
    portfolio: before.portfolio,
    openOrders: before.openOrders,
    settings,
    filters: before.filters,
  });
  const guard = planGuard({ positions, portfolio: before.portfolio, settings, filters: before.filters });
  console.log("\nGuard plan (not executed by the smoke test):");
  console.log(guard);

  if (!execute) {
    console.log("\nRead-only run. Add --execute to place the small real testnet orders.");
    return;
  }

  const symbol = "BTCUSDT";
  const filters = before.filters[symbol];
  const price = before.prices[symbol];
  if (!filters || !price) throw new Error("No BTCUSDT market data");
  console.log(`\n[1/3] MARKET BUY BTC for $${SMOKE_USD} (quoteOrderQty)`);
  const bought = await client.marketOrder(symbol, "BUY", { quoteOrderQty: SMOKE_USD.toFixed(2) });
  if (!bought.known) throw new Error("MARKET order: no answer and the lookup could not settle it");
  const order = bought.result;
  const quantity = floorToStep(Number(order.executedQty), filters.stepSize);
  console.log({
    orderId: order.orderId,
    status: order.status,
    executedQty: order.executedQty,
    cummulativeQuoteQty: order.cummulativeQuoteQty,
    fills: order.fills?.length ?? 0,
  });
  if (order.status !== "FILLED") throw new Error(`MARKET order not filled: ${order.status}`);

  const fresh = (await getPrices([symbol]))[symbol] ?? price;
  const levels = guardPrices(fresh, settings.guard, filters.tickSize);
  const ocoParams = {
    symbol,
    quantity,
    takePrice: floorToStep(levels.takePrice, filters.tickSize),
    stopPrice: floorToStep(levels.stopPrice, filters.tickSize),
    stopLimitPrice: floorToStep(levels.stopLimitPrice, filters.tickSize),
  };
  console.log(`\n[2/3] SELL OCO at ref ${fresh}`, {
    symbol,
    side: "SELL",
    quantity,
    aboveType: "LIMIT_MAKER",
    abovePrice: ocoParams.takePrice,
    belowType: "STOP_LOSS_LIMIT",
    belowStopPrice: ocoParams.stopPrice,
    belowPrice: ocoParams.stopLimitPrice,
    belowTimeInForce: "GTC",
  });
  const placed = await client.ocoSell(ocoParams);
  if (!placed.known) throw new Error("OCO: no answer and the lookup could not settle it");
  const oco = placed.result;
  console.log({
    orderListId: oco.orderListId,
    listOrderStatus: oco.listOrderStatus,
    orderIds: oco.orders.map((o) => o.orderId),
    legs: oco.orderReports?.map((r) => ({
      orderId: r.orderId,
      type: r.type,
      price: r.price,
      stopPrice: r.stopPrice,
      status: r.status,
    })),
  });

  const lists = await client.openOrderLists();
  const listed = lists.some((l) => l.orderListId === oco.orderListId);
  const after = await readAll();
  const guarded = computeGuardPositions({
    portfolio: after.portfolio,
    openOrders: after.openOrders,
    settings,
    filters: after.filters,
  }).find((p) => p.asset === "BTC");
  console.log(`openOrderList contains it: ${listed}; domain protectedQty for BTC: ${guarded?.protectedQty}`);
  if (!listed) throw new Error("OCO not found in openOrderList");

  console.log(`\n[3/3] Cancel OCO #${oco.orderListId}`);
  const cancelled = await client.cancelOrderList(symbol, oco.orderListId);
  console.log({ orderListId: cancelled.orderListId, listOrderStatus: cancelled.listOrderStatus });
  const stillOpen = (await client.openOrderLists()).some((l) => l.orderListId === oco.orderListId);
  if (stillOpen) throw new Error("OCO still open after cancel");

  console.log("\nSMOKE OK", {
    marketOrderId: order.orderId,
    ocoOrderListId: oco.orderListId,
    ocoOrderIds: oco.orders.map((o) => o.orderId),
  });
}

main().catch((error: Error) => {
  console.error(`SMOKE FAILED: ${error.name}: ${error.message}`);
  process.exit(1);
});
