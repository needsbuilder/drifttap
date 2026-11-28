// Paced demo driver: performs the glasses-side steps of the demo video in the
// simulator, with human-like pauses, so the screen can be recorded while the
// presenter handles Telegram. See ../../docs/DEMO.md for the full runbook.
//
// It only does what a wearer can do: scroll and tap through the simulator
// automation API. Every order still needs the two taps (preview, then confirm);
// the script never calls a preview, execute or cancel route. The session token
// is used for one thing: reading GET /api/state to know when a receipt landed
// or a Telegram command changed a rule.
//
// Needs: backend on :3102, Vite on :5174, and a FRESHLY LAUNCHED simulator
//   evenhub-simulator "http://localhost:5174/?token=<session>" --automation-port 9899
// showing the DRIFT screen (or pass --start guard|orders).
//
// Usage:
//   DRIFTTAP_TOKEN=<session> node scripts/demo.mjs [options]
//
//   --auto            no keypress between acts: fixed delays instead
//   --acts a,b,c      acts to run, in this order. Default: glance,rebalance,guard,rule,panic
//   --start <screen>  root screen the simulator shows now: drift (default), guard, orders
//   --read <ms>       how long a ticket stays up before the confirming tap (default 4500)
//   --hold <ms>       how long a result stays on screen before the next step (default 3500)
//   --wait <s>        how long the rule and panic acts wait for Telegram (default 180, 25 with --auto)
//   --rule-screen <s> screen to show while a rule is changed from Telegram: guard (default) or drift
//   --cleanup         last step: cancel all open orders from the glasses (ORDERS, tap, tap)
//
// Acts:
//   glance     DRIFT screen, hold
//   rebalance  DRIFT: tap, read the ticket, tap, real MARKET fills, receipt, back to DRIFT
//   guard      scroll to GUARD: tap, read the ticket, tap, real OCO, receipt, back to GUARD
//   rule       hold a screen while you send /cap, /guard or /target in Telegram;
//              continues once the backend reports the new rule and the glasses polled it
//   panic      scroll to ORDERS, hold while you press Panic Cancel All in Telegram;
//              continues once the backend reports no open orders and the glasses polled it
//
// Places real Binance Spot TESTNET orders.

import { createInterface } from "node:readline";
import { fetchState, input, ping, sleep } from "./lib/sim.mjs";

const TOKEN = process.env.DRIFTTAP_TOKEN ?? "";
const SCREENS = ["drift", "guard", "orders"];
const ALL_ACTS = ["glance", "rebalance", "guard", "rule", "panic"];
/** Glasses poll interval (app/src/config.ts POLL_MS) plus drawing time. */
const GLASSES_POLL_MS = 11_500;
/** Receipt screen closes by itself after this long (RECEIPT_MS). */
const RECEIPT_MS = 6_000;
/** A ticket ignores taps this long after it appears (CONFIRM_DWELL_MS), and expires after 30 s. */
const MIN_READ_MS = 2_000;
const MAX_READ_MS = 20_000;

function flag(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const auto = process.argv.includes("--auto");
const cleanup = process.argv.includes("--cleanup");
const acts = (flag("--acts") ?? ALL_ACTS.join(",")).split(",").map((a) => a.trim()).filter(Boolean);
const readMs = Math.min(MAX_READ_MS, Math.max(MIN_READ_MS, Number(flag("--read") ?? 4500)));
const holdMs = Math.max(500, Number(flag("--hold") ?? 3500));
const waitMs = Number(flag("--wait") ?? (auto ? 25 : 180)) * 1000;
const ruleScreen = flag("--rule-screen") ?? "guard";
let position = SCREENS.indexOf(flag("--start") ?? "drift");

function usage(message) {
  console.error(message);
  console.error("Usage: DRIFTTAP_TOKEN=<session> node scripts/demo.mjs [--auto] [--acts glance,rebalance,guard,rule,panic] [--cleanup]");
  process.exit(1);
}
if (!TOKEN) usage("Set DRIFTTAP_TOKEN to the session token the simulator was launched with");
if (position < 0) usage("--start must be drift, guard or orders");
if (!SCREENS.includes(ruleScreen) || ruleScreen === "orders") usage("--rule-screen must be guard or drift");
for (const act of acts) if (!ALL_ACTS.includes(act)) usage(`Unknown act: ${act}`);
if (!auto && !process.stdin.isTTY) usage("No terminal for keypresses: run in a terminal or pass --auto");

/* ---------- pacing and log ---------- */

let t0 = 0;
const marks = [];

function stamp() {
  const s = t0 ? (performance.now() - t0) / 1000 : 0;
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, "0")}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
}

