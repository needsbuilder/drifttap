import { describe, expect, it } from "vitest";
import { FONT } from "../src/render/font5x7";
import { Bitmap, drawText, fillRect, fitText, hatchRect, line, strokeRect, textWidth, wrapText } from "../src/render/gfx";

const lit = (b: Bitmap) => b.data.reduce((n, v) => n + (v > 0 ? 1 : 0), 0);

describe("Bitmap primitives", () => {
  it("clips fills to the bitmap and clamps levels to 0..15", () => {
    const b = new Bitmap(10, 10);
    fillRect(b, -5, -5, 8, 8, 99);
    expect(lit(b)).toBe(9);
    expect(b.get(0, 0)).toBe(15);
    expect(b.get(3, 3)).toBe(0);
    fillRect(b, 8, 8, 50, 50, 3);
    expect(b.get(9, 9)).toBe(3);
    expect(b.get(10, 10)).toBe(0);
  });

  it("strokes a rectangle outline only", () => {
    const b = new Bitmap(10, 10);
    strokeRect(b, 0, 0, 10, 10, 5);
    expect(lit(b)).toBe(36);
    expect(b.get(5, 5)).toBe(0);
  });

  it("hatches one diagonal in every `gap` pixels", () => {
    const b = new Bitmap(8, 8);
    hatchRect(b, 0, 0, 8, 8, 6, 4);
    expect(lit(b)).toBe(16);
  });

  it("draws a line that includes both end points", () => {
    const b = new Bitmap(10, 10);
    line(b, 1, 1, 8, 6, 15);
    expect(b.get(1, 1)).toBe(15);
    expect(b.get(8, 6)).toBe(15);
  });

  it("crops a sub rectangle", () => {
    const b = new Bitmap(6, 4);
    b.set(4, 2, 9);
    const c = b.crop(3, 1, 3, 3);
    expect([c.width, c.height]).toEqual([3, 3]);
    expect(c.get(1, 1)).toBe(9);
  });
});

describe("text", () => {
  it("measures width as glyphs plus gaps, scaled", () => {
    expect(textWidth("", 3)).toBe(0);
    expect(textWidth("A", 1)).toBe(5);
    expect(textWidth("AB", 2)).toBe(22);
  });

  it("scales glyphs by whole pixels", () => {
    const one = new Bitmap(40, 40);
    const three = new Bitmap(40, 40);
    drawText(one, "8", 0, 0, 1, 15);
    drawText(three, "8", 0, 0, 3, 15);
    expect(lit(three)).toBe(lit(one) * 9);
  });

  it("aligns right and center against the given x", () => {
    const b = new Bitmap(100, 10);
    drawText(b, "11", 100, 0, 1, 15, "right");
    const xs = [...b.data.keys()].filter((i) => b.data[i] > 0).map((i) => i % 100);
    expect(Math.max(...xs)).toBeLessThanOrEqual(99);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(100 - textWidth("11", 1));
    const c = new Bitmap(100, 10);
    const end = drawText(c, "HI", 50, 0, 1, 15, "center");
    expect(end).toBe(Math.round(50 - 11 / 2) + 11);
  });

  it("upper-cases input and has a glyph for every character the UI uses", () => {
    const used = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,%$><-+~/:@?!'()=#*_|";
    for (const ch of used) expect(FONT[ch], `glyph ${ch}`).toBeDefined();
    const lower = new Bitmap(30, 8);
    const upper = new Bitmap(30, 8);
    drawText(lower, "btc", 0, 0, 1, 15);
    drawText(upper, "BTC", 0, 0, 1, 15);
    expect([...lower.data]).toEqual([...upper.data]);
  });

  it("fits and wraps text to a pixel width", () => {
    expect(fitText("USDT", 100, 2)).toBe("USDT");
    const cut = fitText("BINANCE ACCOUNT HAS INSUFFICIENT BALANCE", 120, 2);
    expect(cut.endsWith("..")).toBe(true);
    expect(textWidth(cut, 2)).toBeLessThanOrEqual(120);
    const lines = wrapText("Price moved more than 0.5% since the preview was created a while ago", 240, 2, 2);
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(textWidth(l, 2)).toBeLessThanOrEqual(240);
  });
});
