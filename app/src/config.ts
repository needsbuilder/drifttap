declare const __DEFAULT_API_BASE__: string;

/** Backend base URL. VITE_API_BASE wins; otherwise see vite.config.ts. */
export const API_BASE: string = (
  (import.meta.env.VITE_API_BASE as string | undefined) ||
  (typeof __DEFAULT_API_BASE__ === "string" ? __DEFAULT_API_BASE__ : "http://localhost:3102")
).replace(/\/+$/, "");

export const BOT_USERNAME_FALLBACK = "drifttap_g2_bot";
export const TOKEN_KEY = "drifttap.session";
export const POLL_MS = 10_000;
export const RECEIPT_MS = 6_000;
export const CONFIRM_MS = 10_000;
/** A confirming tap waits this long so a double tap can still cancel it. */
export const CONFIRM_TAP_DELAY_MS = 320;
/**
 * A ticket or confirm screen ignores taps for this long after it appears, so a
 * slow double tap or an impatient second tap cannot confirm something the
 * wearer has not had time to read.
 */
export const CONFIRM_DWELL_MS = 1200;
/** Request timeouts. Writes get longer: the backend may wait on the exchange. */
export const READ_TIMEOUT_MS = 10_000;
export const WRITE_TIMEOUT_MS = 40_000;
