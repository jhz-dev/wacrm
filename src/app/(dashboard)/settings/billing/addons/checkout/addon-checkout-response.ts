// ============================================================
// normalizeAddonCheckoutResponse — parseo de la respuesta de
// POST /api/billing/addons/checkout. Misma regla que el checkout de
// suscripción: 'approved' solo existe si el body lo declara; body
// inválido/no-JSON → 'error' (nunca aprobado implícito).
// ============================================================

export interface AddonCheckoutResponse {
  status?: string;
  error?: string;
  message?: string;
  threeDsUrl?: string | null;
  purchaseId?: string;
  transactionId?: string;
  purchase?: {
    id?: string;
    status?: string;
    expires_at?: string;
  };
}

export function normalizeAddonCheckoutResponse(
  res: { ok: boolean; status: number },
  payload: unknown,
): AddonCheckoutResponse {
  if (payload === null || typeof payload !== "object") {
    return { status: "error", error: String(res.status) };
  }
  const p = payload as AddonCheckoutResponse;
  const status =
    typeof p.status === "string" && p.status.length > 0 ? p.status : "error";
  return {
    ...p,
    status,
    error: p.error ?? (status === "error" ? String(res.status) : undefined),
  };
}
