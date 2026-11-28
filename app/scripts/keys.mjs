// Keyboard remote for the simulator: turns key presses in this terminal into
// G2 touchpad input through the automation API (port 9899 by default).
// Made for recording the demo: the presenter drives the glasses live, and no
// session token is needed, so it also works right after pairing on camera.
//
//   node scripts/keys.mjs            (or: npm run keys)
//
//   Space or Enter   tap
//   d                double tap
//   Up / k           scroll up
//   Down / j         scroll down
//   m                context menu
//   q or Ctrl+C      quit
//
// Every key sends exactly one touchpad action, so the two-tap confirm is
// still two key presses. Nothing here talks to the backend.

import { emitKeypressEvents } from "node:readline";
import { input, ping } from "./lib/sim.mjs";

const MAP = {
  space: "click",
  return: "click",
  enter: "click",
  d: "double_click",
  up: "up",
  k: "up",
  down: "down",
  j: "down",
  m: "context_menu",
};

if (!process.stdin.isTTY) {
  console.error("Run this in a terminal: it reads single key presses.");
  process.exit(1);
}
if (!(await ping())) {
  console.error("Simulator automation API not reachable. Start it with --automation-port 9899.");
  process.exit(1);
}

console.log("Space/Enter tap | d double tap | Up/Down scroll | m menu | q quit");
emitKeypressEvents(process.stdin);
process.stdin.setRawMode(true);

let busy = Promise.resolve();
process.stdin.on("keypress", (_text, key = {}) => {
  if (key.name === "q" || (key.ctrl && key.name === "c")) {
    process.stdin.setRawMode(false);
    process.exit(0);
  }
  const action = MAP[key.name];
  if (!action) return;
  // Keep the actions in order even when keys come faster than the API answers.
  busy = busy.then(async () => {
    const t = new Date().toLocaleTimeString("en-GB", { hour12: false });
    try {
      await input(action);
      console.log(`${t}  ${action}`);
    } catch (err) {
      console.log(`${t}  ${action} failed: ${err.message}`);
    }
  });
});
