import { describe, expect, it } from "vitest";

import {
  addCents,
  calcTaxCents,
  centsToDecimalString,
  formatCOP,
  kcalcTaxCents,
  mulPriceQtyCents,
  parseDecimalToCents,
  parseQuantityToMicros,
  rateBpFromPercent,
  roundHalfUpDiv,
  sumCents,
} from "./money";
import { DianError } from "./types";

describe("dian/money — integer cents arithmetic", () => {
  it("parses quantities and decimal money without floats", () => {
    expect(parseQuantityToMicros("2.5")).toBe(2_500_000);
    expect(parseQuantityToMicros("0.333333")).toBe(333_333);
    expect(parseQuantityToMicros("0.0000005")).toBe(1);
    expect(parseQuantityToMicros("abc")).toBeNull();
    expect(parseDecimalToCents("1234.565")).toBe(123_457);
    expect(parseDecimalToCents("0.005")).toBe(1);
    expect(parseDecimalToCents("-1")).toBe(-100);
    expect(rateBpFromPercent("19")).toBe(1900);
    expect(rateBpFromPercent("5.5")).toBe(550);
    expect(rateBpFromPercent("101")).toBeNull();
    expect(rateBpFromPercent("")).toBeNull();
  });

  it("rounds half-up (away from zero) deterministically", () => {
    expect(roundHalfUpDiv(BigInt(5), BigInt(2))).toBe(BigInt(3));
    expect(roundHalfUpDiv(BigInt(-5), BigInt(2))).toBe(BigInt(-3));
    expect(roundHalfUpDiv(BigInt(4), BigInt(3))).toBe(BigInt(1));
    expect(mulPriceQtyCents(333, 1_500_000)).toBe(500);
    expect(mulPriceQtyCents(101, 1_500_000)).toBe(152);
    expect(mulPriceQtyCents(0, 1_000_000)).toBe(0);
    expect(mulPriceQtyCents(-1, 1_000_000)).toBeNull();
    expect(mulPriceQtyCents(100, 0)).toBeNull();
    expect(calcTaxCents(10_000, 1900)).toBe(1900);
    expect(calcTaxCents(50, 100)).toBe(1);
    expect(kcalcTaxCents(333, 1900)).toBe(63);
    expect(calcTaxCents(10_000, 10_001)).toBeNull();
    expect(calcTaxCents(-1, 1900)).toBeNull();
  });

  it("formats COP and decimal strings", () => {
    expect(centsToDecimalString(123_456)).toBe("1234.56");
    expect(centsToDecimalString(0)).toBe("0.00");
    expect(formatCOP(123_456)).toBe("$ 1.234,56");
    expect(formatCOP(100_000_000)).toBe("$ 1.000.000,00");
    expect(() => formatCOP(-1)).toThrow(DianError);
  });

  it("sums safe integer cents and rejects invalid amounts", () => {
    expect(sumCents([100, 200, 300])).toBe(600);
    expect(addCents(1, 2)).toBe(3);
    expect(() => sumCents([1, -1])).toThrow(DianError);
    expect(() => sumCents([1.5])).toThrow(DianError);
    expect(() => sumCents([Number.MAX_SAFE_INTEGER, 1])).toThrow(DianError);
  });
});
