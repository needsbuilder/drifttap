// Frame capture fallback for the demo video: polls the simulator's glasses
// framebuffer and writes numbered PNGs, for when a screen recorder is not an
// option or a pixel-exact HUD insert is wanted.
//
// Usage:
//   node scripts/capture.mjs <dir> [--fps 10] [--seconds 20] [--mp4 out.mp4]
//
//   <dir>        output directory, created if missing. Use one outside the repo
//                (frames are about 3 KB each, 10 per second).
//   --fps        capture rate, default 10
//   --seconds    stop after this long. Without it, stop with Ctrl+C.
//   --mp4        run ffmpeg at the end and write this file (needs ffmpeg on PATH)
//
// Frames are written on a fixed clock: when a poll is late or fails, the last
// good frame is written again for the missed slots, so frame N is always
// N / fps seconds into the capture and the video keeps real time.
//
// Turn the frames into a video by hand (2x, nearest neighbour keeps the pixels sharp):
//
//   ffmpeg -y -framerate 10 -i <dir>/frame-%06d.png \
//     -vf "scale=iw*2:ih*2:flags=neighbor" -r 30 -c:v libx264 -crf 16 -pix_fmt yuv420p out.mp4

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { flattenOnBlack, ping, rawGlassesPng, sleep } from "./lib/sim.mjs";

function flag(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const dirArg = process.argv[2];
if (!dirArg || dirArg.startsWith("--")) {
  console.error("Usage: node scripts/capture.mjs <dir> [--fps 10] [--seconds 20] [--mp4 out.mp4]");
  process.exit(1);
}
const dir = resolve(dirArg);
const fps = Number(flag("--fps") ?? 10);
const seconds = flag("--seconds") === undefined ? Infinity : Number(flag("--seconds"));
const mp4 = flag("--mp4") ? resolve(flag("--mp4")) : null;
if (!(fps > 0 && fps <= 30) || !(seconds > 0)) {
  console.error("--fps must be 1..30 and --seconds must be positive");
  process.exit(1);
}

function ffmpegArgs(framesDir, rate, out) {
  return [
    "-y",
    "-framerate", String(rate),
    "-i", join(framesDir, "frame-%06d.png"),
    "-vf", "scale=iw*2:ih*2:flags=neighbor",
    "-r", "30",
    "-c:v", "libx264",
    "-crf", "16",
    "-pix_fmt", "yuv420p",
    out,
  ];
}

let stop = false;
process.on("SIGINT", () => {
  stop = true;
});

async function main() {
  if (!(await ping())) throw new Error("simulator automation API not reachable (start it with --automation-port 9899)");
  mkdirSync(dir, { recursive: true });

  const interval = 1000 / fps;
  const limit = Number.isFinite(seconds) ? Math.round(seconds * fps) : Infinity;
  const start = performance.now();
  let written = 0;
  let polled = 0;
  let repeated = 0;
  let last = null;

  const write = (buffer) => {
    written += 1;
    writeFileSync(join(dir, `frame-${String(written).padStart(6, "0")}.png`), buffer);
  };

  console.log(`capturing ${fps} fps into ${dir}${Number.isFinite(seconds) ? ` for ${seconds} s` : " (Ctrl+C to stop)"}`);
  while (!stop && written < limit) {
    // Slot that should be on disk by now. Fill any gap with the last good frame.
    const due = Math.min(limit, Math.floor((performance.now() - start) / interval) + 1);
    try {
      last = flattenOnBlack(await rawGlassesPng());
      polled += 1;
    } catch {
      // Keep the clock running on a failed poll; the previous frame stands in.
    }
    if (last) {
      while (written < due - 1) {
        write(last);
        repeated += 1;
      }
      if (written < due) write(last);
    }
    const next = start + written * interval;
    await sleep(Math.max(0, next - performance.now()));
  }

  const elapsed = (performance.now() - start) / 1000;
  console.log(`wrote ${written} frames in ${elapsed.toFixed(1)} s (${polled} polls, ${repeated} repeated to hold the clock)`);
  if (written === 0) throw new Error("no frame captured");

  const out = mp4 ?? "out.mp4";
  const args = ffmpegArgs(dir, fps, out);
  if (!mp4) {
    console.log("make the video with:");
    console.log(`  ffmpeg ${args.map((a) => (/[\s*=%]/.test(a) ? `"${a}"` : a)).join(" ")}`);
    return;
  }
  const result = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args], { stdio: "inherit" });
  if (result.error) throw new Error(`ffmpeg not started: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`ffmpeg exited with ${result.status}`);
  console.log(`saved ${out}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
