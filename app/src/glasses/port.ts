// The narrow surface the app needs from the glasses host. Two implementations:
// evenPort (Even Hub SDK, real glasses and the simulator) and browserPort
// (a canvas preview so the same page runs in a plain desktop browser).

import type { Bitmap } from "../render/gfx";
import type { Input } from "../store";

export interface TextSpec {
  id: number;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  content: string;
  /** firmware text brightness 0..4 */
  color: number;
  capture?: boolean;
}

export interface ImageSpec {
  id: number;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PageSpec {
  texts: TextSpec[];
  images: ImageSpec[];
  menu: { itemID: number; itemName: string }[];
}

export interface GlassesPort {
  readonly kind: "even" | "browser";
  createPage(page: PageSpec): Promise<boolean>;
  setText(spec: TextSpec, content: string): Promise<boolean>;
  setImage(spec: ImageSpec, bitmap: Bitmap): Promise<boolean>;
  /** Root-page exit: must raise the system exit dialog (exit mode 1). */
  exit(): Promise<void>;
  onInput(handler: (input: Input) => void): void;
  storageGet(key: string): Promise<string | null>;
  storageSet(key: string, value: string | null): Promise<void>;
}
