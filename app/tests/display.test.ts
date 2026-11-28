import { describe, expect, it } from "vitest";
import { CANVAS_Y, Display, SCREEN_H, SCREEN_W, TILES, cutTiles, pageSpec } from "../src/glasses/display";
import type { GlassesPort, ImageSpec, PageSpec, TextSpec } from "../src/glasses/port";
import { Bitmap } from "../src/render/gfx";
import { CANVAS_H, CANVAS_W, type Frame } from "../src/render/screens";

function fakePort() {
  const log: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const slow = async (label: string) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 1));
    inFlight--;
    log.push(label);
    return true;
  };
  const port: GlassesPort = {
    kind: "browser",
    createPage: (_page: PageSpec) => slow("create"),
    setText: (spec: TextSpec, content: string) => slow(`text:${spec.name}=${content}`),
    setImage: (spec: ImageSpec) => slow(`image:${spec.name}`),
    exit: async () => undefined,
    onInput: () => undefined,
    storageGet: async () => null,
    storageSet: async () => undefined,
  };
  return { port, log, maxInFlight: () => maxInFlight };
}

const frame = (over: Partial<Frame> = {}): Frame => ({ headLeft: "A", headRight: "B", foot: "C", canvas: new Bitmap(CANVAS_W, CANVAS_H), ...over });
const settle = () => new Promise((r) => setTimeout(r, 60));

describe("page layout", () => {
  it("respects the container limits of the glasses", () => {
    const page = pageSpec([{ itemID: 1, itemName: "Refresh" }]);
    expect(page.images.length).toBeLessThanOrEqual(4);
    expect(page.texts.length).toBeLessThanOrEqual(8);
    expect(page.texts.filter((t) => t.capture)).toHaveLength(1);
    for (const t of page.images) {
      expect(t.w).toBeLessThanOrEqual(288);
      expect(t.h).toBeLessThanOrEqual(144);
      expect(t.w).toBeGreaterThanOrEqual(20);
      expect(t.h).toBeGreaterThanOrEqual(20);
    }
    for (const c of [...page.texts, ...page.images]) {
      expect(c.name.length).toBeLessThanOrEqual(16);
      expect(c.x + c.w).toBeLessThanOrEqual(SCREEN_W);
      expect(c.y + c.h).toBeLessThanOrEqual(SCREEN_H);
    }
    const ids = [...page.texts, ...page.images].map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("tiles the canvas exactly once", () => {
    const canvas = new Bitmap(CANVAS_W, CANVAS_H);
    canvas.data.fill(1);
    const tiles = cutTiles(canvas);
    expect(tiles.reduce((n, t) => n + t.data.length, 0)).toBe(CANVAS_W * CANVAS_H);
    canvas.set(300, 150, 9);
    const hit = cutTiles(canvas).map((t, i) => t.get(300 - TILES[i].x, 150 - (TILES[i].y - CANVAS_Y)) === 9);
    expect(hit).toEqual([false, false, false, true]);
  });
});

describe("Display", () => {
  it("creates the page once, then sends text and all tiles serially", async () => {
    const { port, log, maxInFlight } = fakePort();
    const d = new Display(port, []);
    d.show(frame());
    await settle();
    expect(log[0]).toBe("create");
    expect(log.filter((l) => l === "create")).toHaveLength(1);
    expect(log.filter((l) => l.startsWith("text:"))).toHaveLength(3);
    expect(log.filter((l) => l.startsWith("image:"))).toHaveLength(4);
    expect(maxInFlight()).toBe(1);
  });

  it("sends nothing for an identical frame and only the changed text for a countdown tick", async () => {
    const { port, log } = fakePort();
    const d = new Display(port, []);
    d.show(frame());
    await settle();
    log.length = 0;
    d.show(frame());
    await settle();
    expect(log).toEqual([]);
    d.show(frame({ headRight: "EXPIRES 29s" }));
    await settle();
    expect(log).toEqual(["text:head-right=EXPIRES 29s"]);
  });

  it("resends only the tiles whose pixels changed", async () => {
    const { port, log } = fakePort();
    const d = new Display(port, []);
    d.show(frame());
    await settle();
    log.length = 0;
    const canvas = new Bitmap(CANVAS_W, CANVAS_H);
    canvas.set(10, 10, 15);
    d.show(frame({ canvas }));
    await settle();
    expect(log).toEqual(["image:tile-0"]);
  });

  it("drops superseded frames instead of queueing them", async () => {
    const { port, log } = fakePort();
    const d = new Display(port, []);
    for (let i = 0; i < 20; i++) d.show(frame({ headLeft: `N${i}` }));
    await settle();
    const heads = log.filter((l) => l.startsWith("text:head-left="));
    expect(heads.length).toBeLessThanOrEqual(2);
    expect(heads[heads.length - 1]).toBe("text:head-left=N19");
  });
});
