// View model shared by the controller and the pure renderers.

import type { ApiErrorCode, GuardTicket, RebalanceTicket, Receipt, StateResponse } from "../../shared/api";

export type RootScreen = "drift" | "guard" | "orders";
export const ROOT_ORDER: RootScreen[] = ["drift", "guard", "orders"];

/** What a tap on an error screen does. */
export type ErrorAction = "rebalance" | "guard" | "refresh" | "back";

export type ErrorCode = ApiErrorCode | "NETWORK";

export type View =
  | { kind: "loading" }
  | { kind: "unlinked"; botUsername: string }
  | { kind: "root"; screen: RootScreen; state: StateResponse; stale: boolean; note?: string }
  | { kind: "rebalanceTicket"; ticket: RebalanceTicket; sending: boolean }
  | { kind: "guardTicket"; ticket: GuardTicket; sending: boolean }
  | { kind: "confirm"; action: "cancelAll" | "unlink"; count: number; expiresAt: number; sending: boolean }
  | { kind: "receipt"; receipt: Receipt }
  | { kind: "error"; code: ErrorCode; message: string; action: ErrorAction };

/** Root-level views exit the app on double tap; everything else goes back. */
export function isRootView(view: View): boolean {
  if (view.kind === "error") return view.action === "refresh"; // nothing behind it to go back to
  return view.kind === "root" || view.kind === "unlinked" || view.kind === "loading";
}