function say(text) {
  console.log(`[${stamp()}] ${text}`);
}

/** Pause with a little jitter so the taps do not land on a metronome. */
function human(ms) {
  return sleep(Math.round(ms * (0.88 + Math.random() * 0.24)));
}

const rl = auto ? null : createInterface({ input: process.stdin, output: process.stdout });

/** Between acts: wait for Enter, or a fixed delay with --auto. */
async function gate(text) {
  if (auto) {
    say(`next: ${text}`);
    await sleep(2000);
    return;
  }
  await new Promise((resolve) => rl.question(`\n>> Enter to ${text} `, resolve));
}

/* ---------- glasses actions ---------- */

async function tap(why) {
  say(`TAP     ${why}`);
  await input("click");
}

async function goTo(screen) {
  const target = SCREENS.indexOf(screen);
  while (position !== target) {
    // Scrolling down walks DRIFT > GUARD > ORDERS > DRIFT; take the short way.
    const forward = (target - position + SCREENS.length) % SCREENS.length;
    const dir = forward <= 1 ? "down" : "up";
    position = (position + (dir === "down" ? 1 : SCREENS.length - 1)) % SCREENS.length;
    say(`SCROLL  ${dir} to ${SCREENS[position].toUpperCase()}`);
    await input(dir);
    await human(1200);
  }
}

/** Polls the backend until `done(state)` is true. Returns the state, or null on timeout. */
async function waitFor(done, timeoutMs, everyMs = 400) {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    try {
      const s = await fetchState(TOKEN);
      if (done(s)) return s;
    } catch {
      // The backend may be busy with the write itself; keep polling.
    }
    await sleep(everyMs);
  }
  return null;
}

/**
 * The two-tap flow of one ticket: tap to preview, leave the ticket up long
 * enough to read, tap again to send, then wait for the receipt the backend
 * records. Returns the receipt, or null when none arrived.
 */
async function twoTap(kind, previewLabel) {
  const before = (await fetchState(TOKEN)).lastReceipt?.id ?? null;
  await tap(`1 of 2: ${previewLabel}`);
  const previewAt = performance.now();
  await human(readMs);
  await tap("2 of 2: send");
  const sentAt = performance.now();
  // Glasses hold the confirming tap for 320 ms, then the backend talks to the exchange.
  const s = await waitFor((x) => x.lastReceipt && x.lastReceipt.id !== before && x.lastReceipt.kind === kind, 45_000, 250);
  if (!s) {
    say(`NO ${kind} RECEIPT within 45 s. Check the glasses: an error screen means nothing was sent.`);
    return null;
  }
  const latency = Math.round(performance.now() - sentAt);
  marks.push({ step: `${kind} ticket on screen`, ms: Math.round(sentAt - previewAt) });
  marks.push({ step: `${kind} second tap to receipt`, ms: latency });
  const r = s.lastReceipt;
  say(`RECEIPT ${r.ok ? "OK" : "NOT OK"} after ${latency} ms: ${r.lines.join(" | ")}  ids ${r.orderIds.join(", ")}`);
  // Let the receipt close by itself (6 s), then the root screen redraws with fresh numbers.
  await sleep(RECEIPT_MS + 700);
  await human(holdMs);
  return r;
}

/* ---------- acts ---------- */

async function actGlance() {
  await goTo("drift");
  const s = await fetchState(TOKEN);
  say(`GLANCE  DRIFT: max drift ${s.portfolio.maxDriftPct.toFixed(1)} pts, band ${s.settings.driftThresholdPct}, total $${Math.round(s.portfolio.totalUsd)}`);
  await human(holdMs + 1000);
}

async function actRebalance() {
  await goTo("drift");
  const s = await fetchState(TOKEN);
  if (s.portfolio.inBand) {
    say("SKIP    rebalance: portfolio is in band, the glasses would only say NOTHING TO DO");
    return;
  }
  await twoTap("REBALANCE", "preview rebalance");
  const after = await fetchState(TOKEN);
  say(`DRIFT   now ${after.portfolio.maxDriftPct.toFixed(1)} pts (${after.portfolio.inBand ? "in band" : "out of band"})`);
}

async function actGuard() {
  await goTo("guard");
  await human(holdMs);
  const s = await fetchState(TOKEN);
  if (s.guard.unprotectedCount === 0) {
    say("SKIP    guard: every position is already protected");
    return;
  }
  await twoTap("GUARD", "preview guard order");
  const after = await fetchState(TOKEN);
  const lists = new Set(after.openOrders.map((o) => o.orderListId));
  say(`GUARD   open orders ${after.openOrders.length} in ${lists.size} OCO group(s)`);
}

