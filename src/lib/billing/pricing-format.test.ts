import { describe, expect, it } from "vitest";

import { annualPricingSummary } from "./pricing-format";

describe("annualPricingSummary", () => {
  it("deriva equivalente mensual redondeado y ahorro anual", () => {
    expect(annualPricingSummary(90_000, 990_000)).toEqual({
      monthlyEquivalent: 82_500,
      annualSavings: 90_000,
    });
    expect(annualPricingSummary(150_000, 1_650_000)).toEqual({
      monthlyEquivalent: 137_500,
      annualSavings: 150_000,
    });
    expect(annualPricingSummary(249_000, 2_739_000)).toEqual({
      monthlyEquivalent: 228_250,
      annualSavings: 249_000,
    });
    expect(annualPricingSummary(69_000, 759_000)).toEqual({
      monthlyEquivalent: 63_250,
      annualSavings: 69_000,
    });
  });

  it("redondea cuando yearly/12 no es entero y nunca da ahorro negativo", () => {
    expect(annualPricingSummary(10_000, 110_000)).toEqual({
      monthlyEquivalent: 9_167,
      annualSavings: 10_000,
    });
    expect(annualPricingSummary(100_000, 1_500_000)).toEqual({
      monthlyEquivalent: 125_000,
      annualSavings: 0,
    });
  });

  it("devuelve null sin precio anual válido", () => {
    expect(annualPricingSummary(90_000, null)).toBeNull();
    expect(annualPricingSummary(90_000, undefined)).toBeNull();
    expect(annualPricingSummary(90_000, 0)).toBeNull();
  });
});
