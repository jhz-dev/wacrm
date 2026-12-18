// ============================================================
// /api/billing/cron — corrida diaria del ciclo de vida de las
// suscripciones (T3A.4): trials vencidos, renovaciones 3RI,
// dunning días 1/3/5 (D9) y cancelaciones programadas.
//
// Por qué es OBLIGATORIO: Wompi no cobra solo las fuentes
// tokenizadas — cada cargo recurrente lo inicia el comercio con
// POST /transactions + payment_source_id (protocolo 3RI, sin el
// cliente). Hallazgo verificado en docs.wompi.co (§1 del plan).
//
// Seguridad: patrón de los crons del repo (automations/flows) —
// header `x-cron-secret` comparado con `BILLING_CRON_SECRET` (fallback
// `AUTOMATION_CRON_SECRET`) vía timingSafeEqual. D6: el pinger externo
// se define al planear el deploy; el runbook (T6.4) documenta la
// invocación manual, que es segura porque la corrida es idempotente
// (ver renewals.ts).
//
// Sin pasarela configurada la corrida NO se cae: expira trials y
// procesa cancelaciones (gateway null → los cobros se omiten).
// ============================================================

import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/billing/admin-client";
import { getPaymentGateway } from "@/lib/billing/gateway";
import { runDailyBilling, type RenewalReport } from "@/lib/billing/renewals";
import { WompiNotConfiguredError } from "@/lib/wompi/client";
import type { PaymentGateway } from "@/lib/billing/gateway";

// La corrida cobra suscripciones vencidas una por una contra la
// pasarela; con volumen, el default del runtime puede quedar corto.
export const maxDuration = 60;

export async function GET(request: Request) {
  const expected =
    process.env.BILLING_CRON_SECRET?.trim() ||
    process.env.AUTOMATION_CRON_SECRET?.trim() ||
    null;
  if (!expected) {
    return NextResponse.json({ error: "cron not configured" }, { status: 503 });
  }
  const supplied = request.headers.get("x-cron-secret") ?? "";
  const suppliedBuf = Buffer.from(supplied);
  const expectedBuf = Buffer.from(expected);
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let gateway: PaymentGateway | null = null;
  try {
    gateway = getPaymentGateway();
  } catch (err) {
    if (!(err instanceof WompiNotConfiguredError)) {
      console.error("[billing cron] error inesperado de pasarela:", err);
      return NextResponse.json({ error: "gateway error" }, { status: 500 });
    }
    console.warn(
      "[billing cron] pasarela no configurada — solo trials vencidos y cancelaciones",
    );
  }

  try {
    const report: RenewalReport = await runDailyBilling(
      supabaseAdmin(),
      gateway,
    );
    return NextResponse.json(report);
  } catch (err) {
    console.error("[billing cron] la corrida falló:", err);
    return NextResponse.json({ error: "internal error" }, { status: 500 });
  }
}
