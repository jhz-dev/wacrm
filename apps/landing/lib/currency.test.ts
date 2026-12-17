// ============================================================
// formatCop — mismo contrato que en el app (src/lib/currency.ts):
// punto de miles es-CO y SIN espacio entre "$" y el número.
// ============================================================
import { describe, expect, it } from "vitest";

import { formatCop } from "./currency";

describe("formatCop", () => {
  it.each([
    [90_000, "$90.000"],
    [150_000, "$150.000"],
    [200_000, "$200.000"],
    [900_000, "$900.000"],
    [1_500_000, "$1.500.000"],
    [0, "$0"],
  ])("formatea %i como %s", (value, expected) => {
    expect(formatCop(value)).toBe(expected);
  });

  it("valores no numéricos caen a $0 sin lanzar", () => {
    expect(formatCop(Number.NaN)).toBe("$0");
    expect(formatCop(Number.POSITIVE_INFINITY)).toBe("$0");
  });
});
