// Phone-side settings page (the WebView the user sees inside the Even app).
// Plain DOM: pairing form, connected summary, unlink.

import type { StateResponse } from "../../../shared/api";
import { ApiFailure, toFailure, type Api } from "../api";
import { fmtNum, fmtUsd } from "../format";
import type { Store } from "../store";

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const PAIR_ERRORS: Partial<Record<ApiFailure["code"], string>> = {
  PAIR_CODE_INVALID: "That code is not valid or has expired. Send /start to the bot for a new one.",
  BINANCE_KEY_INVALID: "Binance Spot Testnet rejected this key. Check that it is a testnet.binance.vision key.",
  NETWORK: "Cannot reach the DriftTap backend. Check the connection and try again.",
};

/** Pure text for the connected summary rows, exported for tests. */
export function settingsSummary(state: StateResponse): { targets: string; guard: string; cap: string; band: string; total: string } {
  const s = state.settings;
  return {
    targets: Object.entries(s.targets)
      .map(([asset, pct]) => `${asset} ${fmtNum(pct, 0)}%`)
      .join(" / "),
    guard: `Stop -${fmtNum(s.guard.stopPct, 1)}% / Take +${fmtNum(s.guard.takePct, 1)}%`,
    cap: `${fmtUsd(s.capUsd)} per order`,
    band: `${fmtNum(s.driftThresholdPct, 1)} percentage points`,
    total: fmtUsd(state.portfolio.totalUsd),
  };
}

export function mountPhonePage(store: Store, api: Api): void {
  const setup = $("setup");
  const linked = $("linked");
  const code = $<HTMLInputElement>("code");
  const apiKey = $<HTMLInputElement>("api-key");
  const apiSecret = $<HTMLInputElement>("api-secret");
  const connect = $<HTMLButtonElement>("connect");
  const unlink = $<HTMLButtonElement>("unlink");
  const status = $("status");
  const retry = $<HTMLButtonElement>("retry");
  const statusUnlink = $<HTMLButtonElement>("status-unlink");
  const error = $("form-error");

  const showError = (text: string | null) => {
    error.hidden = !text;
    error.textContent = text ?? "";
  };

  code.addEventListener("input", () => {
    code.value = code.value.replace(/\D/g, "").slice(0, 6);
  });

  connect.addEventListener("click", async () => {
    showError(null);
    const body = { code: code.value.trim(), apiKey: apiKey.value.trim(), apiSecret: apiSecret.value.trim() };
    if (!/^\d{6}$/.test(body.code)) return showError("Enter the 6-digit code from the bot.");
    if (!body.apiKey || !body.apiSecret) return showError("Paste both the testnet API key and the secret.");
    connect.disabled = true;
    connect.textContent = "Connecting...";
    try {
      const res = await api.pair(body);
      // The key and secret now live on the backend only: wipe them from the page.
      apiKey.value = "";
      apiSecret.value = "";
      code.value = "";
      await store.linked(res.token);
    } catch (err) {
      const failure = toFailure(err);
      showError(PAIR_ERRORS[failure.code] ?? failure.message);
    } finally {
      connect.disabled = false;
      connect.textContent = "Connect";
    }
  });

  for (const button of [unlink, statusUnlink]) {
    button.addEventListener("click", async () => {
      button.disabled = true;
      await store.unlink();
      button.disabled = false;
    });
  }
  retry.addEventListener("click", () => store.retry());

  const render = () => {
    const isUnlinked = store.view.kind === "unlinked";
    const state = store.state;
    setup.hidden = !isUnlinked;
    linked.hidden = isUnlinked || !state;
    // Linked but nothing loaded yet (or the first load failed): say so and
    // offer a way out instead of an empty page.
    const view = store.view;
    status.hidden = isUnlinked || Boolean(state);
    if (!status.hidden) {
      const failed = view.kind === "error";
      $("status-title").textContent = failed ? "Cannot load your account" : "Connecting...";
      $("status-text").textContent = failed ? view.message : "Reading balances from the DriftTap backend.";
      retry.hidden = !failed;
      statusUnlink.hidden = !failed;
    }
    for (const id of ["bot-link", "bot-link-2"]) {
      const a = $<HTMLAnchorElement>(id);
      a.href = `https://t.me/${store.botUsername}`;
      a.textContent = id === "bot-link" ? `t.me/${store.botUsername}` : `@${store.botUsername}`;
    }
    if (!state) return;
    const tg = state.telegram;
    $("tg-user").textContent = tg.username ? `@${tg.username}` : (tg.firstName ?? "Linked");
    const summary = settingsSummary(state);
    $("targets").textContent = summary.targets;
    $("guard").textContent = summary.guard;
    $("cap").textContent = summary.cap;
    $("band").textContent = summary.band;
    $("total").textContent = summary.total;
  };

  store.subscribe(render);
  render();
}
