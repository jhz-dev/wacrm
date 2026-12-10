// ============================================================
// /api/billing/subscription
//
//   GET — suscripción viva de la cuenta del caller (o null).
//
// Sin mínimo de rol (RLS de 061 permite leerla a cualquier
// miembro). La resuelve el núcleo `getCurrentSubscription` con el
// service role: fail-closed — ante error de DB devuelve null, y
// el cliente de gating (`<RequireModule>`) niega con esa señal.
// `subscription: null` es un estado legítimo (cuentas legacy
// anteriores a Fase 1), no un error.
// ============================================================

import { NextResponse } from "next/server";

import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { getCurrentSubscription } from "@/lib/billing/subscription";

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const subscription = await getCurrentSubscription(ctx.accountId);
    return NextResponse.json({ subscription });
  } catch (err) {
    return toErrorResponse(err);
  }
}
