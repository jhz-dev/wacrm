// ============================================================
// dian/provider/totals.ts — provider-facing totals shape.
// Kept separate to avoid circular imports between provider types
// and the tax calculator.
// ============================================================

export interface DianInvoiceTotals {
  subtotalCents: number;
  discountsCents: number;
  ivaCents: number;
  incCents: number;
  icaCents: number;
  taxTotalCents: number;
  withholdingIncomeCents: number;
  withholdingIvaCents: number;
  withholdingIcaCents: number;
  withholdingTotalCents: number;
  totalCents: number;
}
