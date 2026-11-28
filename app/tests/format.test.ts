import { describe, expect, it } from "vitest";
import { baseOf, fmtNum, fmtPct, fmtPrice, fmtQty, fmtSigned, fmtUsd, secondsLeft } from "../src/format";

describe("format", () => {
  it("groups thousands", () => {
    expect(fmtNum(1234567.891, 2)).toBe("1,234,567.89");
    expect(fmtNum(-0.01, 1)).toBe("0.0");
    expect(fmtNum(NaN, 1)).toBe("-");
  });
  it("formats money, prices and percentages for a glance", () => {
    expect(fmtUsd(71045)).toBe("$71,045");
    expect(fmtUsd(1999.54)).toBe("$2,000");
    expect(fmtUsd(12.5)).toBe("$12.50");
    expect(fmtPrice(58212)).toBe("58,212");
    expect(fmtPrice(1612.1)).toBe("1,612.10");
    expect(fmtPct(83.61)).toBe("83.6%");
    expect(fmtPct(50, 0)).toBe("50%");
    expect(fmtSigned(33.61)).toBe("+33.6");
    expect(fmtSigned(-27.68)).toBe("-27.7");
    expect(fmtSigned(0.01)).toBe("0.0");
  });
  it("trims quantities but keeps at least two decimals", () => {
    expect(fmtQty(0.03367)).toBe("0.03367");
    expect(fmtQty(1.2158)).toBe("1.2158");
    expect(fmtQty(1)).toBe("1.00");
    expect(fmtQty(10000)).toBe("10,000.00");
  });
  it("derives the base asset and the countdown", () => {
    expect(baseOf("BTCUSDT")).toBe("BTC");
    expect(secondsLeft(30_000, 500)).toBe(30);
    expect(secondsLeft(30_000, 29_001)).toBe(1);
    expect(secondsLeft(30_000, 31_000)).toBe(0);
  });
});
