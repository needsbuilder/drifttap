// Demo take recorder: grabs three sources on their own clocks and names every
// frame by milliseconds since start, so the edit can line them up later.
//   glasses  simulator /api/screenshot/glasses (flattened on black), PNG
//   webview  simulator /api/screenshot/webview (the phone page), PNG
//   tg       Telegram desktop window via screencapture -l <windowId>, JPEG
// Usage: node demo/rec.mjs <outDir> <telegramWindowNumber>
// Stop with: touch <outDir>/STOP
// Marks: append lines "<label>" to <outDir>/marks.in; they are stamped into marks.tsv.
import { mkdirSync, writeFileSync, existsSync, readFileSync, appendFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { rawGlassesPng, flattenOnBlack, SIM, sleep } from "../app/scripts/lib/sim.mjs";

const run = promisify(execFile);
const [out, tgWin] = process.argv.slice(2);
if (!out || !tgWin) throw new Error("usage: rec.mjs <outDir> <telegramWindowNumber>");
for (const d of ["glasses", "webview", "tg"]) mkdirSync(join(out, d), { recursive: true });
const t0 = performance.now();
const now = () => Math.round(performance.now() - t0);
const pad = (n) => String(n).padStart(8, "0");
let stop = false;
const counts = { glasses: 0, webview: 0, tg: 0 };

async function loop(name, everyMs, grab) {
  while (!stop) {
    const start = performance.now();
    try {
      await grab(now());
      counts[name]++;
    } catch {
      // a missed frame just holds the previous one in the edit
    }
    const left = everyMs - (performance.now() - start);
    if (left > 0) await sleep(left);
  }
}

const glasses = loop("glasses", 100, async (t) => {
  writeFileSync(join(out, "glasses", `${pad(t)}.png`), flattenOnBlack(await rawGlassesPng()));
});
const webview = loop("webview", 250, async (t) => {
  const res = await fetch(`${SIM}/api/screenshot/webview`);
  if (!res.ok) throw new Error(String(res.status));
  writeFileSync(join(out, "webview", `${pad(t)}.png`), Buffer.from(await res.arrayBuffer()));
});
const tg = loop("tg", 250, async (t) => {
  await run("screencapture", ["-l", tgWin, "-o", "-x", "-t", "jpg", join(out, "tg", `${pad(t)}.jpg`)]);
});
const control = (async () => {
  let seen = 0;
  while (!stop) {
    if (existsSync(join(out, "STOP"))) stop = true;
    const f = join(out, "marks.in");
    if (existsSync(f)) {
      const lines = readFileSync(f, "utf8").split("\n").filter(Boolean);
      for (const l of lines.slice(seen)) appendFileSync(join(out, "marks.tsv"), `${now()}\t${l}\n`);
      seen = lines.length;
    }
    await sleep(100);
  }
})();
console.log(`recording into ${out}`);
await Promise.all([glasses, webview, tg, control]);
console.log(`stopped at ${now()} ms`, counts);
