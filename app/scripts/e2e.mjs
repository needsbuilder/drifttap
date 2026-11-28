// Real end-to-end run: drives the glasses app in the simulator against the REAL
// backend (server/, Binance Spot Testnet) and saves screenshots to ../docs/e2e.
// Every confirmed step places or cancels real testnet orders.
//
// Needs three things running:
//   (cd server && npm start)                                   backend on :3102
//   (cd app && npm run dev)                                    Vite on :5174
//   evenhub-simulator "http://localhost:5174/?token=<session>" --automation-port 9899
//
// Usage: DRIFTTAP_TOKEN=<session> node scripts/e2e.mjs
// The session token comes from POST /api/pair (or server/scripts/dev-pair.ts).
//
// The simulator returns the glasses framebuffer as RGBA with brightness in the
// alpha channel; screenshots are flattened onto black so they look like the HUD.

import { mkdirSync, writeFileSync } from "node:fs";
import { PNG } from "pngjs";

const SIM = process.env.SIM_URL ?? "http://127.0.0.1:9899";
const API = process.env.API_URL ?? "http://localhost:3102";
const TOKEN = process.env.DRIFTTAP_TOKEN ?? "";
const OUT = new URL("../../docs/e2e/", import.meta.url);

if (!TOKEN) {
  console.error("Set DRIFTTAP_TOKEN to a session token of the real backend");
  process.exit(1);
}

mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = [];
let failed = false;

function check(ok, text) {
  if (!ok) failed = true;
  const line = `${ok ? "OK  " : "FAIL"} ${text}`;
  log.push(line);
  console.log(line);
}

async function input(action, settleMs = 1500) {
  const res = await fetch(`${SIM}/api/input`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action }),
  });
  if (!res.ok) throw new Error(`input ${action}: HTTP ${res.status}`);
  await sleep(settleMs);
}

async function state() {
  const res = await fetch(`${API}/api/state`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  if (!res.ok) throw new Error(`state: HTTP ${res.status}`);
  return res.json();
}

async function shot(name) {
  const raw = Buffer.from(await (await fetch(`${SIM}/api/screenshot/glasses`)).arrayBuffer());
  const png = PNG.sync.read(raw);
  for (let i = 0; i < png.data.length; i += 4) {
    const a = png.data[i + 3] / 255;
    png.data[i] = Math.round(png.data[i] * a);
    png.data[i + 1] = Math.round(png.data[i + 1] * a);
    png.data[i + 2] = Math.round(png.data[i + 2] * a);
    png.data[i + 3] = 255;
  }
  writeFileSync(new URL(`${name}.png`, OUT), PNG.sync.write(png));
  console.log("saved", `${name}.png`);
}

async function phoneShot(name) {
  const raw = Buffer.from(await (await fetch(`${SIM}/api/screenshot/webview`)).arrayBuffer());
  writeFileSync(new URL(`${name}.png`, OUT), raw);
  console.log("saved", `${name}.png`);
}

async function consoleEntries(sinceId = 0) {
  const res = await fetch(`${SIM}/api/console?since_id=${sinceId}`);
  return (await res.json()).entries ?? [];
}

/** Tap, then wait until the backend reports a new receipt of the expected kind. */
async function confirmAndWait(kind, previousId) {
  await input("click", 0);
  const start = Date.now();
  while (Date.now() - start < 15000) {
    await sleep(300);
    const s = await state();
    if (s.lastReceipt && s.lastReceipt.id !== previousId && s.lastReceipt.kind === kind) {
      // Give the display a moment to draw the receipt (it auto-closes after 6 s).
      await sleep(1600);
      return s;
    }
  }
  throw new Error(`no ${kind} receipt within 15 s`);
}

async function main() {
  if ((await (await fetch(`${SIM}/api/ping`)).text()) !== "pong") throw new Error("simulator automation API not reachable");

  // Start from a freshly launched simulator on the DRIFT screen. Never double tap
  // on a root screen before the last step: that exits the app.
  let s = await state();
  check(s.openOrders.length === 0, `start: no open orders (${s.openOrders.length})`);
  check(!s.portfolio.inBand, `start: portfolio out of band (max drift ${s.portfolio.maxDriftPct})`);
  await input("context_menu", 600);
  await input("click", 2500); // first custom item: Refresh
  await shot("01-drift");
  await phoneShot("00-phone-linked");

  // Loop 1: one-tap drift rebalance
  await input("click", 2500);
  await shot("02-rebalance-ticket");
  let last = s.lastReceipt?.id ?? null;
  s = await confirmAndWait("REBALANCE", last);
  await shot("03-rebalance-receipt");
  check(s.lastReceipt.ok && s.lastReceipt.orderIds.length > 0, `rebalance receipt ${JSON.stringify(s.lastReceipt.lines)} orderIds ${s.lastReceipt.orderIds.join(", ")}`);
  await input("click", 2500);
  await shot("04-drift-after-rebalance");

  // Loop 2: one-tap position guard
  await input("down", 1500);
  await shot("05-guard");
  await input("click", 2500);
  await shot("06-guard-ticket");
  last = s.lastReceipt.id;
  s = await confirmAndWait("GUARD", last);
  await shot("07-guard-receipt");
  const listIds = [...new Set(s.openOrders.map((o) => o.orderListId))];
  check(s.lastReceipt.ok && s.openOrders.length === 2, `guard receipt ${JSON.stringify(s.lastReceipt.lines)} orderIds ${s.lastReceipt.orderIds.join(", ")} orderListId ${listIds.join(", ")}`);
  const pos = s.guard.positions.find((p) => p.protectedQty > 0);
  check(Boolean(pos), `guard: protectedQty ${pos?.protectedQty} ${pos?.asset} in state`);
  await input("click", 2500);
  await shot("08-guard-after");

  // Orders: cancel all
  await input("down", 1500);
  await shot("09-orders");
  await input("click", 1500);
  await shot("10-cancel-all-confirm");
  last = s.lastReceipt.id;
  s = await confirmAndWait("CANCEL_ALL", last);
  await shot("11-cancel-all-receipt");
  check(s.lastReceipt.ok && s.openOrders.length === 0, `cancel-all receipt ${JSON.stringify(s.lastReceipt.lines)} orderIds ${s.lastReceipt.orderIds.join(", ")}, open orders now ${s.openOrders.length}`);
  await input("click", 2500);
  await shot("12-orders-empty");

  // Root double tap must ask the host to close the app
  const entries = await consoleEntries();
  const before = entries.length ? entries[entries.length - 1].id : 0;
  await input("double_click", 1500);
  await shot("13-after-root-exit");
  const after = await consoleEntries(before);
  check(after.some((e) => String(e.message).includes("shutDownPageContainer(1)")), "root double tap called shutDownPageContainer(1)");

  const errors = (await consoleEntries()).filter((e) => e.level === "error");
  check(errors.length === 0, `console errors: ${errors.length}${errors.length ? " " + JSON.stringify(errors.slice(0, 3)) : ""}`);

  writeFileSync(new URL("run.log", OUT), log.join("\n") + "\n");
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
