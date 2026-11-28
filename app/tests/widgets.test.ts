import { describe, expect, it } from "vitest";
import { Bitmap } from "../src/render/gfx";
import { LV, drawCoverageBar, drawPriceLadder, drawShield, drawSparkline, drawWeightBar } from "../src/render/widgets";

describe("weight bar", () => {
  it("places current and target edges in proportion to the bar width", () => {
    const b = new Bitmap(220, 40);
    const g = drawWeightBar(b, 10, 10, 202, 20, 75, 50);
    expect(g.targetX).toBe(10 + 1 + 100);
    expect(g.currentX).toBe(10 + 1 + 150);
  });

  it("shows the overshoot beyond the target at full brightness", () => {
    const b = new Bitmap(220, 40);
    const g = drawWeightBar(b, 10, 10, 202, 20, 80, 50);
    const midY = 20;
    expect(b.get(40, midY)).toBe(LV.fill); // shared part
    expect(b.get(g.targetX + 20, midY)).toBe(LV.bright); // overshoot
    expect(b.get(g.currentX + 10, midY)).toBe(0); // empty track
  });

  it("hatches a shortfall instead of filling it", () => {
    const b = new Bitmap(220, 40);
    const g = drawWeightBar(b, 10, 10, 202, 20, 10, 60);
    const row = [...Array(g.targetX - g.currentX - 6).keys()].map((i) => b.get(g.currentX + i, 20));
    const litCount = row.filter((v) => v > 0).length;
    expect(litCount).toBeGreaterThan(0);
    expect(litCount).toBeLessThan(row.length / 2);
  });

  it("keeps the target marker visible on top of a bright fill and outside the bar", () => {
    const b = new Bitmap(220, 40);
    const g = drawWeightBar(b, 10, 10, 202, 20, 90, 50);
    expect(b.get(g.targetX, 20)).toBe(LV.bright);
    expect(b.get(g.targetX - 2, 20)).toBe(0); // dark gutter
    expect(b.get(g.targetX, 7)).toBe(LV.bright); // sticks out above
    expect(b.get(g.targetX, 32)).toBe(LV.bright); // and below
  });

  it("clamps weights outside 0..100", () => {
    const b = new Bitmap(220, 40);
    const g = drawWeightBar(b, 10, 10, 202, 20, 140, -5);
    expect(g.currentX).toBe(211);
    expect(g.targetX).toBe(11);
  });
});

describe("sparkline", () => {
  it("puts higher values higher and the threshold on its own row", () => {
    const b = new Bitmap(120, 50);
    const { lastY, thresholdY } = drawSparkline(b, 0, 0, 120, 50, [1, 2, 4, 8, 16], 5);
    expect(lastY).toBeLessThan(thresholdY);
    const flat = new Bitmap(120, 50);
    const low = drawSparkline(flat, 0, 0, 120, 50, [1, 1, 1], 5);
    expect(low.lastY).toBeGreaterThan(low.thresholdY);
  });

  it("stays inside its box and survives empty or single-sample history", () => {
    for (const values of [[], [7], [0, 0, 0], [50, 0, 50, 0]]) {
      const b = new Bitmap(140, 70);
      drawSparkline(b, 10, 10, 120, 50, values, 5);
      for (let y = 0; y < 70; y++) {
        for (let x = 0; x < 140; x++) {
          if (b.get(x, y) > 0) {
            expect(x).toBeGreaterThanOrEqual(8);
            expect(x).toBeLessThan(132);
            expect(y).toBeGreaterThanOrEqual(6);
            expect(y).toBeLessThan(62);
          }
        }
      }
    }
  });
});

describe("guard widgets", () => {
  it("fills the coverage bar by the protected share", () => {
    const b = new Bitmap(120, 12);
    expect(drawCoverageBar(b, 0, 0, 104, 10, 0, 1)).toBe(0);
    expect(drawCoverageBar(b, 0, 0, 104, 10, 0.5, 1)).toBe(50);
    expect(drawCoverageBar(b, 0, 0, 104, 10, 2, 1)).toBe(100);
    expect(drawCoverageBar(b, 0, 0, 104, 10, 0.001, 1)).toBe(2);
  });

  it("draws a solid shield when protected and an outline when not", () => {
    const solid = new Bitmap(30, 40);
    const outline = new Bitmap(30, 40);
    drawShield(solid, 0, 0, 30, 40, true);
    drawShield(outline, 0, 0, 30, 40, false);
    const count = (b: Bitmap) => b.data.reduce((n, v) => n + (v > 0 ? 1 : 0), 0);
    expect(count(solid)).toBeGreaterThan(count(outline) * 2);
    expect(outline.get(15, 12)).toBe(0);
    expect(outline.get(1, 5)).toBe(LV.bright);
  });

  it("places the reference marker by the stop / take ratio", () => {
    const b = new Bitmap(320, 30);
    const g = drawPriceLadder(b, 10, 4, 301, 2, 4);
    expect(g.stopX).toBe(10);
    expect(g.takeX).toBe(310);
    expect(g.refX).toBe(110);
  });
});
