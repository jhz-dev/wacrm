/**
 * trialBannerModel — qué banner de suscripción ve el dashboard (T5.2).
 *
 * Reglas:
 *  - sin suscripción / active / canceled → null (ningún banner)
 *  - trialing → banner de trial con días restantes (ceil, server-side
 *    desde trial_ends_at; nunca negativo aunque el cron aún no haya
 *    expirado el trial)
 *  - past_due → banner de pago pendiente con CTA a /settings/billing
 *
 * El copy español real del catálogo se verifica con el translator de
 * es.json (molde payments-config.test.tsx): ICU plural incluído.
 */
import { createTranslator } from "next-intl";
import { describe, expect, it } from "vitest";

import esMessages from "../../../messages/es.json";
import type { BillingSubscription } from "./types";
import { trialBannerModel, trialDaysLeft } from "./trial-banner";

const NOW = new Date("2027-01-10T12:00:00Z");

function sub(
  overrides: Partial<BillingSubscription> = {},
): BillingSubscription {
  return {
    id: "sub-1",
    accountId: "acc-1",
    planId: "pro",
    status: "trialing",
    trialEndsAt: "2027-01-13T12:00:00Z",
    currentPeriodStart: "2026-12-29T12:00:00Z",
    currentPeriodEnd: "2027-01-13T12:00:00Z",
    cancelAtPeriodEnd: false,
    paymentProvider: "wompi",
    billingInterval: "monthly",
    seats: 5,
    pendingPlanId: null,
    pendingPlanAt: null,
    plan: {
      id: "pro",
      name: "Pro",
      priceCopMonthly: 150000,
      priceCopYearly: 1650000,
      modules: ["crm_ai"],
      maxAgents: null,
      maxConversationsMo: null,
      maxBroadcastsMo: null,
      aiConversationsMo: 100,
      aiMessagesMo: null,
      aiMaxPerConversation: 10,
      isFree: false,
      allowByok: false,
      allowAiPacks: true,
      includedSeats: 5,
      extraSeatPriceCopMonthly: null,
      extraSeatPriceCopYearly: null,
      trialDays: 20,
    },
    ...overrides,
  };
}

describe("trialDaysLeft", () => {
  it("3 días exactos → 3", () => {
    expect(trialDaysLeft("2027-01-13T12:00:00Z", NOW)).toBe(3);
  });

  it("fracción de día → redondea hacia arriba (2.5 días → 3)", () => {
    expect(trialDaysLeft("2027-01-13T00:00:00Z", NOW)).toBe(3);
  });

  it("menos de 1 día → 1", () => {
    expect(trialDaysLeft("2027-01-10T18:00:00Z", NOW)).toBe(1);
  });

  it("ya venció → 0 (nunca negativo; el cron lo pasa a past_due)", () => {
    expect(trialDaysLeft("2027-01-09T12:00:00Z", NOW)).toBe(0);
  });
});

describe("trialBannerModel", () => {
  it("sin suscripción → null", () => {
    expect(trialBannerModel(null, NOW)).toBeNull();
  });

  it("trialing → banner de trial con N días y nombre del plan", () => {
    expect(trialBannerModel(sub(), NOW)).toEqual({
      kind: "trial",
      daysLeft: 3,
      planName: "Pro",
    });
  });

  it("trialing con plan colgado → usa el planId como nombre", () => {
    const model = trialBannerModel(sub({ plan: null }), NOW);
    expect(model).toEqual({ kind: "trial", daysLeft: 3, planName: "pro" });
  });

  it("trialing sin trial_ends_at (no ocurre, defensivo) → null", () => {
    expect(trialBannerModel(sub({ trialEndsAt: null }), NOW)).toBeNull();
  });

  it("active → null (cliente pagando, cero ruido)", () => {
    expect(
      trialBannerModel(sub({ status: "active", trialEndsAt: null }), NOW),
    ).toBeNull();
  });

  it("canceled → null", () => {
    expect(trialBannerModel(sub({ status: "canceled" }), NOW)).toBeNull();
  });

  it("past_due → banner de pago pendiente", () => {
    expect(trialBannerModel(sub({ status: "past_due" }), NOW)).toEqual({
      kind: "past_due",
      planName: "Pro",
    });
  });
});

describe("copy ES del banner (catálogo real, ICU plural)", () => {
  const t = createTranslator({
    locale: "es",
    messages: esMessages,
    namespace: "Onboarding.trialBanner" as never,
    onError: (err) => {
      throw err;
    },
  }) as unknown as (key: string, values?: Record<string, unknown>) => string;

  it("trial plural: 1 día / N días con el nombre del plan", () => {
    expect(t("trialTitle", { days: 1, plan: "Pro" })).toBe(
      "Te queda 1 día de trial Pro",
    );
    expect(t("trialTitle", { days: 15, plan: "Starter" })).toBe(
      "Te quedan 15 días de trial Starter",
    );
  });

  it("past_due: título y cuerpo en español con CTA", () => {
    expect(t("pastDueTitle")).toContain("pago pendiente");
    expect(t("pastDueBody", { plan: "Pro" })).toContain("Pro");
    expect(t("trialCta").length).toBeGreaterThan(0);
    expect(t("pastDueCta").length).toBeGreaterThan(0);
  });
});
