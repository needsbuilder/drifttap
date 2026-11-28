// Drives every glasses screen through the simulator automation API and saves
// screenshots to ../docs/screens. Needs three things running:
//   npm run mock                      (mock backend, MOCK_URL, default :3102)
//   npm run dev                       (Vite on :5174)
//   evenhub-simulator "http://localhost:5174/?token=mock-token" --automation-port 9899
//
// Usage: node scripts/shots.mjs [--skip-expiry]
//
// The simulator returns the glasses framebuffer as RGBA with brightness in the
// alpha channel; screenshots are flattened onto black so they look like the HUD.

import { mkdirSync, writeFileSync } from "node:fs";
import { PNG } from "pngjs";

const SIM = process.env.SIM_URL ?? "http://127.0.0.1:9899";
const MOCK = process.env.MOCK_URL ?? "http://localhost:3102";
const OUT = new URL("../../docs/screens/", import.meta.url);
const skipExpiry = process.argv.includes("--skip-expiry");

mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const saved = [];

async function input(action, settleMs = 900) {
  const res = await fetch(`${SIM}/api/input`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action }),
  });
  if (!res.ok) throw new Error(`input ${action}: HTTP ${res.status}`);
  await sleep(settleMs);
}

async function mock(path, body = {}) {
  const res = await fetch(`${MOCK}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`mock ${path}: HTTP ${res.status}`);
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
  saved.push(`${name}.png`);
  console.log("saved", `${name}.png`);
}

async function phoneShot(name) {
  const raw = Buffer.from(await (await fetch(`${SIM}/api/screenshot/webview`)).arrayBuffer());
  writeFileSync(new URL(`${name}.png`, OUT), raw);
  saved.push(`${name}.png`);
  console.log("saved", `${name}.png`);
}

async function consoleSince(id) {
  const res = await fetch(`${SIM}/api/console?since_id=${id}`);
  return (await res.json()).entries ?? [];
}

async function lastConsoleId() {
  const entries = (await (await fetch(`${SIM}/api/console`)).json()).entries ?? [];
  return entries.length ? entries[entries.length - 1].id : 0;
}

async function main() {
  if ((await (await fetch(`${SIM}/api/ping`)).text()) !== "pong") throw new Error("simulator automation API not reachable");
  await mock("/__mock/reset");

  // Start from a freshly launched simulator on the DRIFT screen. Never double tap
  // here: on a root screen that exits the app and the simulator blanks the display.
  // Refresh through the context menu so the reset mock state is on screen.
  await input("context_menu", 600);
  await input("click", 1500); // first custom item: Refresh
  await shot("02-drift");
  await phoneShot("phone-linked");

  // Loop 1: rebalance
  await input("click", 1200);
  await shot("03-rebalance-ticket");
  await input("click", 1500);
  await shot("04-rebalance-receipt");
  await input("click", 1200);
  await shot("05-drift-after-rebalance");

  // Error: price moved between preview and execute
  await input("click", 1200);
  await mock("/__mock/fail", { code: "PRICE_MOVED" });
  await input("click", 1500);
  await shot("06-error-price-moved");
  await input("click", 1200); // re-preview
  await shot("07-rebalance-ticket-again");
  await input("double_click", 1200); // cancel
  await shot("08-drift-after-cancel");

  // Loop 2: guard
  await input("down", 1200);
  await shot("09-guard");
  await input("click", 1200);
  await shot("10-guard-ticket");
  await input("click", 1500);
  await shot("11-guard-receipt");
  await input("click", 1200);
  await shot("12-guard-after");

  // Orders and cancel all
  await input("down", 1200);
  await shot("13-orders");
  await input("click", 1000);
  await shot("14-cancel-all-confirm");
  await input("click", 1500);
  await shot("15-cancel-all-receipt");
  await input("click", 1200);
  await shot("16-orders-empty");

  // Ticket expiry (mock TTL is 30 s unless MOCK_TICKET_TTL_MS is set)
  await input("down", 1200); // back on DRIFT
  if (!skipExpiry) {
    await input("click", 1200);
    console.log("waiting for the ticket to expire...");
    await sleep(Number(process.env.MOCK_TICKET_TTL_MS ?? 30000) + 2500);
    await shot("17-error-ticket-expired");
    await input("double_click", 1200);
  }

  // In band
  await mock("/__mock/set", { inBand: true });
  await input("context_menu", 600);
  await input("click", 1500);
  await shot("18-drift-in-band");
  await input("click", 1200);
  await shot("19-error-nothing-to-do");
  await input("click", 1200);

  // Context menu, then unlink through it
  await input("context_menu", 800);
  await shot("20-context-menu");
  await input("down", 400);
  await input("down", 400);
  await input("click", 1200);
  await shot("21-unlink-confirm");
  await input("click", 1500);
  await shot("01-unlinked");
  await phoneShot("phone-unlinked");

  // Root double tap must raise the system exit dialog
  const before = await lastConsoleId();
  await input("double_click", 1200);
  await shot("22-after-root-exit");
  const logs = await consoleSince(before);
  const exitCall = logs.some((e) => String(e.message).includes("shutDownPageContainer(1)"));
  console.log(exitCall ? "OK: root double tap called shutDownPageContainer(1)" : "FAIL: no shutDownPageContainer(1) log after root double tap");

  console.log(`\n${saved.length} screenshots in ${OUT.pathname}`);
  if (!exitCall) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
