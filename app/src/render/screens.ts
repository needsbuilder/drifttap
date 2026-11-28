// Pure screen layouts: View -> Frame. No SDK, no DOM, no clock (time is passed in).
//
// A Frame is three short text strings (rendered by the firmware font in text
// containers, cheap to update in place) plus one 576x208 4-bit canvas that the
// display driver cuts into four image containers.

import type { GuardPosition, GuardTicket, OpenOrderRow, RebalanceTicket, Receipt, StateResponse } from "../../../shared/api";
import { baseOf, fmtNum, fmtPct, fmtPrice, fmtQty, fmtUsd, secondsLeft } from "../format";
import type { ErrorAction, ErrorCode, RootScreen, View } from "../model";
import { Bitmap, drawText, fillRect, fitText, textWidth, wrapText } from "./gfx";
import {
  LV,
  drawBadge,
  drawCoverageBar,
  drawPriceLadder,
  drawShield,
  drawSparkline,
  drawTag,
  drawWeightBar,
} from "./widgets";

export const CANVAS_W = 576;
export const CANVAS_H = 208;
/** Right-aligned text ends here, a few pixels inside the display edge. */
export const RIGHT = CANVAS_W - 8;

export interface Frame {
  headLeft: string;
  headRight: string;
  foot: string;
  canvas: Bitmap;
}

const blank = (): Bitmap => new Bitmap(CANVAS_W, CANVAS_H);

const PAGE: Record<RootScreen, string> = { drift: "1/3", guard: "2/3", orders: "3/3" };

export function renderView(view: View, now: number): Frame {
  switch (view.kind) {
    case "loading":
      return renderLoading();
    case "unlinked":
      return renderUnlinked(view.botUsername);
    case "root":
      return withNote(renderRoot(view.screen, view.state, view.stale), view.note);
    case "rebalanceTicket":
      return withSending(renderRebalanceTicket(view.ticket, now), view.sending);
    case "guardTicket":
      return withSending(renderGuardTicket(view.ticket, now), view.sending);
    case "confirm":
      return withSending(renderConfirm(view.action, view.count, view.expiresAt, now), view.sending);
    case "receipt":
      return renderReceipt(view.receipt);
    case "error":
      return renderError(view.code, view.message, view.action);
  }
}

function renderRoot(screen: RootScreen, state: StateResponse, stale: boolean): Frame {
  if (screen === "drift") return renderDrift(state, stale);
  if (screen === "guard") return renderGuard(state, stale);
  return renderOrders(state, stale);
}

/** A request is in flight: keep the canvas, only swap the cheap text lines. */
function withNote(frame: Frame, note: string | undefined): Frame {
  return note ? { ...frame, headRight: note } : frame;
}

function withSending(frame: Frame, sending: boolean): Frame {
  return sending ? { ...frame, headRight: "SENDING...", foot: "Sending to Binance Spot Testnet" } : frame;
}

/* ---------- A. loading / unlinked ---------- */

export function renderLoading(): Frame {
  const c = blank();
  drawText(c, "DRIFTTAP", CANVAS_W / 2, 58, 6, LV.bright, "center");
  drawText(c, "CONNECTING", CANVAS_W / 2, 124, 2, LV.mid, "center");
  return { headLeft: "DriftTap", headRight: "", foot: "Binance Spot Testnet", canvas: c };
}

export function renderUnlinked(botUsername: string): Frame {
  const c = blank();
  drawText(c, "OPEN DRIFTTAP ON YOUR PHONE", 0, 6, 3, LV.bright);
  fillRect(c, 0, 38, CANVAS_W, 1, LV.dim);
  const steps = [`SEND /START TO @${botUsername}`, "ENTER THE 6-DIGIT CODE", "ADD BINANCE TESTNET API KEY"];
  steps.forEach((step, i) => {
    const y = 56 + i * 40;
    drawTag(c, String(i + 1), 0, y - 5, 2, false, 28);
    drawText(c, fitText(step, CANVAS_W - 44, 2), 44, y, 2, LV.bright);
  });
  drawText(c, "TESTNET ONLY. KEYS STAY ON THE SERVER.", 0, 186, 2, LV.mid);
  return { headLeft: "DriftTap", headRight: "NOT LINKED", foot: "Waiting for phone setup", canvas: c };
}

/* ---------- B. drift (root) ---------- */

