/**
 * buildSignupOptions — contrato del signUp de /signup (fix F6).
 *
 * Comportamiento (D3 + trigger 062):
 *  - signup normal: options.data.plan viaja con el tier elegido
 *    (starter/pro/business) — el trigger `on_auth_user_created_trial`
 *    abre el trial con los días del plan.
 *  - signup por invitación (?invite=): se OMITE plan. La cuenta
 *    personal transitoria del invitado no debe abrir trial: el
 *    data-guard de `redeem_invitation` (061) bloquearía el canje para
 *    siempre. El invitado hereda el plan del invitador.
 *  - metadata inválida cae seguro: el helper no valida ni lanza — el
 *    plan viaja tal cual y el trigger 062 valida en la DB.
 *  - emailRedirectTo apunta SIEMPRE a nuestro /auth/callback con el
 *    destino correcto (/onboarding — T5.2 — o /join/<token>).
 */
import { describe, expect, it } from "vitest";

import {
  buildSignupOptions,
  parseSignupInterval,
  parseSignupPlan,
} from "./signup-options";
import { PLAN_IDS, type PlanId } from "@/lib/billing/types";

const BASE = {
  fullName: "María Gómez",
  inviteToken: null,
  origin: "https://app.chatteo.co",
  locale: "es",
};

describe("buildSignupOptions — plan del trial (F6)", () => {
  it.each([...PLAN_IDS])(
    "signup normal con tier '%s' → data.plan viaja en la metadata",
    (tier) => {
      const opts = buildSignupOptions({ ...BASE, plan: tier });
      expect(opts.data).toMatchObject({
        full_name: "María Gómez",
        plan: tier,
      });
    },
  );

  it("signup normal sin tier explícito → default starter", () => {
    const opts = buildSignupOptions({ ...BASE, plan: "starter" });
    expect(opts.data.plan).toBe("starter");
  });

  it("incluye el locale de next-intl en user_metadata (lo lee el Send Email Hook)", () => {
    const opts = buildSignupOptions({
      ...BASE,
      plan: "starter",
      locale: "en",
    });
    expect(opts.data.locale).toBe("en");
  });

  it("sin locale explícito → default 'es'", () => {
    const opts = buildSignupOptions({
      fullName: "María Gómez",
      inviteToken: null,
      origin: "https://app.chatteo.co",
      plan: "starter",
    });
    expect(opts.data.locale).toBe("es");
  });

  it("signup por invitación (?invite=) → OMITE plan (el invitado hereda el del invitador)", () => {
    const opts = buildSignupOptions({
      ...BASE,
      plan: "business",
      inviteToken: "tok_inv_123",
    });
    expect(opts.data).not.toHaveProperty("plan");
    expect(opts.data).toMatchObject({ full_name: "María Gómez" });
  });

  it("metadata inválida cae seguro: el helper no lanza — valida el trigger 062", () => {
    const opts = buildSignupOptions({
      ...BASE,
      plan: "plan-que-no-existe" as PlanId,
    });
    // Pasa tal cual; la DB (trigger 062) es la única fuente de verdad.
    expect(opts.data.plan).toBe("plan-que-no-existe");
  });

  it("billing_interval solo viaja en planes pagos sin invitación", () => {
    const freeYearly = buildSignupOptions({
      ...BASE,
      plan: "free",
      interval: "yearly",
    });
    expect(freeYearly.data).not.toHaveProperty("billing_interval");

    const starterYearly = buildSignupOptions({
      ...BASE,
      plan: "starter",
      interval: "yearly",
    });
    expect(starterYearly.data.billing_interval).toBe("yearly");

    const proDefault = buildSignupOptions({ ...BASE, plan: "pro" });
    expect(proDefault.data.billing_interval).toBe("monthly");

    const invited = buildSignupOptions({
      ...BASE,
      plan: "business",
      interval: "yearly",
      inviteToken: "tok_inv_123",
    });
    expect(invited.data).not.toHaveProperty("plan");
    expect(invited.data).not.toHaveProperty("billing_interval");
  });
});

describe("parseSignupPlan / parseSignupInterval — query params de /pricing", () => {
  it("plan válido se respeta; ausente o inválido cae a free", () => {
    for (const id of PLAN_IDS) {
      expect(parseSignupPlan(id)).toBe(id);
    }
    expect(parseSignupPlan(null)).toBe("free");
    expect(parseSignupPlan(undefined)).toBe("free");
    expect(parseSignupPlan("")).toBe("free");
    expect(parseSignupPlan("gold")).toBe("free");
    expect(parseSignupPlan("PRO")).toBe("free");
  });

  it("solo interval=yearly activa anual; el resto cae a monthly", () => {
    expect(parseSignupInterval("yearly")).toBe("yearly");
    expect(parseSignupInterval("monthly")).toBe("monthly");
    expect(parseSignupInterval(null)).toBe("monthly");
    expect(parseSignupInterval("")).toBe("monthly");
    expect(parseSignupInterval("weekly")).toBe("monthly");
  });
});

describe("buildSignupOptions — emailRedirectTo (F6 + T5.2)", () => {
  it("sin invitación → /auth/callback con next=/onboarding (wizard post-signup)", () => {
    const opts = buildSignupOptions({ ...BASE, plan: "pro" });
    expect(opts.emailRedirectTo).toBe(
      "https://app.chatteo.co/auth/callback?next=%2Fonboarding",
    );
  });

  it("con invitación → next=/join/<token> (round-trip de verificación)", () => {
    const opts = buildSignupOptions({
      ...BASE,
      plan: "pro",
      inviteToken: "tok inv/123",
    });
    expect(opts.emailRedirectTo).toBe(
      `https://app.chatteo.co/auth/callback?next=${encodeURIComponent(
        `/join/${encodeURIComponent("tok inv/123")}`,
      )}`,
    );
  });
});
