// App state and transitions. No rendering and no SDK calls: the store owns the
// current View, talks to the API, and tells listeners when the view changed.
//
// Input model:
//   tap          primary action of the current screen
//   doubleTap    back from a sub screen, system exit dialog on a root screen
//   up / down    cycle DRIFT -> GUARD -> ORDERS on root screens
//   menu         context menu item (see MENU)

import type { ExecuteResponse, GuardTicket, RebalanceTicket, Receipt, StateResponse } from "../../shared/api";
import { ApiFailure, toFailure, type Api } from "./api";
import { BOT_USERNAME_FALLBACK, CONFIRM_DWELL_MS, CONFIRM_MS, CONFIRM_TAP_DELAY_MS, POLL_MS, RECEIPT_MS } from "./config";
import { ROOT_ORDER, isRootView, type ErrorAction, type RootScreen, type View } from "./model";

export const MENU = { refresh: 1, cancelAll: 2, unlink: 3 } as const;
export const MENU_ITEMS = [
  { itemID: MENU.refresh, itemName: "Refresh" },
  { itemID: MENU.cancelAll, itemName: "Cancel all orders" },
  { itemID: MENU.unlink, itemName: "Unlink account" },
];

export type Input = { type: "tap" } | { type: "doubleTap" } | { type: "up" } | { type: "down" } | { type: "menu"; id: number };

export interface StoreDeps {
  api: Api;
  /** Session token storage. `set(null)` clears it. */
  token: { get(): string | null; set(token: string | null): void };
  /** Ask the host for the system exit dialog (shutDownPageContainer(1)). */
  exit(): void;
  now?: () => number;
}

type Listener = (view: View) => void;

/** What the request in flight is: only a preview can be abandoned by the wearer. */
type BusyKind = "read" | "preview" | "write";

export class Store {
  view: View = { kind: "loading" };
  state: StateResponse | null = null;
  botUsername = BOT_USERNAME_FALLBACK;

  private root: RootScreen = "drift";
  private listeners = new Set<Listener>();
  private busy = false;
  private busyKind: BusyKind | null = null;
  /** Id of the request in flight. Bumping it abandons that request's result. */
  private op = 0;
  /** When the current ticket or confirm screen first appeared (dwell guard). */
  private shownAt = 0;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private receiptTimer: ReturnType<typeof setTimeout> | null = null;
  private confirmTapTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: StoreDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Current time as seen by the store, for countdown rendering. */
  time(): number {
    return this.now();
  }

  async start(): Promise<void> {
    this.pollTimer = setInterval(() => void this.poll(), POLL_MS);
    this.tickTimer = setInterval(() => this.tick(), 1000);
    void this.deps.api
      .health()
      .then((h) => {
        this.botUsername = h.botUsername;
        if (this.view.kind === "unlinked") this.setView({ kind: "unlinked", botUsername: this.botUsername });
      })
      .catch(() => undefined);
    if (!this.deps.token.get()) {
      this.setView({ kind: "unlinked", botUsername: this.botUsername });
      return;
    }
    await this.refresh();
  }

  stop(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.clearTransientTimers();
  }

  /** Called by the phone page after a successful POST /api/pair. */
  async linked(token: string): Promise<void> {
    this.deps.token.set(token);
    this.root = "drift";
    this.setView({ kind: "loading" });
    await this.refresh();
  }

  /** Called by the phone page (or the glasses confirm screen) to unlink. */
  async unlink(): Promise<void> {
    try {
      await this.deps.api.unpair();
    } catch {
      // The local session is dropped either way.
    }
    this.dropSession();
  }

  /** Load state and show the current root screen, or a retry screen on failure. */
  async refresh(): Promise<void> {
    try {
      this.state = await this.deps.api.state();
      this.showRoot();
    } catch (err) {
      this.fail(err, "refresh");
    }
  }

  /** Phone page: try to load the state again after a failed start. */
  retry(): void {
    if (this.busy || !this.deps.token.get()) return;
    this.setView({ kind: "loading" });
    void this.run("read", () => this.refresh());
  }

  input(input: Input): void {
    if (this.busy) {
      // A request is in flight. Only a double tap gets through, so the wearer
      // always has a way out: it abandons a preview, or exits while loading.
      // A write that is already on its way cannot be recalled and is left alone.
      if (input.type !== "doubleTap") return;
      if (this.busyKind === "preview") {
        this.op += 1;
        this.busy = false;
        this.busyKind = null;
        this.showRoot();
      } else if (this.busyKind === "read" && isRootView(this.view)) {
        this.deps.exit();
      }
      return;
    }
    if (input.type === "menu") return this.onMenu(input.id);
    if (input.type === "doubleTap") return this.onDoubleTap();
    if (input.type === "tap") return this.onTap();
    this.onScroll(input.type === "down" ? 1 : -1);
  }

