// Shared helpers for the scripts that talk to the simulator automation API
// (demo.mjs, capture.mjs). Same calls as the ones in e2e.mjs.
//
// The simulator returns the glasses framebuffer as RGBA with brightness in the
// alpha channel; frames are flattened onto black so they look like the HUD.

import { PNG } from "pngjs";

export const SIM = process.env.SIM_URL ?? "http://127.0.0.1:9899";
export const API = process.env.API_URL ?? "http://localhost:3102";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** True when the simulator automation server answers. */
export async function ping() {
  try {
    return (await (await fetch(`${SIM}/api/ping`)).text()) === "pong";
  } catch {
    return false;
  }
}

/** Sends one touchpad action: up, down, click, double_click, context_menu. */
export async function input(action) {
  const res = await fetch(`${SIM}/api/input`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action }),
  });
  if (!res.ok) throw new Error(`input ${action}: HTTP ${res.status}`);
}

/** GET /api/state of the backend. Read only. */
export async function fetchState(token) {
  const res = await fetch(`${API}/api/state`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`GET /api/state: HTTP ${res.status}`);
  return res.json();
}

/** Raw glasses framebuffer as the simulator serves it (RGBA PNG, 576x288). */
export async function rawGlassesPng() {
  const res = await fetch(`${SIM}/api/screenshot/glasses`);
  if (!res.ok) throw new Error(`screenshot: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Flattens the alpha-as-brightness framebuffer onto black. Returns an opaque PNG buffer. */
export function flattenOnBlack(raw) {
  const png = PNG.sync.read(raw);
  for (let i = 0; i < png.data.length; i += 4) {
    const a = png.data[i + 3] / 255;
    png.data[i] = Math.round(png.data[i] * a);
    png.data[i + 1] = Math.round(png.data[i + 1] * a);
    png.data[i + 2] = Math.round(png.data[i + 2] * a);
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

export async function consoleEntries(sinceId = 0) {
  const res = await fetch(`${SIM}/api/console?since_id=${sinceId}`);
  return (await res.json()).entries ?? [];
}