async function actRule() {
  await goTo(ruleScreen);
  const before = JSON.stringify((await fetchState(TOKEN)).settings);
  say(`RULE    now send a rule in Telegram (/guard 3 6, /cap 3000, /target ...). Waiting up to ${waitMs / 1000} s`);
  const start = performance.now();
  const s = await waitFor((x) => JSON.stringify(x.settings) !== before, waitMs, 500);
  if (!s) {
    say("RULE    no rule change seen, moving on");
    return;
  }
  marks.push({ step: "rule change seen by backend poll", ms: Math.round(performance.now() - start) });
  say(`RULE    backend has the new rule: targets ${JSON.stringify(s.settings.targets)}, guard -${s.settings.guard.stopPct}/+${s.settings.guard.takePct}, cap ${s.settings.capUsd}`);
  say(`RULE    glasses pick it up on their next 10 s poll`);
  await sleep(GLASSES_POLL_MS);
  await human(holdMs);
}

async function actPanic() {
  await goTo("orders");
  await human(holdMs);
  const s = await fetchState(TOKEN);
  if (s.openOrders.length === 0) {
    say("SKIP    panic: there are no open orders");
    return;
  }
  say(`PANIC   ${s.openOrders.length} open orders. Now press Panic Cancel All in Telegram. Waiting up to ${waitMs / 1000} s`);
  const start = performance.now();
  const cleared = await waitFor((x) => x.openOrders.length === 0, waitMs, 500);
  if (!cleared) {
    say("PANIC   orders are still open, moving on");
    return;
  }
  marks.push({ step: "panic cancel seen by backend poll", ms: Math.round(performance.now() - start) });
  say("PANIC   backend reports 0 open orders. Glasses empty the list on their next 10 s poll");
  await sleep(GLASSES_POLL_MS);
  await human(holdMs);
}

/** Cancel all from the glasses. Still two taps: the first only opens the confirm screen. */
async function actCleanup() {
  const s = await fetchState(TOKEN);
  if (s.openOrders.length === 0) {
    say("CLEANUP nothing to cancel");
    return;
  }
  await goTo("orders");
  await human(1500);
  const before = s.lastReceipt?.id ?? null;
  await tap("1 of 2: cancel all (opens the confirm screen)");
  await human(2200);
  await tap("2 of 2: confirm cancel all");
  const done = await waitFor((x) => x.lastReceipt && x.lastReceipt.id !== before && x.lastReceipt.kind === "CANCEL_ALL", 45_000, 250);
  say(done ? `CLEANUP ${done.lastReceipt.lines.join(" | ")}; open orders now ${done.openOrders.length}` : "CLEANUP no CANCEL_ALL receipt within 45 s");
  await sleep(RECEIPT_MS + 700);
}

const RUN = { glance: actGlance, rebalance: actRebalance, guard: actGuard, rule: actRule, panic: actPanic };
const LABEL = {
  glance: "start: glance at DRIFT",
  rebalance: "run the rebalance (tap, read, tap)",
  guard: "scroll to GUARD and place the guard order (tap, read, tap)",
  rule: `hold ${ruleScreen.toUpperCase()} while you change a rule in Telegram`,
  panic: "scroll to ORDERS and wait for Panic Cancel All from Telegram",
};

async function main() {
  if (!(await ping())) throw new Error("simulator automation API not reachable (start it with --automation-port 9899)");
  const s = await fetchState(TOKEN);
  console.log(`linked as ${s.telegram.username ?? s.telegram.firstName ?? "?"}; targets ${JSON.stringify(s.settings.targets)}; cap ${s.settings.capUsd}; guard -${s.settings.guard.stopPct}/+${s.settings.guard.takePct}`);
  console.log(`max drift ${s.portfolio.maxDriftPct} pts (${s.portfolio.inBand ? "in band" : "out of band"}); unprotected ${s.guard.unprotectedCount}; open orders ${s.openOrders.length}`);
  console.log(`acts: ${acts.join(", ")}${cleanup ? ", then cleanup" : ""}; ticket read ${readMs} ms; ${auto ? "auto" : "Enter between acts"}`);

  for (const act of acts) {
    await gate(LABEL[act]);
    if (!t0) t0 = performance.now();
    await RUN[act]();
  }
  if (cleanup) {
    await gate("cancel all open orders from the glasses");
    if (!t0) t0 = performance.now();
    await actCleanup();
  }

  say("done");
  if (marks.length) {
    console.log("\nmeasured:");
    for (const m of marks) console.log(`  ${m.step.padEnd(36)} ${(m.ms / 1000).toFixed(1)} s`);
  }
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => rl?.close());
