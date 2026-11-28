// Number formatting for a glance display: short, fixed shapes, no locale surprises.

function group(intPart: string): string {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function fmtNum(value: number, decimals: number): string {
  if (!Number.isFinite(value)) return "-";
  const neg = value < 0;
  const [i, f] = Math.abs(value).toFixed(decimals).split(".");
  const body = f ? `${group(i)}.${f}` : group(i);
  return neg && Number(body.replace(/,/g, "")) !== 0 ? "-" + body : body;
}

/** "$71,045" for totals, cents only for small amounts. */
export function fmtUsd(value: number): string {
  return "$" + fmtNum(value, Math.abs(value) < 100 ? 2 : 0);
}

/** Prices keep cents below 10,000 ("1,612.10") and drop them above ("58,212"). */
export function fmtPrice(value: number): string {
  return fmtNum(value, Math.abs(value) < 10000 ? 2 : 0);
}

export function fmtPct(value: number, decimals = 1): string {
  return fmtNum(value, decimals) + "%";
}

/** Signed percentage points, e.g. "+33.6" / "-27.7". */
export function fmtSigned(value: number, decimals = 1): string {
  const s = fmtNum(Math.abs(value), decimals);
  if (Number(s.replace(/,/g, "")) === 0) return s;
  return (value < 0 ? "-" : "+") + s;
}

/** Quantity with up to 5 decimals, trailing zeros trimmed but at least 2 kept. */
export function fmtQty(value: number): string {
  if (!Number.isFinite(value)) return "-";
  let s = value.toFixed(5);
  s = s.replace(/0{1,3}$/, "");
  const [i, f] = s.split(".");
  return `${group(i)}.${f}`;
}

/** Base asset of a quote-USDT symbol: "BTCUSDT" -> "BTC". */
export function baseOf(symbol: string): string {
  return symbol.endsWith("USDT") ? symbol.slice(0, -4) : symbol;
}

export function secondsLeft(expiresAt: number, now: number): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 1000));
}
