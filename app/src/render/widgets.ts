// Reusable pixel widgets drawn into a Bitmap. All pure.

import { Bitmap, dashedHLine, drawText, fillRect, hatchRect, line, strokeRect } from "./gfx";

/**
 * Brightness roles used across screens (4-bit levels, 0..15).
 *
 * The simulator (which states it matches the glasses) shows levels 9..15 at
 * full brightness and spreads the visible steps over 1..8, so the secondary
 * roles sit low on purpose: 4 reads as about 70% and 2 as about 50%.
 * `npm run dev` + `?ramp=1` draws a 16-step ramp to re-check this on a device.
 */
export const LV = {
  bright: 15,
  strong: 7,
  mid: 4,
  fill: 3,
  dim: 2,
  faint: 1,
  off: 0,
} as const;

export interface WeightBarGeometry {
  /** x of the current-weight edge, relative to the bitmap */
  currentX: number;
  /** x of the target marker, relative to the bitmap */
  targetX: number;
}

/**
 * Horizontal weight bar. The part shared by current and target is mid grey,
 * the overshoot beyond the target is full brightness, a shortfall is hatched,
 * and the target itself is a bright marker that sticks out above and below.
 */
export function drawWeightBar(
  bmp: Bitmap,
  x: number,
  y: number,
  w: number,
  h: number,
  weightPct: number,
  targetPct: number,
): WeightBarGeometry {
  const inner = w - 2;
  const toX = (pct: number) => x + 1 + Math.round((Math.max(0, Math.min(100, pct)) / 100) * inner);
  const currentX = toX(weightPct);
  const targetX = toX(targetPct);

  strokeRect(bmp, x, y, w, h, LV.mid);
  const top = y + 3;
  const bodyH = h - 6;
  const sharedEnd = Math.min(currentX, targetX);
  fillRect(bmp, x + 3, top, Math.max(0, sharedEnd - (x + 3)), bodyH, LV.fill);
  if (currentX > targetX) fillRect(bmp, targetX, top, Math.min(currentX, x + w - 3) - targetX, bodyH, LV.bright);
  else if (currentX < targetX) hatchRect(bmp, currentX, top, targetX - currentX, bodyH, LV.mid, 4);

  // Target marker: dark gutter so it stays visible on top of a bright fill.
  fillRect(bmp, targetX - 2, y + 1, 5, h - 2, LV.off);
  fillRect(bmp, targetX - 1, y - 4, 3, h + 8, LV.bright);
  fillRect(bmp, targetX - 3, y - 4, 7, 2, LV.bright);
  fillRect(bmp, targetX - 3, y + h + 2, 7, 2, LV.bright);
  return { currentX, targetX };
}

/** Thin coverage bar: filled share of `part / whole`. */
export function drawCoverageBar(bmp: Bitmap, x: number, y: number, w: number, h: number, part: number, whole: number): number {
  const ratio = whole > 0 ? Math.max(0, Math.min(1, part / whole)) : 0;
  strokeRect(bmp, x, y, w, h, LV.mid);
  let fill = Math.round((w - 4) * ratio);
  if (ratio > 0 && fill < 2) fill = 2; // keep a small covered share visible
  fillRect(bmp, x + 2, y + 2, fill, h - 4, LV.bright);
  return fill;
}

/**
 * Sparkline of recent max-drift samples with a dashed band threshold.
 * Returns the y of the last sample so tests can assert the scale.
 */
export function drawSparkline(
  bmp: Bitmap,
  x: number,
  y: number,
  w: number,
  h: number,
  values: number[],
  threshold: number,
): { lastY: number; thresholdY: number } {
  const top = Math.max(threshold, ...values, 0.0001) * 1.12;
  const toY = (v: number) => y + h - 1 - Math.round((Math.max(0, v) / top) * (h - 1));
  const thresholdY = toY(threshold);
  dashedHLine(bmp, x, thresholdY, w, LV.mid, 3, 4);
  fillRect(bmp, x, y + h - 1, w, 1, LV.dim);

  const pts = values.length > 0 ? values : [0];
  const usable = w - 6;
  const step = pts.length > 1 ? usable / (pts.length - 1) : 0;
  let px = x + 1;
  let py = toY(pts[0]);
  for (let i = 1; i < pts.length; i++) {
    const nx = x + 1 + Math.round(i * step);
    const ny = toY(pts[i]);
    line(bmp, px, py - 1, nx, ny - 1, LV.bright, 2);
    px = nx;
    py = ny;
  }
  fillRect(bmp, px - 2, py - 3, 6, 6, LV.bright);
  return { lastY: py, thresholdY };
}

