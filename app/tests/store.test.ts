import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiFailure, createApi, type Api } from "../src/api";
import { CONFIRM_DWELL_MS, CONFIRM_MS, CONFIRM_TAP_DELAY_MS, POLL_MS, RECEIPT_MS } from "../src/config";
import { MENU, Store } from "../src/store";
import { OCO_ORDERS, makeGuardTicket, makeRebalanceTicket, makeReceipt, makeState } from "./fixtures";

function setup(opts: { token?: string | null } = {}) {
  let token: string | null = opts.token === undefined ? "tok" : opts.token;
  const calls: string[] = [];
  const api: Api = {
    health: vi.fn(async () => ({ ok: true as const, exchange: "binance-spot-testnet" as const, botUsername: "drifttap_g2_bot" })),
    pair: vi.fn(async () => ({ token: "tok", telegram: { username: "u", firstName: null } })),
    unpair: vi.fn(async () => ({ ok: true as const })),
    state: vi.fn(async () => makeState()),
    previewRebalance: vi.fn(async () => makeRebalanceTicket(Date.now() + 30_000)),
    executeRebalance: vi.fn(async (id: string) => {
      calls.push(`executeRebalance:${id}`);
      return { receipt: makeReceipt("REBALANCE"), state: makeState() };
    }),
    previewGuard: vi.fn(async () => makeGuardTicket(Date.now() + 30_000)),
    executeGuard: vi.fn(async (id: string) => {
      calls.push(`executeGuard:${id}`);
      return { receipt: makeReceipt("GUARD"), state: makeState({ openOrders: OCO_ORDERS }) };
    }),
    cancelAll: vi.fn(async () => {
      calls.push("cancelAll");
      return { receipt: makeReceipt("CANCEL_ALL"), cancelled: 2, state: makeState() };
    }),
  };
  const exit = vi.fn();
  const store = new Store({ api, exit, token: { get: () => token, set: (t) => (token = t) } });
  return { store, api, exit, calls, token: () => token };
}

