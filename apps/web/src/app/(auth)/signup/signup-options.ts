// ============================================================
// buildSignupOptions — options del signUp de /signup (fix F6).
// Extraído de la página (estaba inline en handleSignup) para ser
// testeable sin DOM ni Supabase.
// ============================================================

import { isPlanId, type BillingInterval, type PlanId } from "@/lib/billing/types";

export interface SignupOptionsInput {
  fullName: string;
  /** Token de invitación desde /join/<token> (?invite=); null si no hay. */
  inviteToken: string | null;
  /** Tier elegido (D3). Solo viaja en signups SIN invitación. */
  plan: PlanId;
  /** Ciclo de facturación elegido en /pricing (?interval=). */
  interval?: BillingInterval;
  /** window.location.origin — el redirect siempre vuelve a nuestro dominio. */
  origin: string;
  /** Locale actual de next-intl — el Send Email Hook lo lee de user_metadata. */
  locale?: string;
}

/** Query `?plan=` → PlanId válido; default Free para ausentes/inválidos. */
export function parseSignupPlan(raw: string | null | undefined): PlanId {
  return isPlanId(raw) ? raw : "free";
}

/** Query `?interval=` → solo 'yearly' activa anual; default monthly. */
export function parseSignupInterval(
  raw: string | null | undefined,
): BillingInterval {
  return raw === "yearly" ? "yearly" : "monthly";
}

export function buildSignupOptions(input: SignupOptionsInput): {
  data: Record<string, unknown>;
  emailRedirectTo: string;
} {
  // Siempre nombramos nuestro propio origen como destino del link de
  // confirmación (issue #595): sin él, Supabase cae al Site URL — en un
  // proyecto recién creado, http://localhost:3000 — y el link aterrizaba
  // en `/` con un ?code= sin intercambiar. /auth/callback canjea el
  // link por sesión y redirige a `next` (issue #592). El origen debe
  // estar permitido en Authentication → URL Configuration → Redirect
  // URLs; ver docs/auth-emails.md.
  // T5.2: el signup sin invitación aterriza en el wizard de
  // onboarding (/onboarding), no directo al dashboard — el criterio
  // de aceptación #1 del Scope arranca en "registro → trial →
  // conectar WhatsApp → conectar Wompi → vertical".
  const next = input.inviteToken
    ? `/join/${encodeURIComponent(input.inviteToken)}`
    : "/onboarding";

  const locale = input.locale?.trim() || "es";

  return {
    data: {
      full_name: input.fullName,
      locale,
      // El tier solo viaja en signups SIN invitación. Un signup
      // invitado crea una cuenta personal transitoria que
      // `redeem_invitation` borra al canjear; si esa cuenta tuviera un
      // trial abierto, el data-guard de redeem (que desde 061 incluye
      // `subscriptions`) bloquearía el canje para siempre. El invitado
      // hereda el plan del invitador. La metadata inválida cae seguro:
      // valida el trigger `on_auth_user_created_trial` (062) en la DB.
      ...(input.inviteToken
        ? {}
        : {
            plan: input.plan,
            // billing_interval es metadata informativa para planes pagos;
            // el trigger actual la ignora y el checkout elige el ciclo.
            ...(input.plan !== "free"
              ? { billing_interval: input.interval ?? "monthly" }
              : {}),
          }),
    },
    emailRedirectTo: `${input.origin}/auth/callback?next=${encodeURIComponent(next)}`,
  };
}