function fillShieldShape(bmp: Bitmap, x: number, y: number, w: number, h: number, level: number): void {
  const flat = Math.round(h * 0.45);
  const cx = x + w / 2;
  for (let row = 0; row < h; row++) {
    const t = row < flat ? 0 : (row - flat) / (h - flat);
    const hw = (w / 2) * Math.sqrt(Math.max(0, 1 - t * t));
    const x0 = Math.round(cx - hw);
    const x1 = Math.round(cx + hw);
    if (x1 > x0) fillRect(bmp, x0, y + row, x1 - x0, 1, level);
  }
}

/** Shield icon, `w` x `h`. Protected is solid with a check, unprotected is an outline. */
export function drawShield(bmp: Bitmap, x: number, y: number, w: number, h: number, filled: boolean): void {
  fillShieldShape(bmp, x, y, w, h, LV.bright);
  if (!filled) {
    fillShieldShape(bmp, x + 3, y + 3, w - 6, h - 7, LV.off);
    return;
  }
  const mx = Math.round(x + w / 2);
  const my = y + Math.round(h * 0.48);
  line(bmp, mx - Math.round(w * 0.24), my - 1, mx - 3, my + Math.round(h * 0.16), LV.off, 3);
  line(bmp, mx - 3, my + Math.round(h * 0.16), mx + Math.round(w * 0.22), my - Math.round(h * 0.2), LV.off, 3);
}

/** Bright square with a dark check mark (receipt) or a dark "!" (error). */
export function drawBadge(bmp: Bitmap, x: number, y: number, size: number, kind: "check" | "alert"): void {
  if (kind === "check") {
    fillRect(bmp, x, y, size, size, LV.bright);
    const a = Math.round(size * 0.24);
    const b = Math.round(size * 0.42);
    line(bmp, x + a, y + Math.round(size * 0.5), x + b, y + Math.round(size * 0.68), LV.off, 4);
    line(bmp, x + b, y + Math.round(size * 0.68), x + size - a - 2, y + Math.round(size * 0.28), LV.off, 4);
    return;
  }
  strokeRect(bmp, x, y, size, size, LV.bright, 3);
  const scale = Math.max(2, Math.floor((size - 14) / 7));
  drawText(bmp, "!", x + Math.round(size / 2), y + Math.round((size - 7 * scale) / 2), scale, LV.bright, "center");
}

/** Text in a box. `solid` inverts it (bright box, dark text). Returns box width. */
export function drawTag(bmp: Bitmap, text: string, x: number, y: number, scale: number, solid: boolean, minWidth = 0): number {
  const pad = 2 * scale;
  const textW = (text.length * 6 - 1) * scale;
  const w = Math.max(minWidth, textW + pad * 2);
  const h = 7 * scale + pad * 2;
  if (solid) fillRect(bmp, x, y, w, h, LV.bright);
  else strokeRect(bmp, x, y, w, h, LV.bright, 2);
  drawText(bmp, text, x + Math.round((w - textW) / 2), y + pad, scale, solid ? LV.off : LV.bright);
  return w;
}

export interface LadderGeometry {
  stopX: number;
  refX: number;
  takeX: number;
}

/**
 * Price ladder for an OCO: stop, reference and take-profit placed on one axis
 * in proportion to their distance from the reference price.
 */
export function drawPriceLadder(
  bmp: Bitmap,
  x: number,
  y: number,
  w: number,
  stopPct: number,
  takePct: number,
): LadderGeometry {
  const span = Math.max(0.0001, stopPct + takePct);
  const stopX = x;
  const takeX = x + w - 1;
  const refX = x + Math.round((stopPct / span) * (w - 1));
  fillRect(bmp, stopX, y + 9, w, 2, LV.mid);
  hatchRect(bmp, stopX, y + 4, refX - stopX, 12, LV.mid, 4);
  for (const mx of [stopX, takeX]) fillRect(bmp, mx - 2, y, 5, 20, LV.bright);
  // Reference marker: a diamond on the axis.
  for (let i = 0; i <= 6; i++) fillRect(bmp, refX - i, y + 4 + i, 2 * i + 1, 1, LV.bright);
  for (let i = 5; i >= 0; i--) fillRect(bmp, refX - i, y + 16 - i, 2 * i + 1, 1, LV.bright);
  return { stopX, refX, takeX };
}