export function renderDrift(state: StateResponse, stale = false): Frame {
  const c = blank();
  const p = state.portfolio;
  const rows = p.assets.slice(0, 4);
  const dense = rows.length > 3;
  const rowH = dense ? 35 : 46;
  const scale = dense ? 2 : 3;
  const barH = dense ? 18 : 24;
  const labelW = Math.min(96, Math.max(...rows.map((r) => textWidth(r.asset, scale)), 0));
  const barX = labelW + 12;
  const barW = 356 - barX;

  rows.forEach((row, i) => {
    const y = 4 + i * rowH;
    const barY = y + Math.round((rowH - 10 - barH) / 2) + 2;
    const textY = barY + Math.round((barH - 7 * scale) / 2);
    drawText(c, fitText(row.asset, labelW, scale), 0, textY, scale, LV.bright);
    drawWeightBar(c, barX, barY, barW, barH, row.weightPct, row.targetPct);
    drawText(c, fmtPct(row.weightPct), 472, textY, scale, LV.bright, "right");
    drawText(c, "> " + fmtPct(row.targetPct, 0), 484, barY + Math.round((barH - 14) / 2), 2, LV.mid);
  });

  fillRect(c, 0, 144, CANVAS_W, 1, LV.dim);
  drawText(c, "MAX DRIFT", 0, 152, 2, LV.mid);
  drawText(c, `BAND ${fmtNum(state.settings.driftThresholdPct, 1)}`, 132, 152, 2, LV.mid);
  const end = drawText(c, fmtNum(p.maxDriftPct, 1), 0, 172, 4, LV.bright);
  drawText(c, "PP", end + 8, 186, 2, LV.mid);
  drawSparkline(c, 300, 152, 276, 48, p.driftHistory, state.settings.driftThresholdPct);

  return {
    headLeft: `DRIFT  ${fmtUsd(p.totalUsd)}`,
    headRight: stale ? "OFFLINE" : p.inBand ? "IN BAND" : "REBALANCE READY",
    foot: p.inBand ? `${PAGE.drift}  In band  |  Scroll: Guard` : `${PAGE.drift}  Tap: preview rebalance  |  Scroll: Guard`,
    canvas: c,
  };
}

/* ---------- C. rebalance ticket ---------- */

export function renderRebalanceTicket(ticket: RebalanceTicket, now: number): Frame {
  const c = blank();
  const shown = ticket.orders.slice(0, 3);
  shown.forEach((o, i) => {
    const y = 2 + i * 35;
    drawTag(c, o.side, 0, y, 3, o.side === "SELL", 90);
    drawText(c, `${fmtQty(o.qty)} ${baseOf(o.symbol)}`, 104, y + 6, 3, LV.bright);
    drawText(c, "~" + fmtUsd(o.estUsd), RIGHT, y + 6, 3, LV.bright, "right");
  });
  if (ticket.orders.length > shown.length) {
    drawText(c, `+${ticket.orders.length - shown.length} MORE`, RIGHT, 110, 2, LV.mid, "right");
  }

  fillRect(c, 0, 112, CANVAS_W, 1, LV.dim);
  drawText(c, "MAX DRIFT", 0, 122, 2, LV.mid);
  let x = drawText(c, fmtNum(ticket.maxDriftBefore, 1), 0, 142, 4, LV.mid);
  x = drawText(c, ">", x + 12, 142, 4, LV.mid);
  x = drawText(c, fmtNum(ticket.maxDriftAfter, 1), x + 12, 142, 4, LV.bright);
  drawText(c, "PP", x + 8, 156, 2, LV.mid);

  const col = 336;
  drawText(c, `CAP ${fmtUsd(ticket.capUsd)} / ORDER`, col, 122, 2, ticket.capped ? LV.bright : LV.mid);
  const steps = ticket.stepsRemaining;
  drawText(c, steps > 0 ? `${steps} MORE TAP${steps === 1 ? "" : "S"} AFTER` : "LAST STEP", col, 142, 2, LV.mid);
  drawText(c, "MARKET ORDERS", col, 162, 2, LV.mid);
  drawActionStrip(c, "TAP AGAIN TO SEND");

  return {
    headLeft: "REBALANCE TICKET",
    headRight: `EXPIRES ${secondsLeft(ticket.expiresAt, now)}s`,
    foot: "Binance Spot Testnet  |  nothing is sent until you tap again",
    canvas: c,
  };
}

/** Bottom strip of a ticket: the confirming action on the left, the way out on the right. */
function drawActionStrip(c: Bitmap, action: string): void {
  fillRect(c, 0, 182, CANVAS_W, 1, LV.dim);
  drawText(c, action, 0, 192, 2, LV.bright);
  drawText(c, "DOUBLE TAP TO CANCEL", RIGHT, 192, 2, LV.mid, "right");
}

