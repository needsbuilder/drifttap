// Minimal 4-bit greyscale raster. Pure and dependency-free so every layout can
// be unit-tested in node. Pixel values are brightness levels 0..15 (0 = off).

import { ADVANCE, FONT, GLYPH_H, GLYPH_W } from "./font5x7";

export const MAX_LEVEL = 15;

export class Bitmap {
  readonly data: Uint8Array;
  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.data = new Uint8Array(width * height);
  }

  get(x: number, y: number): number {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return 0;
    return this.data[y * this.width + x];
  }

  set(x: number, y: number, level: number): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    this.data[y * this.width + x] = clampLevel(level);
  }

  /** Copy of a sub-rectangle, used to cut the canvas into image-container tiles. */
  crop(x: number, y: number, w: number, h: number): Bitmap {
    const out = new Bitmap(w, h);
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < w; col++) out.data[row * w + col] = this.get(x + col, y + row);
    }
    return out;
  }
}

export function clampLevel(level: number): number {
  return Math.max(0, Math.min(MAX_LEVEL, Math.round(level)));
}

export function fillRect(bmp: Bitmap, x: number, y: number, w: number, h: number, level: number): void {
  const x0 = Math.max(0, Math.round(x));
  const y0 = Math.max(0, Math.round(y));
  const x1 = Math.min(bmp.width, Math.round(x + w));
  const y1 = Math.min(bmp.height, Math.round(y + h));
  const v = clampLevel(level);
  for (let yy = y0; yy < y1; yy++) bmp.data.fill(v, yy * bmp.width + x0, yy * bmp.width + Math.max(x0, x1));
}

export function strokeRect(bmp: Bitmap, x: number, y: number, w: number, h: number, level: number, t = 1): void {
  fillRect(bmp, x, y, w, t, level);
  fillRect(bmp, x, y + h - t, w, t, level);
  fillRect(bmp, x, y, t, h, level);
  fillRect(bmp, x + w - t, y, t, h, level);
}

/** Diagonal hatch (one lit diagonal every `gap` pixels) inside a rectangle. */
export function hatchRect(bmp: Bitmap, x: number, y: number, w: number, h: number, level: number, gap = 4): void {
  for (let yy = y; yy < y + h; yy++) {
    for (let xx = x; xx < x + w; xx++) if ((xx + yy) % gap === 0) bmp.set(xx, yy, level);
  }
}

export function dashedHLine(bmp: Bitmap, x: number, y: number, w: number, level: number, on = 4, off = 4): void {
  for (let i = 0; i < w; i++) if (i % (on + off) < on) bmp.set(x + i, y, level);
}

/** Bresenham line with a square brush of `t` pixels. */
export function line(bmp: Bitmap, x0: number, y0: number, x1: number, y1: number, level: number, t = 1): void {
  x0 = Math.round(x0);
  y0 = Math.round(y0);
  x1 = Math.round(x1);
  y1 = Math.round(y1);
  const dx = Math.abs(x1 - x0);
  const dy = -Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1;
  const sy = y0 < y1 ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    fillRect(bmp, x0, y0, t, t, level);
    if (x0 === x1 && y0 === y1) break;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      x0 += sx;
    }
    if (e2 <= dx) {
      err += dx;
      y0 += sy;
    }
  }
}

export function textWidth(text: string, scale: number): number {
  return text.length === 0 ? 0 : (text.length * ADVANCE - 1) * scale;
}

export function textHeight(scale: number): number {
  return GLYPH_H * scale;
}

export type Align = "left" | "right" | "center";

/**
 * Draw upper-cased text with the 5x7 font at an integer scale.
 * `x` is the left edge, right edge or center depending on `align`.
 * Returns the x coordinate just past the drawn text.
 */
export function drawText(
  bmp: Bitmap,
  text: string,
  x: number,
  y: number,
  scale: number,
  level: number,
  align: Align = "left",
): number {
  const s = text.toUpperCase();
  const w = textWidth(s, scale);
  let cx = align === "left" ? x : align === "right" ? x - w : Math.round(x - w / 2);
  for (const ch of s) {
    const glyph = FONT[ch] ?? FONT["?"];
    for (let row = 0; row < GLYPH_H; row++) {
      const bits = glyph[row];
      if (bits === 0) continue;
      for (let col = 0; col < GLYPH_W; col++) {
        if (bits & (1 << (GLYPH_W - 1 - col))) fillRect(bmp, cx + col * scale, y + row * scale, scale, scale, level);
      }
    }
    cx += ADVANCE * scale;
  }
  return cx - scale;
}

/** Longest prefix of `text` that fits `maxWidth` at `scale`, with ".." when cut. */
export function fitText(text: string, maxWidth: number, scale: number): string {
  if (textWidth(text, scale) <= maxWidth) return text;
  let cut = text;
  while (cut.length > 0 && textWidth(cut + "..", scale) > maxWidth) cut = cut.slice(0, -1);
  return cut.trimEnd() + "..";
}

/** Greedy word wrap to at most `maxLines` lines that each fit `maxWidth`. */
export function wrapText(text: string, maxWidth: number, scale: number, maxLines: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  for (const word of words) {
    const next = cur ? cur + " " + word : word;
    if (textWidth(next, scale) <= maxWidth || !cur) cur = next;
    else {
      lines.push(cur);
      cur = word;
    }
  }
  if (cur) lines.push(cur);
  const out = lines.slice(0, maxLines).map((l) => fitText(l, maxWidth, scale));
  if (lines.length > maxLines) out[maxLines - 1] = fitText(out[maxLines - 1] + " ..", maxWidth, scale);
  return out;
}
