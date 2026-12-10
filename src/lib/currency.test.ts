import { describe, expect, it } from "vitest";
import {
  CURRENCIES,
  DEFAULT_CURRENCY,
  formatCop,
  formatCurrency,
  formatCurrencyShort,
} from "./currency";

describe("formatCurrency", () => {
  it("formats whole amounts with no minor units", () => {
    // Use a non-breaking-space-tolerant check: Intl may insert NBSP.
    const out = formatCurrency(1234, "USD");
    expect(out).toContain("1,234");
    expect(out).not.toContain(".00");
  });

  it("defaults to COP — partrio is Colombia-first (migration 061)", () => {
    expect(DEFAULT_CURRENCY).toBe("COP");
    expect(formatCurrency(90000)).toBe(formatCurrency(90000, "COP"));
    // en-US grouping, same assumption as the "1,234" test above.
    expect(formatCurrency(90000)).toContain("90,000");
  });

  it("falls back to the default when no currency is given", () => {
    expect(formatCurrency(10)).toBe(formatCurrency(10, DEFAULT_CURRENCY));
  });

  it("treats an empty-string currency as the default", () => {
    expect(formatCurrency(10, "")).toBe(formatCurrency(10, DEFAULT_CURRENCY));
  });

  it("coerces non-finite values to 0", () => {
    expect(formatCurrency(Number.NaN, "USD")).toContain("0");
  });

  it("renders a well-formed but unknown ISO code without throwing", () => {
    // Intl is lenient here — it uses the code as the symbol.
    const out = formatCurrency(1234, "ZZZ");
    expect(out).toContain("ZZZ");
    expect(out).toContain("1,234");
  });

  it("never throws on a structurally invalid code (no DB CHECK on deals.currency)", () => {
    for (const bad of ["United States", "US", "USDD", "12", "u$d"]) {
      expect(() => formatCurrency(1234, bad)).not.toThrow();
      expect(formatCurrency(1234, bad)).toContain("1,234");
    }
  });

  it("formats every offered currency without throwing", () => {
    for (const c of CURRENCIES) {
      expect(() => formatCurrency(1000, c.code)).not.toThrow();
    }
  });
});

describe("formatCurrencyShort", () => {
  it("abbreviates millions and thousands with the currency symbol", () => {
    expect(formatCurrencyShort(2_500_000, "USD")).toBe("$2.5M");
    expect(formatCurrencyShort(3_400, "USD")).toBe("$3.4k");
    expect(formatCurrencyShort(900, "USD")).toBe("$900");
  });

  it("uses the matching symbol for non-USD currencies", () => {
    expect(formatCurrencyShort(1_000, "EUR")).toBe("€1.0k");
    expect(formatCurrencyShort(1_000, "INR")).toBe("₹1.0k");
  });

  it("falls back to the code prefix for unknown currencies (no throw)", () => {
    expect(formatCurrencyShort(1_000, "ZZZ")).toBe("ZZZ 1.0k");
  });
});

describe("formatCop", () => {
  it("formats with the Colombian locale regardless of the runtime default", () => {
    // formatCurrency con locale del runtime (en-US) rinde "COP 90,000";
    // la UI pública de partrio debe decir "$90.000" (punto de miles,
    // sin espacio tras el símbolo — uso colombiano).
    expect(formatCop(90_000)).toBe("$90.000");
    expect(formatCop(150_000)).toBe("$150.000");
    expect(formatCop(2_000_000)).toBe("$2.000.000");
  });

  it("keeps whole pesos (no minor units)", () => {
    expect(formatCop(900_000)).not.toContain(",");
    expect(formatCop(90_000)).toBe("$90.000");
  });

  it("coerces non-finite values to $0", () => {
    expect(formatCop(Number.NaN)).toBe("$0");
    expect(formatCop(Number.POSITIVE_INFINITY)).toBe("$0");
  });
});