  /* ---------- input handlers ---------- */

  private onScroll(dir: 1 | -1): void {
    if (this.view.kind !== "root" || !this.state) return;
    const i = ROOT_ORDER.indexOf(this.root);
    this.root = ROOT_ORDER[(i + dir + ROOT_ORDER.length) % ROOT_ORDER.length];
    this.showRoot();
  }

  private onDoubleTap(): void {
    // A double tap always wins over a confirming tap that is still waiting.
    this.cancelConfirmTap();
    if (isRootView(this.view)) {
      this.deps.exit();
      return;
    }
    this.clearTransientTimers();
    this.backToRoot();
  }

  private onMenu(id: number): void {
    if (id === MENU.refresh) {
      if (!this.deps.token.get()) return;
      this.clearTransientTimers();
      this.note("REFRESHING...");
      void this.run("read", () => this.refresh());
    } else if (id === MENU.cancelAll && this.state) {
      this.clearTransientTimers();
      this.openConfirm("cancelAll");
    } else if (id === MENU.unlink && this.deps.token.get()) {
      this.clearTransientTimers();
      this.openConfirm("unlink");
    }
  }

  private onTap(): void {
    const v = this.view;
    switch (v.kind) {
      case "loading":
      case "unlinked":
        return;
      case "root":
        if (v.screen === "drift") return void this.previewRebalance();
        if (v.screen === "guard") return void this.previewGuard();
        if (v.state.openOrders.length > 0) this.openConfirm("cancelAll");
        return;
      case "rebalanceTicket":
        if (this.dwelling()) return;
        return this.armConfirmTap(() => void this.execute(v.ticket));
      case "guardTicket":
        if (this.dwelling()) return;
        return this.armConfirmTap(() => void this.execute(v.ticket));
      case "confirm":
        if (this.dwelling()) return;
        return this.armConfirmTap(() => void this.confirm(v.action));
      case "receipt":
        this.clearTransientTimers();
        return this.backToRoot();
      case "error":
        return this.onErrorTap(v.action);
    }
  }

  private onErrorTap(action: ErrorAction): void {
    if (action === "rebalance") return void this.previewRebalance();
    if (action === "guard") return void this.previewGuard();
    if (action === "refresh") {
      this.setView({ kind: "loading" });
      return void this.run("read", () => this.refresh());
    }
    this.backToRoot();
  }

  /** True while a freshly shown ticket or confirm screen still ignores taps. */
  private dwelling(): boolean {
    return this.now() - this.shownAt < CONFIRM_DWELL_MS;
  }

  /* ---------- flows ---------- */

  private async previewRebalance(): Promise<void> {
    this.note("PREVIEWING...");
    await this.run("preview", async (alive) => {
      try {
        const ticket = await this.deps.api.previewRebalance();
        if (!alive()) return; // abandoned by a double tap: the ticket is never shown
        this.shownAt = this.now();
        this.setView({ kind: "rebalanceTicket", ticket, sending: false });
      } catch (err) {
        if (alive()) this.fail(err, "rebalance");
      }
    });
  }

  private async previewGuard(): Promise<void> {
    this.note("PREVIEWING...");
    await this.run("preview", async (alive) => {
      try {
        const ticket = await this.deps.api.previewGuard();
        if (!alive()) return;
        this.shownAt = this.now();
        this.setView({ kind: "guardTicket", ticket, sending: false });
      } catch (err) {
        if (alive()) this.fail(err, "guard");
      }
    });
  }

  private async execute(ticket: RebalanceTicket | GuardTicket): Promise<void> {
    const retry: ErrorAction = ticket.kind === "REBALANCE" ? "rebalance" : "guard";
    if (ticket.expiresAt <= this.now()) {
      return this.setView({ kind: "error", code: "TICKET_EXPIRED", message: "The ticket expired before it was sent.", action: retry });
    }
    this.setView(
      ticket.kind === "REBALANCE"
        ? { kind: "rebalanceTicket", ticket, sending: true }
        : { kind: "guardTicket", ticket, sending: true },
    );
    await this.run("write", async () => {
      try {
        const res: ExecuteResponse =
          ticket.kind === "REBALANCE"
            ? await this.deps.api.executeRebalance(ticket.ticketId)
            : await this.deps.api.executeGuard(ticket.ticketId);
        this.state = res.state;
        this.showReceipt(res.receipt);
      } catch (err) {
        this.fail(err, retry);
      }
    });
  }

  private openConfirm(action: "cancelAll" | "unlink"): void {
    const count = this.state?.openOrders.length ?? 0;
    this.shownAt = this.now();
    this.setView({ kind: "confirm", action, count, expiresAt: this.now() + CONFIRM_MS, sending: false });
  }

