// Plain-browser fallback: draws the glasses frame on a canvas so the page can
// be developed without the Even app or the simulator. Keys: Enter = tap,
// Escape = double tap, arrow up / down = scroll.

import type { Bitmap } from "../render/gfx";
import type { Input } from "../store";
import type { GlassesPort, ImageSpec, PageSpec, TextSpec } from "./port";

const W = 576;
const H = 288;
// Same brightness curve the simulator shows: steps spread over levels 1..8, full from 9 up.
const LEVEL_TO_GREEN = Array.from({ length: 16 }, (_, l) => Math.round(255 * Math.min(1, l / 9) ** 0.45));

export function createBrowserPort(mount: HTMLElement): GlassesPort {
  mount.hidden = false;
  const canvas = mount.querySelector("canvas") as HTMLCanvasElement;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
  const texts = new Map<number, { spec: TextSpec; content: string }>();
  const images = new Map<number, { spec: ImageSpec; bitmap: Bitmap }>();
  let handler: (input: Input) => void = () => undefined;

  function paint(): void {
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, W, H);
    for (const { spec, bitmap } of images.values()) {
      const img = ctx.createImageData(bitmap.width, bitmap.height);
      for (let i = 0; i < bitmap.data.length; i++) {
        img.data[i * 4 + 1] = LEVEL_TO_GREEN[bitmap.data[i]];
        img.data[i * 4 + 3] = 255;
      }
      ctx.putImageData(img, spec.x, spec.y);
    }
    ctx.font = "20px ui-sans-serif, system-ui, sans-serif";
    ctx.textBaseline = "top";
    for (const { spec, content } of texts.values()) {
      ctx.fillStyle = `rgb(0, ${Math.round(90 + (spec.color / 4) * 165)}, 0)`;
      ctx.fillText(content, spec.x, spec.y + 4, spec.w);
    }
  }

  const send = (type: "tap" | "doubleTap" | "up" | "down") => handler({ type });
  mount.querySelectorAll<HTMLButtonElement>("button[data-input]").forEach((b) => {
    b.addEventListener("click", () => send(b.dataset.input as "tap"));
  });
  window.addEventListener("keydown", (e) => {
    if (e.target instanceof HTMLInputElement) return;
    if (e.key === "Enter") send("tap");
    else if (e.key === "Escape") send("doubleTap");
    else if (e.key === "ArrowUp") send("up");
    else if (e.key === "ArrowDown") send("down");
    else return;
    e.preventDefault();
  });

  return {
    kind: "browser",
    async createPage(page: PageSpec) {
      texts.clear();
      images.clear();
      for (const t of page.texts) texts.set(t.id, { spec: t, content: t.content });
      paint();
      return true;
    },
    async setText(spec, content) {
      texts.set(spec.id, { spec, content });
      paint();
      return true;
    },
    async setImage(spec, bitmap) {
      images.set(spec.id, { spec, bitmap });
      paint();
      return true;
    },
    async exit() {
      console.info("[drifttap] exit requested (browser preview has no system dialog)");
    },
    onInput(h) {
      handler = h;
    },
    async storageGet(key) {
      try {
        return localStorage.getItem(key);
      } catch {
        return null;
      }
    },
    async storageSet(key, value) {
      try {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      } catch {
        /* private mode: session lives in memory only */
      }
    },
  };
}
