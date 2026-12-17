// ============================================================
// trialBannerModel — el banner de suscripción del dashboard (T5.2).
//
// Modelo PURO (sin fetch): el componente server
// (components/billing/trial-banner.tsx) resuelve la suscripción con
// getCurrentSubscription y lo llama con `now` del servidor. Los días
// restantes se calculan SIEMPRE server-side desde trial_ends_at —
// el cliente no decide copy ni cuentas.
//
// Reglas:
//  - null / active / canceled → sin banner (cliente al día: cero ruido)
//  - trialing → "Te quedan N días de trial <plan>" + CTA suscribirse
//  - past_due → banner de pago pendiente + CTA a facturación
// ============================================================

import type { BillingSubscription } from "./types";

export type TrialBannerModel =
  | { kind: "trial"; daysLeft: number; planName: string }
  | { kind: "past_due"; planName: string };

const DAY_MS = 86_400_000;

/** Días calendario restantes (ceil) hasta trial_ends_at; nunca negativo.
 *  Compartido por el banner y por los avisos D-3/D-1 del cron
 *  (renewals.ts) para que ambos hablen de los mismos "días". */
export function trialDaysLeft(trialEndsAt: string | Date, now: Date): number {
  const end =
    typeof trialEndsAt === "string" ? new Date(trialEndsAt) : trialEndsAt;
  const diff = end.getTime() - now.getTime();
  if (Number.isNaN(diff)) return 0;
  return Math.max(0, Math.ceil(diff / DAY_MS));
}

function planName(sub: BillingSubscription): string {
  return sub.plan?.name ?? sub.planId;
}

export function trialBannerModel(
  sub: BillingSubscription | null,
  now: Date,
): TrialBannerModel | null {
  if (!sub) return null;
  switch (sub.status) {
    case "trialing":
      if (!sub.trialEndsAt) return null; // defensivo: fila sin trial
      return {
        kind: "trial",
        daysLeft: trialDaysLeft(sub.trialEndsAt, now),
        planName: planName(sub),
      };
    case "past_due":
      return { kind: "past_due", planName: planName(sub) };
    default:
      // active / canceled → nada.
      return null;
  }
}
