/**
 * Decimal-safe helpers for exchange quantities and prices.
 * Values are held as BigInt "units" with 8 fractional digits (the precision
 * Binance uses for spot), so step rounding never suffers from float noise.
 */

const SCALE = 8;
const ONE = 10n ** BigInt(SCALE);

export type RoundMode = "floor" | "round" | "ceil";

/** Converts a number or decimal string to 8-decimal units, truncating extra digits. */
export function toUnits(value: number | string): bigint {
  let text: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Math.abs(value) >= 1e15) {
      throw new RangeError(`Value out of range: ${value}`);
    }
    // Rounding at 9 digits absorbs binary float noise in both directions
    // (0.1 + 0.2 = 0.30000000000000004, 58139.2 = 58139.199999999997),
    // then the string is truncated to 8 digits.
    text = value.toFixed(9);
  } else {
    text = value.trim();
    if (!/^-?\d+(\.\d+)?$/.test(text)) throw new RangeError(`Not a decimal: ${value}`);
  }
  const negative = text.startsWith("-");
  if (negative) text = text.slice(1);
  const [whole = "0", frac = ""] = text.split(".");
  const fracPadded = (frac + "0".repeat(SCALE)).slice(0, SCALE);
  const units = BigInt(whole) * ONE + BigInt(fracPadded);
  return negative ? -units : units;
}

/** Formats units as a plain decimal string without trailing zeros or exponent. */
export function fromUnits(units: bigint): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const whole = abs / ONE;
  const frac = (abs % ONE).toString().padStart(SCALE, "0").replace(/0+$/, "");
  const body = frac.length > 0 ? `${whole}.${frac}` : `${whole}`;
  return negative && abs !== 0n ? `-${body}` : body;
}

/** Rounds a non-negative value to a multiple of `step`. A zero step means "no step". */
export function roundToStep(value: number | string, step: string, mode: RoundMode = "floor"): string {
  const units = toUnits(value);
  const stepUnits = toUnits(step);
  if (stepUnits <= 0n) return fromUnits(units);
  const remainder = units % stepUnits;
  let result = units - remainder;
  if (remainder !== 0n) {
    if (mode === "ceil") result += stepUnits;
    else if (mode === "round" && remainder * 2n >= stepUnits) result += stepUnits;
  }
  return fromUnits(result);
}

/** Rounds DOWN to a multiple of `step`. */
export function floorToStep(value: number | string, step: string): string {
  return roundToStep(value, step, "floor");
}

/** Rounds a number to `dp` decimals for display fields. */
export function round(value: number, dp: number): number {
  const factor = 10 ** dp;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}
