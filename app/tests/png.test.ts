import { PNG } from "pngjs";
import { describe, expect, it } from "vitest";
import { Bitmap } from "../src/render/gfx";
import { encodeGrayPng } from "../src/render/png";

describe("encodeGrayPng", () => {
  it("round-trips every level through a standard decoder", () => {
    const b = new Bitmap(16, 3);
    for (let x = 0; x < 16; x++) for (let y = 0; y < 3; y++) b.set(x, y, x);
    const decoded = PNG.sync.read(Buffer.from(encodeGrayPng(b)));
    expect([decoded.width, decoded.height]).toEqual([16, 3]);
    for (let x = 0; x < 16; x++) expect(decoded.data[(16 + x) * 4]).toBe(x * 17);
  });

  it("handles a full tile and images larger than one stored block", () => {
    const tile = new Bitmap(288, 104);
    tile.data.fill(15);
    const big = new Bitmap(576, 288);
    big.set(575, 287, 7);
    for (const b of [tile, big]) {
      const decoded = PNG.sync.read(Buffer.from(encodeGrayPng(b)));
      expect([decoded.width, decoded.height]).toEqual([b.width, b.height]);
      const last = (b.height * b.width - 1) * 4;
      expect(decoded.data[last]).toBe(b.data[b.data.length - 1] * 17);
    }
  });
});
