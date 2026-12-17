// ============================================================
// normalizeCheckoutResponse — parseo de la respuesta de
// POST /api/billing/checkout (fix M5). Extraído de la página a un
// módulo puro para ser testeable sin DOM.
// ============================================================

export interface CheckoutResponse {
  status?: string;
  error?: string;
  message?: string;
  threeDsUrl?: string | null;
  checkoutSessionId?: string;
  invoice?: { number?: string; periodEnd?: string; billingInterval?: string };
}

export function normalizeCheckoutResponse(
  res: { ok: boolean; status: number },
  payload: unknown,
): CheckoutResponse {
  // FIX M5: body inválido/no-JSON (p.ej. un HTML de proxy con 200) →
  // SIEMPRE 'error'. El viejo `payload?.status ?? (res.ok ? 'approved'
  // : 'error')` fabricaba un cobro aprobado sin cobro real: 'approved'
  // solo existe si el body del server lo declara explícitamente.
  if (payload === null || typeof payload !== "object") {
    return { status: "error", error: String(res.status) };
  }
  const p = payload as CheckoutResponse;
  const status =
    typeof p.status === "string" && p.status.length > 0 ? p.status : "error";
  return {
    ...p,
    status,
    error: p.error ?? (status === "error" ? String(res.status) : undefined),
  };
}