/* ---------- D. guard ---------- */

export function renderGuard(state: StateResponse, stale = false): Frame {
  const c = blank();
  const positions = state.guard.positions.slice(0, 3);
  const g = state.settings.guard;
  if (positions.length === 0) {
    drawText(c, "NO POSITIONS", CANVAS_W / 2, 60, 4, LV.bright, "center");
    drawText(c, "NOTHING TO GUARD YET", CANVAS_W / 2, 106, 2, LV.mid, "center");
  }
  const rowH = positions.length > 2 ? 54 : 78;
  positions.forEach((pos, i) => drawGuardRow(c, pos, 2 + i * rowH, rowH > 60));

  fillRect(c, 0, 166, CANVAS_W, 1, LV.dim);
  drawText(
    c,
    `RULE  STOP -${fmtNum(g.stopPct, 0)}%  TAKE +${fmtNum(g.takePct, 0)}%  CAP ${fmtUsd(state.settings.capUsd)}`,
    0,
    182,
    2,
    LV.mid,
  );

  const n = state.guard.unprotectedCount;
  return {
    headLeft: "POSITION GUARD",
    headRight: stale ? "OFFLINE" : n === 0 ? "ALL PROTECTED" : `${n} UNPROTECTED`,
    foot: n === 0 ? `${PAGE.guard}  Scroll: Orders / Drift` : `${PAGE.guard}  Tap: preview guard order  |  Scroll: Orders`,
    canvas: c,
  };
}

function drawGuardRow(c: Bitmap, pos: GuardPosition, y: number, tall: boolean): void {
  const gap = tall ? 21 : 17;
  const rows = [y + 2, y + 2 + gap, y + 2 + gap * 2];
  drawShield(c, 2, y + 4, 30, tall ? 40 : 34, pos.protected);
  drawText(c, fitText(pos.asset, 96, 4), 44, y + 8, 4, LV.bright);
  const x = 150;
  drawText(c, pos.protected ? "PROTECTED" : "UNPROTECTED", x, rows[0], 2, LV.bright);
  drawCoverageBar(c, x, rows[1] + 2, 216, 10, pos.protectedQty, pos.qty);
  drawText(c, `${fmtQty(pos.protected ? pos.protectedQty : pos.unprotectedQty)} OF ${fmtQty(pos.qty)}`, x, rows[2], 2, LV.mid);
  const prices: [string, number, number][] = [
    ["STOP", pos.stopPrice, LV.bright],
    ["TAKE", pos.takePrice, LV.bright],
    ["NOW", pos.refPrice, LV.mid],
  ];
  prices.forEach(([label, value, level], i) => {
    drawText(c, label, 392, rows[i], 2, LV.mid);
    drawText(c, fmtPrice(value), RIGHT, rows[i], 2, level, "right");
  });
}

export function renderGuardTicket(ticket: GuardTicket, now: number): Frame {
  const c = blank();
  const tagW = drawTag(c, "OCO SELL", 0, 2, 3, true);
  drawText(c, `${fmtQty(ticket.qty)} ${ticket.asset}`, tagW + 14, 8, 3, LV.bright);
  drawText(c, "~" + fmtUsd(ticket.estUsd), RIGHT, 8, 3, LV.bright, "right");

  const lx = 12;
  const lw = CANVAS_W - 24;
  const ly = 74;
  const geo = drawPriceLadder(c, lx, ly, lw, ticket.stopPct, ticket.takePct);
  drawText(c, `STOP -${fmtNum(ticket.stopPct, 1)}%`, 0, ly - 24, 2, LV.bright);
  drawText(c, `TAKE +${fmtNum(ticket.takePct, 1)}%`, RIGHT, ly - 24, 2, LV.bright, "right");
  drawText(c, "NOW", geo.refX, ly - 24, 2, LV.mid, "center");
  drawText(c, fmtPrice(ticket.stopPrice), 0, ly + 30, 4, LV.bright);
  drawText(c, fmtPrice(ticket.takePrice), RIGHT, ly + 30, 4, LV.bright, "right");
  const refText = fmtPrice(ticket.refPrice);
  const stopEnd = textWidth(fmtPrice(ticket.stopPrice), 4) + 12;
  const takeStart = RIGHT - textWidth(fmtPrice(ticket.takePrice), 4) - 12;
  const refW = textWidth(refText, 2);
  if (takeStart - stopEnd >= refW) {
    const refX = Math.max(stopEnd, Math.min(takeStart - refW, geo.refX - Math.round(refW / 2)));
    drawText(c, refText, refX, ly + 37, 2, LV.mid);
  }

  const note = ticket.capped ? `CAPPED AT ${fmtUsd(ticket.estUsd)}` : "FULL REMAINDER";
  drawText(c, `${note}  STOP LIMIT ${fmtPrice(ticket.stopLimitPrice)}`, 0, 158, 2, LV.mid);
  drawActionStrip(c, "TAP AGAIN TO PLACE");

  return {
    headLeft: `GUARD TICKET  ${ticket.symbol}`,
    headRight: `EXPIRES ${secondsLeft(ticket.expiresAt, now)}s`,
    foot: "Binance Spot Testnet  |  nothing is placed until you tap again",
    canvas: c,
  };
}

