/**
 * Background watcher: samples drift for every linked user and alerts through
 * Telegram, even when the glasses app is closed. Alerts fire once per crossing
 * and re-arm only after the condition clears.
 */
import type { StateResponse } from "../../shared/api.ts";
import type { Core } from "./core.ts";
import { fmtNum, fmtUsd } from "./core.ts";
import { log } from "./env.ts";
import { toAppError } from "./errors.ts";
import type { UserRecord } from "./store.ts";

export const WATCH_INTERVAL_MS = 60_000;
/** Drift must fall this far below the threshold before the alert re-arms. */
export const REARM_MARGIN_PTS = 0.5;

export interface AlertState {
  driftAbove: boolean;
  unprotected: string[];
}

export interface AlertDecision {
  next: AlertState;
  driftAlert: boolean;
  /** Assets that became unprotected since the last check. */
  newUnprotected: string[];
}

/** Pure de-duplication rule for the watcher. */
export function decideAlerts(
  previous: AlertState,
  current: { maxDriftPct: number; thresholdPct: number; unprotected: string[] },
): AlertDecision {
  const above = current.maxDriftPct > current.thresholdPct;
  // Hysteresis: once alerted, stay "above" until drift is clearly back inside
  // the band, so a value hovering at the threshold does not alert every minute.
  const stillAbove = previous.driftAbove && current.maxDriftPct > current.thresholdPct - REARM_MARGIN_PTS;
  const known = new Set(previous.unprotected);
  return {
    next: { driftAbove: above || stillAbove, unprotected: [...current.unprotected] },
    driftAlert: above && !previous.driftAbove,
    newUnprotected: current.unprotected.filter((asset) => !known.has(asset)),
  };
}

export function renderAlerts(state: StateResponse, decision: AlertDecision): string | null {
  const lines: string[] = [];
  if (decision.driftAlert) {
    const worst = [...state.portfolio.assets].sort((a, b) => Math.abs(b.driftPct) - Math.abs(a.driftPct))[0];
    lines.push(
      `<b>Drift alert</b>: max drift ${state.portfolio.maxDriftPct.toFixed(1)} pts is above your ${state.settings.driftThresholdPct} pt band.`,
    );
    if (worst) {
      lines.push(`${worst.asset} is at ${worst.weightPct.toFixed(1)}% vs target ${worst.targetPct}%.`);
    }
  }
  for (const asset of decision.newUnprotected) {
    const position = state.guard.positions.find((p) => p.asset === asset);
    if (!position) continue;
    lines.push(
      `<b>Unprotected position</b>: ${fmtNum(position.unprotectedQty)} ${asset} (${fmtUsd(position.unprotectedUsd)}) has no open OCO.`,
    );
  }
  return lines.length > 0 ? lines.join("\n") : null;
}

export class Watcher {
  readonly #core: Core;
  /** Resolves true when the alert was delivered. */
  readonly #notify: (user: UserRecord, html: string) => Promise<boolean>;
  #timer: NodeJS.Timeout | null = null;
  #busy = false;

  constructor(core: Core, notify: (user: UserRecord, html: string) => Promise<boolean>) {
    this.#core = core;
    this.#notify = notify;
  }

  start(intervalMs = WATCH_INTERVAL_MS): void {
    this.#timer = setInterval(() => void this.tick(), intervalMs);
    // First pass shortly after boot so a fresh server has a sample right away.
    setTimeout(() => void this.tick(), 3000).unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  async tick(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      for (const user of this.#core.store.listUsers()) {
        await this.#check(user).catch((error) => {
          log("watcher", `user ${user.id}: ${toAppError(error).code}`);
        });
      }
    } finally {
      this.#busy = false;
    }
  }

  async #check(user: UserRecord): Promise<void> {
    const snap = await this.#core.snapshot(user);
    const store = this.#core.store;
    store.addDriftSample(user.id, snap.portfolio.maxDriftPct);
    const fresh = store.getUser(user.id);
    if (!fresh) return;
    const decision = decideAlerts(fresh.alert, {
      maxDriftPct: snap.portfolio.maxDriftPct,
      thresholdPct: fresh.settings.driftThresholdPct,
      unprotected: snap.positions.filter((p) => !p.protected).map((p) => p.asset),
    });
    const html = renderAlerts(this.#core.toState(fresh, snap), decision);
    // The crossing counts as alerted only once the message is delivered, so a
    // failed send is retried on the next pass instead of being lost.
    const delivered = html ? await this.#notify(fresh, html).catch(() => false) : true;
    if (!delivered) {
      log("watcher", `user ${user.id}: alert not delivered, will retry`);
      return;
    }
    store.updateUser(user.id, (u) => {
      u.alert = decision.next;
    });
  }
}
