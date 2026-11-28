// Raw Even Hub event -> app input. Kept free of SDK imports so it can be unit
// tested in node; the numbers mirror OsEventTypeList in the SDK.

import type { Input } from "../store";

export const EVENT = { click: 0, scrollTop: 1, scrollBottom: 2, doubleClick: 3 } as const;

interface ItemEvent {
  eventType?: number;
}

export interface HubEventLike {
  textEvent?: ItemEvent;
  listEvent?: ItemEvent;
  sysEvent?: ItemEvent & { imuData?: unknown };
  audioEvent?: unknown;
  menuItemClickEvent?: { itemID?: number };
}

/**
 * Observed on evenhub-simulator 0.9.5 with a text capture container:
 *   tap         -> sysEvent { eventSource } with no eventType (CLICK_EVENT is 0 and is dropped)
 *   double tap  -> sysEvent { eventType: 3 }
 *   scroll      -> textEvent { eventType: 1 | 2 }
 *   menu item   -> menuItemClickEvent { itemID }, wrapped by sysEvent 4 / 5 (foreground enter / exit)
 */
export function inputFromEvent(event: HubEventLike): Input | null {
  const menuId = event.menuItemClickEvent?.itemID;
  if (menuId !== undefined) return { type: "menu", id: menuId };
  if (event.audioEvent) return null;
  if (event.sysEvent?.imuData) return null;
  const source = event.textEvent ?? event.listEvent ?? event.sysEvent;
  if (!source) return null;
  switch (source.eventType) {
    case undefined:
    case EVENT.click:
      return { type: "tap" };
    case EVENT.doubleClick:
      return { type: "doubleTap" };
    case EVENT.scrollTop:
      return { type: "up" };
    case EVENT.scrollBottom:
      return { type: "down" };
    default:
      return null;
  }
}