/* ---------- E. orders ---------- */

export interface OrderLine {
  /** number of exchange orders this line stands for (2 for an OCO pair) */
  orders: number;
  text: string;
}

/** Collapse OCO legs into one line each; plain orders get a line of their own. */
export function summarizeOrders(openOrders: OpenOrderRow[]): OrderLine[] {
  const lines: OrderLine[] = [];
  const lists = new Map<number, OpenOrderRow[]>();
  for (const o of openOrders) {
    if (o.orderListId === -1) {
      const at = o.stopPrice > 0 ? `STOP ${fmtPrice(o.stopPrice)}` : `@ ${fmtPrice(o.price)}`;
      lines.push({ orders: 1, text: `${o.side} ${fmtQty(o.qty)} ${baseOf(o.symbol)}  ${at}` });
      continue;
    }
    const legs = lists.get(o.orderListId) ?? [];
    legs.push(o);
    lists.set(o.orderListId, legs);
  }
  for (const legs of lists.values()) {
    const stop = legs.find((l) => l.stopPrice > 0);
    const take = legs.find((l) => l.stopPrice === 0);
    const first = legs[0];
    const parts = [`OCO ${first.side} ${fmtQty(first.qty)} ${baseOf(first.symbol)}`];
    if (stop) parts.push(`STOP ${fmtPrice(stop.stopPrice)}`);
    if (take) parts.push(`TAKE ${fmtPrice(take.price)}`);
    lines.push({ orders: legs.length, text: parts.join("  ") });
  }
  return lines;
}

export function renderOrders(state: StateResponse, stale = false): Frame {
  const c = blank();
  const n = state.openOrders.length;
  const lines = summarizeOrders(state.openOrders);
  if (n === 0) {
    drawText(c, "NO OPEN ORDERS", CANVAS_W / 2, 60, 4, LV.bright, "center");
    drawText(c, "GUARD ORDERS WILL SHOW UP HERE", CANVAS_W / 2, 106, 2, LV.mid, "center");
  } else {
    const end = drawText(c, String(n), 0, 2, 6, LV.bright);
    drawText(c, `OPEN ORDER${n === 1 ? "" : "S"}`, end + 14, 8, 2, LV.bright);
    drawText(c, `${lines.length} GROUP${lines.length === 1 ? "" : "S"} ON TESTNET`, end + 14, 28, 2, LV.mid);
    fillRect(c, 0, 54, CANVAS_W, 1, LV.dim);
    const max = 5;
    lines.slice(0, max).forEach((l, i) => {
      drawText(c, fitText(l.text, CANVAS_W, 2), 0, 66 + i * 26, 2, LV.bright);
    });
    if (lines.length > max) drawText(c, `+${lines.length - max} MORE`, RIGHT, 194, 2, LV.mid, "right");
  }
  return {
    headLeft: "OPEN ORDERS",
    headRight: stale ? "OFFLINE" : n === 0 ? "NONE" : `${n} OPEN`,
    foot: n === 0 ? `${PAGE.orders}  Scroll: Drift / Guard` : `${PAGE.orders}  Tap: cancel all  |  Scroll: Drift`,
    canvas: c,
  };
}

export function renderConfirm(action: "cancelAll" | "unlink", count: number, expiresAt: number, now: number): Frame {
  const c = blank();
  const title = action === "cancelAll" ? `CANCEL ALL ${count} ORDER${count === 1 ? "" : "S"}?` : "UNLINK THIS ACCOUNT?";
  const detail =
    action === "cancelAll" ? "EVERY OPEN ORDER ON THIS ACCOUNT" : "REMOVES THE STORED TESTNET KEY";
  drawBadge(c, CANVAS_W / 2 - 22, 4, 44, "alert");
  drawText(c, title, CANVAS_W / 2, 64, 4, LV.bright, "center");
  drawText(c, detail, CANVAS_W / 2, 106, 2, LV.mid, "center");
  drawText(c, "TAP AGAIN", CANVAS_W / 2, 140, 4, LV.bright, "center");
  drawText(c, "DOUBLE TAP TO KEEP", CANVAS_W / 2, 186, 2, LV.mid, "center");
  return {
    headLeft: action === "cancelAll" ? "CANCEL ALL" : "UNLINK",
    headRight: `EXPIRES ${secondsLeft(expiresAt, now)}s`,
    foot: "Tap again: confirm  |  Double tap: back",
    canvas: c,
  };
}

