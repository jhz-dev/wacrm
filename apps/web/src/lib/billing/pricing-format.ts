// ============================================================
// Helpers puros de formato de precios para la UI de billing.
// Derivan la equivalencia mensual y el ahorro anual desde los
// precios del catálogo (nunca hardcodeados).
// ============================================================

export interface AnnualPricingSummary {
  /** Equivalente mensual aproximado (yearly / 12, redondeado). */
  monthlyEquivalent: number;
  /** Ahorro absoluto frente a 12 meses pagando mensual. */
  annualSavings: number;
}

export function annualPricingSummary(
  monthly: number,
  yearly: number | null | undefined,
): AnnualPricingSummary | null {
  if (
    yearly == null ||
    !Number.isFinite(monthly) ||
    !Number.isFinite(yearly) ||
    monthly < 0 ||
    yearly <= 0
  ) {
    return null;
  }
  return {
    monthlyEquivalent: Math.round(yearly / 12),
    annualSavings: Math.max(monthly * 12 - yearly, 0),
  };
}
