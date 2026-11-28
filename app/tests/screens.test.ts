import { describe, expect, it } from "vitest";
import type { View } from "../src/model";
import type { Bitmap } from "../src/render/gfx";
import {
  CANVAS_H,
  CANVAS_W,
  errorCopy,
  renderDrift,
  renderGuard,
  renderGuardTicket,
  renderOrders,
  renderRebalanceTicket,
  renderReceipt,
  renderView,
  summarizeOrders,
} from "../src/render/screens";
import { OCO_ORDERS, makeGuardTicket, makeRebalanceTicket, makeReceipt, makeState } from "./fixtures";

const NOW = 1_700_000_000_000;
const lit = (b: Bitmap) => b.data.reduce((n, v) => n + (v > 0 ? 1 : 0), 0);
/** Lit pixels inside a rectangle of the canvas. */
const ink = (b: Bitmap, x: number, y: number, w: number, h: number) => lit(b.crop(x, y, w, h));

describe("renderView", () => {
  const state = makeState();
  const views: View[] = [
    { kind: "loading" },
    { kind: "unlinked", botUsername: "drifttap_g2_bot" },
    { kind: "root", screen: "drift", state, stale: false },
    { kind: "root", screen: "guard", state, stale: false },
    { kind: "root", screen: "orders", state, stale: false },
    { kind: "root", screen: "orders", state: makeState({ openOrders: OCO_ORDERS }), stale: false },
    { kind: "rebalanceTicket", ticket: makeRebalanceTicket(NOW + 30_000), sending: false },
    { kind: "guardTicket", ticket: makeGuardTicket(NOW + 30_000), sending: false },
    { kind: "confirm", action: "cancelAll", count: 2, expiresAt: NOW + 10_000, sending: false },
    { kind: "confirm", action: "unlink", count: 0, expiresAt: NOW + 10_000, sending: false },
    { kind: "receipt", receipt: makeReceipt() },
    { kind: "error", code: "PRICE_MOVED", message: "Price moved more than 0.5% since the preview", action: "rebalance" },
    { kind: "error", code: "NETWORK", message: "Cannot reach the DriftTap backend", action: "refresh" },
  ];

  it("never produces a blank display and always fills the fixed canvas size", () => {
    for (const view of views) {
      const frame = renderView(view, NOW);
      expect([frame.canvas.width, frame.canvas.height]).toEqual([CANVAS_W, CANVAS_H]);
      expect(lit(frame.canvas), view.kind).toBeGreaterThan(300);
      expect(frame.headLeft.length, view.kind).toBeGreaterThan(0);
      expect(frame.foot.length, view.kind).toBeGreaterThan(0);
    }
  });

  it("keeps firmware text lines short enough for one row", () => {
    for (const view of views) {
      const frame = renderView(view, NOW);
      expect(frame.headLeft.length).toBeLessThanOrEqual(26);
      expect(frame.headRight.length).toBeLessThanOrEqual(18);
      expect(frame.foot.length).toBeLessThanOrEqual(62);
    }
  });

  it("uses no advice or prediction wording and no em dash", () => {
    const emDash = String.fromCharCode(0x2014);
    const banned = /\b(should|recommend|advice|predict|forecast|will rise|will fall|buy now|sell now|profit)\b/i;
    for (const view of views) {
      const f = renderView(view, NOW);
      const text = `${f.headLeft} ${f.headRight} ${f.foot}`;
      expect(text).not.toMatch(banned);
      expect(text).not.toContain(emDash);
    }
  });

  it("keeps the canvas and swaps only text while a request is in flight", () => {
    const ticket = makeRebalanceTicket(NOW + 30_000);
    const idle = renderView({ kind: "rebalanceTicket", ticket, sending: false }, NOW);
    const sending = renderView({ kind: "rebalanceTicket", ticket, sending: true }, NOW);
    expect([...sending.canvas.data]).toEqual([...idle.canvas.data]);
    expect(sending.headRight).toBe("SENDING...");
    const noted = renderView({ kind: "root", screen: "drift", state, stale: false, note: "PREVIEWING..." }, NOW);
    expect(noted.headRight).toBe("PREVIEWING...");
  });
});

