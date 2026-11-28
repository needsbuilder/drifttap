// Dev-only calibration frame: one column per 4-bit level, 0..15.

import { Bitmap, drawText, fillRect } from "./gfx";
import { CANVAS_H, CANVAS_W, type Frame } from "./screens";

export function renderRamp(): Frame {
  const c = new Bitmap(CANVAS_W, CANVAS_H);
  const w = CANVAS_W / 16;
  for (let level = 0; level < 16; level++) {
    fillRect(c, level * w, 0, w - 2, 150, level);
    drawText(c, String(level), level * w + w / 2, 164, 2, 15, "center");
  }
  return { headLeft: "GREY RAMP", headRight: "0..15", foot: "Dev calibration", canvas: c };
}
