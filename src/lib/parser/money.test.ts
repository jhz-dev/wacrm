import { describe, expect, it } from "vitest";

import {
  addMinor,
  compareMinor,
  formatCOP,
  formatDecimal,
  mulPercent,
  negateMinor,
  normalizeMoneyString,
  normalizeQuantityString,
  normalizeRateString,
  parseDecimalToMinorUnits,
  parseQuantityToMicros,
  parseRateToScaled,
  subMinor,
} from "./money";

describe("parser/money", () => {
  it("parses decimal strings to integer minor units without floats", () => {
    expect(parseDecimalToMinorUnits("1190.00")).toBe(119000);
    expect(parseDecimalToMinorUnits("1000")).toBe(100000);
    expect(parseDecimalToMinorUnits("0.1")).toBe(10);
    expect(parseDecimalToMinorUnits("-25.50")).toBe(-2550);
    expect(parseDecimalToMinorUnits("1.005")).toBe(101);
    expect(parseDecimalToMinorUnits("1.004")).toBe(100);
    expect(parseDecimalToMinorUnits("abc")).toBeNull();
    expect(parseDecimalToMinorUnits("1,23")).toBeNull();
    expect(parseDecimalToMinorUnits(null)).toBeNull();
  });

  it("parses quantities to micros", () => {
    expect(parseQuantityToMicros("2.5")).toBe(2_500_000);
    expect(parseQuantityToMicros("0.000001")).toBe(1);
    expect(parseQuantityToMicros("x")).toBeNull();
  });

  it("normalizes money/quantity/rate strings", () => {
    expect(normalizeMoneyString("1000")).toBe("1000.00");
    expect(normalizeMoneyString("19.9")).toBe("19.90");
    expect(normalizeMoneyString("bad")).toBeNull();
    expect(normalizeQuantityString("2.500000")).toBe("2.5");
    expect(normalizeQuantityString("1")).toBe("1");
    expect(normalizeRateString("19.00")).toBe("19");
    expect(normalizeRateString("0.1900")).toBe("0.19");
  });

  it("does integer arithmetic helpers", () => {
    expect(addMinor(10, 20)).toBe(30);
    expect(subMinor(30, 20)).toBe(10);
    expect(negateMinor(30)).toBe(-30);
    expect(compareMinor(1, 2)).toBe(-1);
    expect(compareMinor(2, 2)).toBe(0);
    expect(formatDecimal(119000)).toBe("1190.00");
    expect(formatDecimal(-5, 2)).toBe("-0.05");
  });

  it("formats COP with Colombian separators", () => {
    expect(formatCOP(119000)).toBe("$ 1.190,00");
    expect(formatCOP(123456789)).toBe("$ 1.234.567,89");
    expect(formatCOP(-500)).toBe("-$ 5,00");
  });

  it("multiplies by percentages using rounded integers", () => {
    expect(parseRateToScaled("19")).toBe(190000);
    expect(mulPercent(100000, 190000)).toBe(19000);
    expect(mulPercent(60000, 190000)).toBe(11400);
    expect(mulPercent(100000, 0)).toBe(0);
    // 1 cent * 19% = 0.19 cents -> rounds to 0
    expect(mulPercent(1, 190000)).toBe(0);
    // 3 cents * 19% = 0.57 cents -> rounds to 1
    expect(mulPercent(3, 190000)).toBe(1);
  });
});