describe("drift screen", () => {
  it("shows total, status and the primary action", () => {
    const f = renderDrift(makeState());
    expect(f.headLeft).toBe("DRIFT  $71,045");
    expect(f.headRight).toBe("REBALANCE READY");
    expect(f.foot).toContain("Tap: preview rebalance");
  });

  it("reports IN BAND and drops the tap hint when inside the band", () => {
    const s = makeState();
    s.portfolio.inBand = true;
    s.portfolio.maxDriftPct = 1.2;
    const f = renderDrift(s);
    expect(f.headRight).toBe("IN BAND");
    expect(f.foot).not.toContain("Tap:");
  });

  it("flags stale numbers", () => {
    expect(renderDrift(makeState(), true).headRight).toBe("OFFLINE");
  });

  it("draws one bar row per asset and keeps the lower strip for drift and sparkline", () => {
    const f = renderDrift(makeState());
    for (const y of [4, 50, 96]) expect(ink(f.canvas, 0, y, CANVAS_W, 40)).toBeGreaterThan(500);
    expect(ink(f.canvas, 0, 150, 280, 56)).toBeGreaterThan(300); // max drift block
    expect(ink(f.canvas, 300, 150, 276, 56)).toBeGreaterThan(100); // sparkline
  });

  it("handles four assets and long tickers without drawing outside the canvas", () => {
    const s = makeState();
    s.portfolio.assets.push({ ...s.portfolio.assets[0], asset: "DOGECOIN", weightPct: 0, targetPct: 0, driftPct: 0 });
    const f = renderDrift(s);
    expect(lit(f.canvas)).toBeGreaterThan(1000);
    expect(ink(f.canvas, 0, 143, CANVAS_W, 1)).toBeLessThan(40); // rows end above the divider
  });
});

describe("tickets", () => {
  it("counts down to expiry and never goes negative", () => {
    const t = makeRebalanceTicket(NOW + 30_000);
    expect(renderRebalanceTicket(t, NOW).headRight).toBe("EXPIRES 30s");
    expect(renderRebalanceTicket(t, NOW + 12_400).headRight).toBe("EXPIRES 18s");
    expect(renderRebalanceTicket(t, NOW + 45_000).headRight).toBe("EXPIRES 0s");
  });

  it("only redraws text when the countdown ticks", () => {
    const t = makeGuardTicket(NOW + 30_000);
    const a = renderGuardTicket(t, NOW);
    const b = renderGuardTicket(t, NOW + 1000);
    expect([...a.canvas.data]).toEqual([...b.canvas.data]);
    expect(a.headRight).not.toBe(b.headRight);
  });

  it("names the pair on the guard ticket", () => {
    expect(renderGuardTicket(makeGuardTicket(NOW + 1000), NOW).headLeft).toBe("GUARD TICKET  BTCUSDT");
  });
});

describe("guard and orders", () => {
  it("summarises protection state in the header", () => {
    expect(renderGuard(makeState()).headRight).toBe("2 UNPROTECTED");
    const s = makeState();
    s.guard.unprotectedCount = 0;
    s.guard.positions.forEach((p) => (p.protected = true));
    const f = renderGuard(s);
    expect(f.headRight).toBe("ALL PROTECTED");
    expect(f.foot).not.toContain("Tap:");
  });

  it("collapses the two legs of an OCO into one line", () => {
    const lines = summarizeOrders(OCO_ORDERS);
    expect(lines).toEqual([{ orders: 2, text: "OCO SELL 0.03367 BTC  STOP 58,212  TAKE 61,776" }]);
  });

  it("lists plain orders one per line", () => {
    const lines = summarizeOrders([
      { symbol: "ETHUSDT", orderId: 1, orderListId: -1, side: "BUY", type: "LIMIT", qty: 0.5, price: 1500, stopPrice: 0 },
    ]);
    expect(lines).toEqual([{ orders: 1, text: "BUY 0.50 ETH  @ 1,500.00" }]);
  });

  it("offers cancel only when there is something to cancel", () => {
    expect(renderOrders(makeState()).foot).not.toContain("Tap:");
    const f = renderOrders(makeState({ openOrders: OCO_ORDERS }));
    expect(f.headRight).toBe("2 OPEN");
    expect(f.foot).toContain("Tap: cancel all");
  });
});

describe("receipt and errors", () => {
  it("titles the receipt by kind and outcome", () => {
    expect(renderReceipt(makeReceipt("GUARD")).headRight).toBe("DONE");
    expect(renderReceipt({ ...makeReceipt(), ok: false }).headRight).toBe("FAILED");
  });

  it("maps error codes to a short title and a next step", () => {
    expect(errorCopy("PRICE_MOVED", "rebalance")).toEqual({ title: "PRICE MOVED", hint: "TAP TO RE-PREVIEW" });
    expect(errorCopy("NETWORK", "refresh")).toEqual({ title: "NO CONNECTION", hint: "TAP TO RETRY" });
    expect(errorCopy("INTERNAL", "back")).toEqual({ title: "SOMETHING WENT WRONG", hint: "TAP TO GO BACK" });
  });
});