  private async confirm(action: "cancelAll" | "unlink"): Promise<void> {
    if (this.view.kind === "confirm") this.setView({ ...this.view, sending: true });
    await this.run("write", async () => {
      if (action === "unlink") return this.unlink();
      try {
        const res = await this.deps.api.cancelAll();
        this.state = res.state;
        this.showReceipt(res.receipt);
      } catch (err) {
        this.fail(err, "back");
      }
    });
  }

  private showReceipt(receipt: Receipt): void {
    this.setView({ kind: "receipt", receipt });
    this.receiptTimer = setTimeout(() => {
      this.receiptTimer = null;
      if (this.view.kind === "receipt") this.backToRoot();
    }, RECEIPT_MS);
  }

  /* ---------- timers ---------- */

  private async poll(): Promise<void> {
    if (this.busy || this.view.kind !== "root") return;
    try {
      const next = await this.deps.api.state();
      this.state = next;
      if (!this.busy && this.view.kind === "root") this.showRoot();
    } catch (err) {
      const failure = toFailure(err);
      if (failure.code === "UNAUTHORIZED") return this.dropSession();
      // Keep the last good numbers on screen and flag them as stale.
      if (!this.busy && this.view.kind === "root") this.setView({ ...this.view, stale: true });
    }
  }

  private tick(): void {
    const v = this.view;
    if (this.busy) return;
    if (v.kind === "rebalanceTicket" || v.kind === "guardTicket") {
      if (v.ticket.expiresAt <= this.now()) {
        this.cancelConfirmTap();
        this.setView({
          kind: "error",
          code: "TICKET_EXPIRED",
          message: "Nothing was sent. Preview again for fresh numbers.",
          action: v.kind === "rebalanceTicket" ? "rebalance" : "guard",
        });
      } else this.emit();
    } else if (v.kind === "confirm") {
      if (v.expiresAt <= this.now()) {
        this.cancelConfirmTap();
        this.backToRoot();
      } else this.emit();
    }
  }

  /**
   * Confirming taps are held for a moment: if the host reports the first half
   * of a double tap as a click, the double tap still cancels instead of sending.
   */
  private armConfirmTap(fn: () => void): void {
    if (this.confirmTapTimer) return;
    this.confirmTapTimer = setTimeout(() => {
      this.confirmTapTimer = null;
      fn();
    }, CONFIRM_TAP_DELAY_MS);
  }

  private cancelConfirmTap(): void {
    if (this.confirmTapTimer) clearTimeout(this.confirmTapTimer);
    this.confirmTapTimer = null;
  }

  private clearTransientTimers(): void {
    this.cancelConfirmTap();
    if (this.receiptTimer) clearTimeout(this.receiptTimer);
    this.receiptTimer = null;
  }

  /* ---------- helpers ---------- */

  private async run(kind: BusyKind, fn: (alive: () => boolean) => Promise<void>): Promise<void> {
    const id = ++this.op;
    this.busy = true;
    this.busyKind = kind;
    try {
      await fn(() => this.op === id);
    } finally {
      // An abandoned request must not clear the flag of a newer one.
      if (this.op === id) {
        this.busy = false;
        this.busyKind = null;
      }
    }
  }

  private note(text: string): void {
    if (this.view.kind === "root") this.setView({ ...this.view, note: text });
  }

  private showRoot(): void {
    if (!this.state) return;
    this.setView({ kind: "root", screen: this.root, state: this.state, stale: false });
  }

  private backToRoot(): void {
    if (!this.deps.token.get()) return this.setView({ kind: "unlinked", botUsername: this.botUsername });
    if (this.state) {
      this.showRoot();
      // Numbers may have moved while a sub screen was open.
      void this.poll();
    } else {
      this.setView({ kind: "loading" });
      void this.run("read", () => this.refresh());
    }
  }

  private dropSession(): void {
    this.deps.token.set(null);
    this.state = null;
    this.root = "drift";
    this.clearTransientTimers();
    this.setView({ kind: "unlinked", botUsername: this.botUsername });
  }

  private fail(err: unknown, action: ErrorAction): void {
    const failure: ApiFailure = toFailure(err);
    if (failure.code === "UNAUTHORIZED") return this.dropSession();
    // Only a stale preview is worth re-previewing; everything else goes back.
    const retryable = failure.code === "PRICE_MOVED" || failure.code === "TICKET_EXPIRED";
    const next: ErrorAction =
      failure.code === "NETWORK" && !this.state ? "refresh" : action === "refresh" ? "refresh" : retryable ? action : "back";
    this.setView({ kind: "error", code: failure.code, message: failure.message, action: next });
  }

  private setView(view: View): void {
    this.view = view;
    this.emit();
  }

  private emit(): void {
    for (const l of this.listeners) l(this.view);
  }
}
