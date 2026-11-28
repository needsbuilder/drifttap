// Even Hub SDK implementation of GlassesPort.

import {
  CreateStartUpPageContainer,
  ImageContainerProperty,
  ImageRawDataUpdate,
  ImageRawDataUpdateResult,
  MenuContainerProperty,
  MenuItemProperty,
  RebuildPageContainer,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  waitForEvenAppBridge,
  type EvenAppBridge,
} from "@evenrealities/even_hub_sdk";
import { encodeGrayPng } from "../render/png";
import { inputFromEvent } from "./events";
import type { GlassesPort, ImageSpec, PageSpec, TextSpec } from "./port";

function toContainers(page: PageSpec) {
  // zOrderIndex is all-or-nothing per page: capture layer at the back, images
  // above it, firmware text on top.
  let z = 1;
  const capture = page.texts.filter((t) => t.capture);
  const overlay = page.texts.filter((t) => !t.capture);
  const text = (t: TextSpec) =>
    new TextContainerProperty({
      xPosition: t.x,
      yPosition: t.y,
      width: t.w,
      height: t.h,
      borderWidth: 0,
      borderColor: 0,
      paddingLength: 0,
      containerID: t.id,
      containerName: t.name,
      content: t.content,
      textColor: t.color,
      isEventCapture: t.capture ? 1 : 0,
      zOrderIndex: z++,
    });
  const textObject = capture.map(text);
  const imageObject = page.images.map(
    (i) =>
      new ImageContainerProperty({
        xPosition: i.x,
        yPosition: i.y,
        width: i.w,
        height: i.h,
        containerID: i.id,
        containerName: i.name,
        zOrderIndex: z++,
      }),
  );
  textObject.push(...overlay.map(text));
  return {
    containerTotalNum: textObject.length + imageObject.length,
    textObject,
    imageObject,
    menuObject:
      page.menu.length > 0
        ? new MenuContainerProperty({ menuItems: page.menu.map((m) => new MenuItemProperty(m)) })
        : undefined,
  };
}

export async function createEvenPort(): Promise<GlassesPort> {
  const bridge: EvenAppBridge = await waitForEvenAppBridge();
  let created = false;

  return {
    kind: "even",

    async createPage(page) {
      const containers = toContainers(page);
      if (!created) {
        const result = await bridge.createStartUpPageContainer(new CreateStartUpPageContainer(containers));
        created = result === StartUpPageCreateResult.success;
        if (created) return true;
        // A reloaded WebView may already own a start-up page: fall through to rebuild.
        console.warn("[drifttap] createStartUpPageContainer returned", result, "- trying rebuild");
      }
      created = await bridge.rebuildPageContainer(new RebuildPageContainer(containers));
      return created;
    },

    async setText(spec: TextSpec, content: string) {
      return bridge.textContainerUpgrade(
        new TextContainerUpgrade({ containerID: spec.id, containerName: spec.name, content }),
      );
    },

    async setImage(spec: ImageSpec, bitmap) {
      const result = await bridge.updateImageRawData(
        new ImageRawDataUpdate({
          containerID: spec.id,
          containerName: spec.name,
          imageData: Array.from(encodeGrayPng(bitmap)),
        }),
      );
      if (result !== ImageRawDataUpdateResult.success) console.warn("[drifttap] image update failed:", spec.name, result);
      return result === ImageRawDataUpdateResult.success;
    },

    async exit() {
      console.info("[drifttap] shutDownPageContainer(1)");
      await bridge.shutDownPageContainer(1);
    },

    onInput(handler) {
      bridge.onEvenHubEvent((event) => {
        const input = inputFromEvent(event);
        if (import.meta.env.DEV) console.debug("[drifttap] hub event", JSON.stringify(event), "->", input?.type ?? "ignored");
        if (input) handler(input);
      });
    },

    async storageGet(key) {
      try {
        const v = await bridge.getLocalStorage(key);
        if (v) return v;
      } catch {
        /* fall back below */
      }
      return safeLocal(() => localStorage.getItem(key));
    },

    async storageSet(key, value) {
      safeLocal(() => (value === null ? localStorage.removeItem(key) : localStorage.setItem(key, value)));
      try {
        await bridge.setLocalStorage(key, value ?? "");
      } catch {
        /* localStorage copy is enough */
      }
    },
  };
}

function safeLocal<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}
