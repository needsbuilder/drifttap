// Display driver. One fixed page layout is created once and then only updated
// in place: text lines through textContainerUpgrade, the canvas through the
// image tiles that actually changed. No rebuilds means no flicker when moving
// between screens, and the context menu stays registered.

import type { Bitmap } from "../render/gfx";
import { CANVAS_H, CANVAS_W, type Frame } from "../render/screens";
import type { GlassesPort, ImageSpec, PageSpec, TextSpec } from "./port";

export const SCREEN_W = 576;
export const SCREEN_H = 288;
export const HEAD_H = 40;
export const CANVAS_Y = HEAD_H;
export const FOOT_Y = CANVAS_Y + CANVAS_H;
const HEAD_SPLIT = 330;

const TILE_W = CANVAS_W / 2;
const TILE_H = CANVAS_H / 2;

const CAPTURE: TextSpec = { id: 1, name: "capture", x: 0, y: 0, w: SCREEN_W, h: SCREEN_H, content: " ", color: 0, capture: true };
const HEAD_LEFT: TextSpec = { id: 6, name: "head-left", x: 0, y: 0, w: HEAD_SPLIT, h: HEAD_H, content: " ", color: 4 };
const HEAD_RIGHT: TextSpec = { id: 7, name: "head-right", x: HEAD_SPLIT, y: 0, w: SCREEN_W - HEAD_SPLIT, h: HEAD_H, content: " ", color: 4 };
const FOOT: TextSpec = { id: 8, name: "foot", x: 0, y: FOOT_Y, w: SCREEN_W, h: SCREEN_H - FOOT_Y, content: " ", color: 2 };

/** Four image containers tiling the canvas (each within the 288x144 limit). */
export const TILES: ImageSpec[] = [0, 1, 2, 3].map((i) => ({
  id: 2 + i,
  name: `tile-${i}`,
  x: (i % 2) * TILE_W,
  y: CANVAS_Y + Math.floor(i / 2) * TILE_H,
  w: TILE_W,
  h: TILE_H,
}));

export function pageSpec(menu: PageSpec["menu"]): PageSpec {
  return { texts: [CAPTURE, HEAD_LEFT, HEAD_RIGHT, FOOT], images: TILES, menu };
}

/** Cut the canvas into the tile bitmaps, in TILES order. */
export function cutTiles(canvas: Bitmap): Bitmap[] {
  return TILES.map((t) => canvas.crop(t.x, t.y - CANVAS_Y, t.w, t.h));
}

function sameBytes(a: Uint8Array, b: Uint8Array | undefined): boolean {
  if (!b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export class Display {
  private pending: Frame | null = null;
  private running = false;
  private ready = false;
  private shownText = new Map<number, string>();
  private shownTiles: (Uint8Array | undefined)[] = [];

  constructor(
    private readonly port: GlassesPort,
    private readonly menu: PageSpec["menu"],
  ) {}

  /** Queue a frame. Only the newest queued frame is drawn; sends never overlap. */
  show(frame: Frame): void {
    this.pending = frame;
    if (!this.running) void this.drain();
  }

  private async drain(): Promise<void> {
    this.running = true;
    try {
      while (this.pending) {
        const frame = this.pending;
        this.pending = null;
        await this.draw(frame);
      }
    } catch (err) {
      console.error("[drifttap] display update failed", err);
    } finally {
      this.running = false;
    }
  }

  private async draw(frame: Frame): Promise<void> {
    if (!this.ready) {
      this.ready = await this.port.createPage(pageSpec(this.menu));
      if (!this.ready) {
        console.error("[drifttap] could not create the glasses page");
        return;
      }
    }
    // Text first: it is the cheapest update and carries the status line.
    const texts: [TextSpec, string][] = [
      [HEAD_LEFT, frame.headLeft],
      [HEAD_RIGHT, frame.headRight],
      [FOOT, frame.foot],
    ];
    for (const [spec, value] of texts) {
      const content = value === "" ? " " : value;
      if (this.shownText.get(spec.id) === content) continue;
      if (await this.port.setText(spec, content)) this.shownText.set(spec.id, content);
    }
    // Image sends are strictly serial; unchanged tiles are skipped.
    const tiles = cutTiles(frame.canvas);
    for (let i = 0; i < tiles.length; i++) {
      if (sameBytes(tiles[i].data, this.shownTiles[i])) continue;
      if (await this.port.setImage(TILES[i], tiles[i])) this.shownTiles[i] = tiles[i].data;
      // A newer frame is waiting: stop early only when the canvas differs anyway.
      if (this.pending && this.pending.canvas !== frame.canvas) break;
    }
  }
}