/* ---------- receipt / error ---------- */

const RECEIPT_TITLE: Record<Receipt["kind"], [ok: string, failed: string]> = {
  REBALANCE: ["REBALANCE SENT", "REBALANCE FAILED"],
  GUARD: ["GUARD PLACED", "GUARD FAILED"],
  CANCEL_ALL: ["ORDERS CANCELLED", "CANCEL FAILED"],
};

export function renderReceipt(receipt: Receipt): Frame {
  const c = blank();
  const title = RECEIPT_TITLE[receipt.kind][receipt.ok ? 0 : 1];
  drawBadge(c, 0, 2, 44, receipt.ok ? "check" : "alert");
  drawText(c, title, 60, 10, 4, LV.bright);
  fillRect(c, 0, 56, CANVAS_W, 1, LV.dim);
  receipt.lines.slice(0, 4).forEach((l, i) => drawText(c, fitText(l, CANVAS_W, 2), 0, 70 + i * 26, 2, LV.bright));
  if (receipt.lines.length > 4) drawText(c, `+${receipt.lines.length - 4} MORE`, RIGHT, 174, 2, LV.mid, "right");
  // Only what the receipt itself proves is shown: the exchange order ids.
  // Whether the Telegram copy was delivered is not known to the glasses.
  if (receipt.orderIds.length > 0) {
    const ids = `ORDER ID${receipt.orderIds.length === 1 ? "" : "S"} ${receipt.orderIds.join(" ")}`;
    drawText(c, fitText(ids, CANVAS_W, 2), 0, 190, 2, LV.mid);
  }
  return {
    headLeft: "RECEIPT",
    headRight: receipt.ok ? "DONE" : "FAILED",
    foot: "Tap: back",
    canvas: c,
  };
}

const ERROR_FOOT: Record<ErrorAction, string> = {
  rebalance: "Tap: preview again",
  guard: "Tap: preview again",
  refresh: "Tap: retry",
  back: "Tap: back",
};

export function errorCopy(code: ErrorCode, action: ErrorAction): { title: string; hint: string } {
  const hint =
    action === "rebalance" || action === "guard" ? "TAP TO RE-PREVIEW" : action === "refresh" ? "TAP TO RETRY" : "TAP TO GO BACK";
  const titles: Partial<Record<ErrorCode, string>> = {
    PRICE_MOVED: "PRICE MOVED",
    TICKET_EXPIRED: "TICKET EXPIRED",
    NOTHING_TO_DO: "NOTHING TO DO",
    CAP_EXCEEDED: "CAP EXCEEDED",
    EXCHANGE_ERROR: "EXCHANGE REJECTED",
    NETWORK: "NO CONNECTION",
    UNAUTHORIZED: "NOT LINKED",
    BAD_REQUEST: "REQUEST REJECTED",
  };
  return { title: titles[code] ?? "SOMETHING WENT WRONG", hint };
}

export function renderError(code: ErrorCode, message: string, action: ErrorAction): Frame {
  const c = blank();
  const { title, hint } = errorCopy(code, action);
  drawBadge(c, CANVAS_W / 2 - 22, 2, 44, "alert");
  drawText(c, fitText(title, CANVAS_W, 4), CANVAS_W / 2, 60, 4, LV.bright, "center");
  wrapText(message, CANVAS_W - 24, 2, 2).forEach((l, i) => drawText(c, l, CANVAS_W / 2, 102 + i * 20, 2, LV.mid, "center"));
  drawText(c, hint, CANVAS_W / 2, 158, 3, LV.bright, "center");
  return {
    headLeft: "DriftTap",
    headRight: code === "NETWORK" ? "OFFLINE" : "NOT SENT",
    // With nothing loaded behind it, a double tap on the retry screen exits the app.
    foot:
      action === "back"
        ? "Tap: back"
        : `${ERROR_FOOT[action]}  |  Double tap: ${action === "refresh" ? "exit" : "back"}`,
    canvas: c,
  };
}