const flush = () => vi.advanceTimersByTimeAsync(0);
/** Wait until a freshly shown ticket or confirm screen accepts taps. */
const dwell = () => vi.advanceTimersByTimeAsync(CONFIRM_DWELL_MS);
const confirmTap = async (store: Store) => {
  await dwell();
  store.input({ type: "tap" });
  await vi.advanceTimersByTimeAsync(CONFIRM_TAP_DELAY_MS + 1);
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("Store", () => {
  it("starts unlinked without a token and never calls the authenticated API", async () => {
    const { store, api } = setup({ token: null });
    await store.start();
    expect(store.view.kind).toBe("unlinked");
    expect(api.state).not.toHaveBeenCalled();
    store.input({ type: "tap" });
    expect(store.view.kind).toBe("unlinked");
    store.stop();
  });

  it("loads the drift screen and cycles root screens with scroll", async () => {
    const { store } = setup();
    await store.start();
    expect(store.view).toMatchObject({ kind: "root", screen: "drift" });
    store.input({ type: "down" });
    expect(store.view).toMatchObject({ screen: "guard" });
    store.input({ type: "down" });
    expect(store.view).toMatchObject({ screen: "orders" });
    store.input({ type: "down" });
    expect(store.view).toMatchObject({ screen: "drift" });
    store.input({ type: "up" });
    expect(store.view).toMatchObject({ screen: "orders" });
    store.stop();
  });

  it("runs the two-step rebalance: tap previews, second tap executes, receipt returns to root", async () => {
    const { store, calls } = setup();
    await store.start();
    store.input({ type: "tap" });
    expect(store.view).toMatchObject({ kind: "root", note: "PREVIEWING..." });
    await flush();
    expect(store.view.kind).toBe("rebalanceTicket");
    expect(calls).toEqual([]);
    await confirmTap(store);
    expect(calls).toEqual(["executeRebalance:tk_1"]);
    expect(store.view.kind).toBe("receipt");
    await vi.advanceTimersByTimeAsync(RECEIPT_MS + 1);
    expect(store.view).toMatchObject({ kind: "root", screen: "drift" });
    store.stop();
  });

  it("lets a double tap cancel a confirming tap that is still inside the hold window", async () => {
    const { store, calls } = setup();
    await store.start();
    store.input({ type: "tap" });
    await flush();
    await dwell();
    store.input({ type: "tap" });
    await vi.advanceTimersByTimeAsync(CONFIRM_TAP_DELAY_MS - 50);
    store.input({ type: "doubleTap" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toEqual([]);
    expect(store.view.kind).toBe("root");
    store.stop();
  });

  it("sends a ticket only once even when taps repeat", async () => {
    const { store, calls } = setup();
    await store.start();
    store.input({ type: "tap" });
    await flush();
    await dwell();
    store.input({ type: "tap" });
    store.input({ type: "tap" });
    store.input({ type: "tap" });
    await vi.advanceTimersByTimeAsync(CONFIRM_TAP_DELAY_MS + 1);
    expect(calls).toEqual(["executeRebalance:tk_1"]);
    store.stop();
  });

  it("ignores a second tap that lands before the ticket could be read", async () => {
    const { store, api, calls } = setup();
    vi.mocked(api.previewRebalance).mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 150));
      return makeRebalanceTicket(Date.now() + 30_000);
    });
    await store.start();
    store.input({ type: "tap" }); // t = 0: open the preview
    await vi.advanceTimersByTimeAsync(400);
    expect(store.view.kind).toBe("rebalanceTicket");
    store.input({ type: "tap" }); // t = 400 ms: slow double tap or impatience
    await vi.advanceTimersByTimeAsync(CONFIRM_TAP_DELAY_MS + 50);
    expect(calls).toEqual([]);
    expect(store.view.kind).toBe("rebalanceTicket");
    await vi.advanceTimersByTimeAsync(CONFIRM_DWELL_MS);
    store.input({ type: "tap" });
    await vi.advanceTimersByTimeAsync(CONFIRM_TAP_DELAY_MS + 1);
    expect(calls).toEqual(["executeRebalance:tk_1"]);
    store.stop();
  });

  it("applies the same dwell to the guard ticket and the cancel-all confirm", async () => {
    const { store, calls } = setup();
    await store.start();
    store.input({ type: "down" });
    store.input({ type: "tap" });
    await flush();
    expect(store.view.kind).toBe("guardTicket");
    store.input({ type: "tap" });
    await vi.advanceTimersByTimeAsync(CONFIRM_TAP_DELAY_MS + 50);
    expect(calls).toEqual([]);
    store.input({ type: "doubleTap" });
    store.input({ type: "menu", id: MENU.cancelAll });
    expect(store.view.kind).toBe("confirm");
    store.input({ type: "tap" });
    await vi.advanceTimersByTimeAsync(CONFIRM_TAP_DELAY_MS + 50);
    expect(calls).toEqual([]);
    expect(store.view.kind).toBe("confirm");
    store.stop();
  });

  it("lets a double tap abandon a preview that is still loading, and drops the late ticket", async () => {
    const { store, api, exit, calls } = setup();
    let release: (() => void) | undefined;
    vi.mocked(api.previewRebalance).mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve(makeRebalanceTicket(Date.now() + 30_000)))),
    );
    await store.start();
    store.input({ type: "tap" });
    expect(store.view).toMatchObject({ kind: "root", note: "PREVIEWING..." });
    store.input({ type: "down" }); // other inputs stay blocked while it loads
    expect(store.view).toMatchObject({ screen: "drift" });
    store.input({ type: "doubleTap" });
    expect(store.view).toMatchObject({ kind: "root", screen: "drift" });
    expect((store.view as { note?: string }).note).toBeUndefined();
    expect(exit).not.toHaveBeenCalled();
    release?.();
    await flush();
    expect(store.view.kind).toBe("root"); // the late ticket never opens
    expect(calls).toEqual([]);
    store.input({ type: "down" }); // input works again
    expect(store.view).toMatchObject({ screen: "guard" });
    store.stop();
  });

  it("still exits on double tap while the first load hangs", async () => {
    const { store, api, exit } = setup();
    vi.mocked(api.state).mockImplementationOnce(() => new Promise(() => undefined));
    void store.start();
    await flush();
    store.input({ type: "doubleTap" });
    expect(exit).toHaveBeenCalledTimes(1);
    store.stop();
  });

  it("times out a request that never answers and reports it as a network failure", async () => {
    const hang: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    const api = createApi("http://x", () => "tok", hang as never, { read: 1000, write: 3000 });
    const read = api.previewRebalance().catch((e: ApiFailure) => e);
    const write = api.executeRebalance("t").catch((e: ApiFailure) => e);
    await vi.advanceTimersByTimeAsync(1001);
    expect(await read).toMatchObject({ code: "NETWORK", message: "Cannot reach the DriftTap backend" });
    await vi.advanceTimersByTimeAsync(2000);
    const failure = (await write) as ApiFailure;
    expect(failure.code).toBe("NETWORK");
    // An unanswered write is never worded as a plain failure.
    expect(failure.message).toContain("may or may not have been sent");
  });

  it("asks for the system exit dialog on a root double tap and goes back on a sub screen", async () => {
    const { store, exit } = setup();
    await store.start();
    store.input({ type: "tap" });
    await flush();
    store.input({ type: "doubleTap" });
    expect(exit).not.toHaveBeenCalled();
    expect(store.view.kind).toBe("root");
    await flush();
    store.input({ type: "doubleTap" });
    expect(exit).toHaveBeenCalledTimes(1);
    store.stop();
  });

  it("runs the guard flow from the guard screen", async () => {
    const { store, calls } = setup();
    await store.start();
    store.input({ type: "down" });
    store.input({ type: "tap" });
    await flush();
    expect(store.view.kind).toBe("guardTicket");
    await confirmTap(store);
    expect(calls).toEqual(["executeGuard:tk_2"]);
    expect(store.view).toMatchObject({ kind: "receipt", receipt: { kind: "GUARD" } });
    store.input({ type: "tap" });
    expect(store.view).toMatchObject({ kind: "root", screen: "guard" });
    store.stop();
  });

  it("confirms before cancelling all orders and does nothing when there are none", async () => {
    const { store, api, calls } = setup();
    await store.start();
    store.input({ type: "up" });
    store.input({ type: "tap" });
    expect(store.view).toMatchObject({ kind: "root", screen: "orders" });
    vi.mocked(api.state).mockResolvedValue(makeState({ openOrders: OCO_ORDERS }));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    store.input({ type: "tap" });
    expect(store.view).toMatchObject({ kind: "confirm", action: "cancelAll", count: 2 });
    expect(calls).toEqual([]);
    await confirmTap(store);
    expect(calls).toEqual(["cancelAll"]);
    expect(store.view).toMatchObject({ kind: "receipt", receipt: { kind: "CANCEL_ALL" } });
    store.stop();
  });

  it("lets the confirm screen time out without sending anything", async () => {
    const { store, calls } = setup();
    await store.start();
    store.input({ type: "menu", id: MENU.cancelAll });
    expect(store.view.kind).toBe("confirm");
    await vi.advanceTimersByTimeAsync(CONFIRM_MS + 1100);
    expect(store.view.kind).toBe("root");
    expect(calls).toEqual([]);
    store.stop();
  });

  it("turns PRICE_MOVED into a re-preview screen", async () => {
    const { store, api } = setup();
    await store.start();
    vi.mocked(api.executeRebalance).mockRejectedValueOnce(new ApiFailure("PRICE_MOVED", "Price moved", 409));
    store.input({ type: "tap" });
    await flush();
    await confirmTap(store);
    expect(store.view).toMatchObject({ kind: "error", code: "PRICE_MOVED", action: "rebalance" });
    store.input({ type: "tap" });
    await flush();
    expect(store.view.kind).toBe("rebalanceTicket");
    expect(api.previewRebalance).toHaveBeenCalledTimes(2);
    store.stop();
  });

  it("goes back, not into a retry loop, for errors a new preview cannot fix", async () => {
    const { store, api } = setup();
    await store.start();
    vi.mocked(api.previewRebalance).mockRejectedValueOnce(new ApiFailure("NOTHING_TO_DO", "In band", 409));
    store.input({ type: "tap" });
    await flush();
    expect(store.view).toMatchObject({ kind: "error", code: "NOTHING_TO_DO", action: "back" });
    store.input({ type: "tap" });
    expect(store.view.kind).toBe("root");
    store.stop();
  });

  it("expires an untouched ticket locally", async () => {
    const { store, calls } = setup();
    await store.start();
    store.input({ type: "tap" });
    await flush();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(store.view).toMatchObject({ kind: "error", code: "TICKET_EXPIRED", action: "rebalance" });
    expect(calls).toEqual([]);
    store.stop();
  });

  it("drops the session when the backend says UNAUTHORIZED", async () => {
    const { store, api, token } = setup();
    await store.start();
    vi.mocked(api.state).mockRejectedValue(new ApiFailure("UNAUTHORIZED", "expired", 401));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(store.view.kind).toBe("unlinked");
    expect(token()).toBeNull();
    store.stop();
  });

  it("keeps the last numbers and marks them stale when a poll fails", async () => {
    const { store, api } = setup();
    await store.start();
    vi.mocked(api.state).mockRejectedValueOnce(new ApiFailure("NETWORK", "offline"));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(store.view).toMatchObject({ kind: "root", stale: true });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(store.view).toMatchObject({ kind: "root", stale: false });
    store.stop();
  });

  it("shows a retry screen when the first load fails, and exits from it on double tap", async () => {
    const { store, api, exit } = setup();
    vi.mocked(api.state).mockRejectedValueOnce(new ApiFailure("NETWORK", "offline"));
    await store.start();
    expect(store.view).toMatchObject({ kind: "error", code: "NETWORK", action: "refresh" });
    store.input({ type: "doubleTap" });
    expect(exit).toHaveBeenCalledTimes(1);
    store.input({ type: "tap" });
    await flush();
    expect(store.view.kind).toBe("root");
    store.stop();
  });

  it("unlinks through the menu only after a second tap", async () => {
    const { store, api, token } = setup();
    await store.start();
    store.input({ type: "menu", id: MENU.unlink });
    expect(store.view).toMatchObject({ kind: "confirm", action: "unlink" });
    expect(api.unpair).not.toHaveBeenCalled();
    await confirmTap(store);
    expect(api.unpair).toHaveBeenCalledTimes(1);
    expect(token()).toBeNull();
    expect(store.view.kind).toBe("unlinked");
    store.stop();
  });

  it("goes straight to the drift screen after pairing", async () => {
    const { store, token } = setup({ token: null });
    await store.start();
    await store.linked("fresh");
    expect(token()).toBe("fresh");
    expect(store.view).toMatchObject({ kind: "root", screen: "drift" });
    store.stop();
  });
});
