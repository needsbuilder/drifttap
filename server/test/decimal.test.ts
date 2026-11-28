import { describe, expect, it } from "vitest";
import { floorToStep, fromUnits, round, roundToStep, toUnits } from "../src/decimal.ts";

describe("decimal", () => {
  it("converts to and from 8-decimal units", () => {
    expect(toUnits("1.5")).toBe(150000000n);
    expect(toUnits("0.00001000")).toBe(1000n);
    expect(fromUnits(150000000n)).toBe("1.5");
    expect(fromUnits(1000n)).toBe("0.00001");
    expect(fromUnits(0n)).toBe("0");
    expect(fromUnits(-250000000n)).toBe("-2.5");
  });

  it("rejects junk", () => {
    expect(() => toUnits("abc")).toThrow();
    expect(() => toUnits(Number.NaN)).toThrow();
    expect(() => toUnits(Number.POSITIVE_INFINITY)).toThrow();
  });

  it("floors to the step without float noise", () => {
    expect(floorToStep(0.1 + 0.2, "0.1")).toBe("0.3");
    expect(floorToStep(0.7 + 0.1, "0.1")).toBe("0.8"); // 0.7999999999999999 in binary
    expect(floorToStep(58139.2, "0.01")).toBe("58139.2"); // 58139.199999999997 in binary
    expect(floorToStep(1.1 * 3, "0.1")).toBe("3.3");
    expect(floorToStep(2000 / 59404, "0.00001000")).toBe("0.03366");
    expect(floorToStep(0.000339999, "0.00001000")).toBe("0.00033");
    expect(floorToStep("0.12345678", "0.00010000")).toBe("0.1234");
  });

  it("never rounds up when flooring", () => {
    expect(floorToStep(0.99999, "0.0001")).toBe("0.9999");
    expect(floorToStep(0.00000999, "0.00001")).toBe("0");
  });

  it("treats a zero step as no step", () => {
    expect(floorToStep(1.23456789, "0.00000000")).toBe("1.23456789");
  });

  it("supports round and ceil", () => {
    expect(roundToStep(61780.166, "0.01", "round")).toBe("61780.17");
    expect(roundToStep(61780.164, "0.01", "round")).toBe("61780.16");
    expect(roundToStep(1.001, "0.01", "ceil")).toBe("1.01");
    expect(roundToStep(1.0, "0.01", "ceil")).toBe("1");
  });

  it("never prints exponent notation", () => {
    expect(floorToStep(0.00000012, "0.00000001")).toBe("0.00000012");
  });

  it("rounds display numbers", () => {
    expect(round(1.005, 2)).toBe(1.01);
    expect(round(33.6249, 2)).toBe(33.62);
  });
});
