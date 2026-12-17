import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";

import esMessages from "../../../messages/es.json";
import { BillingSubscriptionCard } from "./subscription-card";
import type { SubscriptionPayload } from "./types";
import type { SubscriptionStatus } from "@/lib/billing/types";

const copy = esMessages.Billing.settings;

function subscription(
  status: SubscriptionStatus,
  overrides: Partial<SubscriptionPayload> = {},
): SubscriptionPayload {
  return {
    id: "sub-1",
    accountId: "acc-1",
    planId: "pro",
    status,
    trialEndsAt: null,
    currentPeriodStart: "2026-12-01T00:00:00.000Z",
    currentPeriodEnd: "2026-12-31T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    paymentProvider: "wompi",
    plan: null,
    ...overrides,
  };
}

function render(
  sub: SubscriptionPayload | null,
  props: Partial<React.ComponentProps<typeof BillingSubscriptionCard>> = {},
): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      <BillingSubscriptionCard subscription={sub} {...props} />
    </NextIntlClientProvider>,
  );
}

const BUSINESS_PLAN = {
  id: "business" as const,
  name: "Business",
  priceCopMonthly: 249000,
  priceCopYearly: 2739000,
  modules: ["crm_ai" as const],
  maxAgents: null,
  maxConversationsMo: null,
  isFree: false,
  allowByok: true,
  allowAiPacks: false,
  includedSeats: 2,
  extraSeatPriceCopMonthly: 69000,
  extraSeatPriceCopYearly: 759000,
  trialDays: 20,
};

describe("BillingSubscriptionCard — inline CTA", () => {
  it("past_due: muestra Pagar plan destructivo con href al checkout del plan", () => {
    const html = render(subscription("past_due"));
    expect(html).toContain(copy.payPlan);
    expect(html).toContain("/settings/billing/checkout?plan=pro");
    expect(html).toContain("text-destructive");
    expect(html).not.toContain(copy.activatePlan);
  });

  it("trialing con trial vencido: muestra Activar plan con href al checkout", () => {
    const html = render(
      subscription("trialing", { trialEndsAt: "2020-01-01T00:00:00.000Z" }),
    );
    expect(html).toContain(copy.trialEnded);
    expect(html).toContain(copy.activatePlan);
    expect(html).toContain("/settings/billing/checkout?plan=pro");
    expect(html).not.toContain(copy.payPlan);
  });

  it("trialing sano: sin CTA inline", () => {
    const html = render(
      subscription("trialing", { trialEndsAt: "2099-01-01T00:00:00.000Z" }),
    );
    expect(html).not.toContain("/settings/billing/checkout");
    expect(html).not.toContain(copy.activatePlan);
    expect(html).not.toContain(copy.payPlan);
  });

  it("active: sin CTA inline", () => {
    const html = render(subscription("active"));
    expect(html).not.toContain("/settings/billing/checkout");
    expect(html).not.toContain(copy.activatePlan);
    expect(html).not.toContain(copy.payPlan);
  });

  it("canceled: sin CTA inline", () => {
    const html = render(subscription("canceled"));
    expect(html).not.toContain("/settings/billing/checkout");
    expect(html).not.toContain(copy.activatePlan);
    expect(html).not.toContain(copy.payPlan);
  });

  it("sin suscripción: sin CTA inline", () => {
    const html = render(null);
    expect(html).not.toContain("/settings/billing/checkout");
    expect(html).not.toContain(copy.activatePlan);
    expect(html).not.toContain(copy.payPlan);
  });

  it("Business: muestra asientos contratados y botón Gestionar asientos para admin", () => {
    const sub = subscription("active", {
      planId: "business",
      seats: 3,
      plan: BUSINESS_PLAN,
    });
    const html = render(sub, { canManageSeats: true, seatsUsed: 2 });
    expect(html).toContain("3 asientos contratados");
    expect(html).toContain(copy.manageSeats);
    expect(html).toContain(
      "Incluye 2 usuarios · usuario adicional $69.000/mes",
    );
    expect(html).not.toContain("Incluye 2 asientos en el precio base");
  });

  it("Business sin permiso admin no muestra Gestionar asientos", () => {
    const sub = subscription("active", {
      planId: "business",
      seats: 3,
      plan: BUSINESS_PLAN,
    });
    const html = render(sub);
    expect(html).toContain("3 asientos contratados");
    expect(html).not.toContain(copy.manageSeats);
  });

  it("muestra el intervalo mensual y la próxima renovación en plan activo", () => {
    const html = render(subscription("active", { billingInterval: "monthly" }));
    expect(html).toContain(copy.billingIntervalMonthly);
    expect(html).toContain("Próxima renovación:");
  });

  it("muestra Facturación anual para una suscripción yearly", () => {
    const html = render(
      subscription("active", { billingInterval: "yearly" }),
    );
    expect(html).toContain(copy.billingIntervalYearly);
    expect(html).not.toContain(copy.billingIntervalMonthly);
    expect(html).toContain("Próxima renovación:");
  });

  it("Business anual muestra el precio anual del asiento extra ($759.000/año)", () => {
    const html = render(
      subscription("active", {
        planId: "business",
        seats: 3,
        billingInterval: "yearly",
        plan: BUSINESS_PLAN,
      }),
    );
    expect(html).toContain(
      "Incluye 2 usuarios · usuario adicional $759.000/año",
    );
    expect(html).not.toContain("$69.000/mes");
  });

  it("owner ve CTA Cambiar a Free en plan pago; downgrade programado muestra fecha y cancelar", () => {
    const html = render(subscription("active", { planId: "pro" }), {
      canDowngrade: true,
    });
    expect(html).toContain(copy.downgradeToFree);

    const pending = render(
      subscription("active", {
        planId: "business",
        seats: 2,
        plan: BUSINESS_PLAN,
        pendingPlanId: "free",
        pendingPlanAt: "2027-01-10T00:00:00.000Z",
      }),
      { canDowngrade: true },
    );
    expect(pending).toContain(copy.downgradeCancel);
    expect(pending).toContain("Free");
    expect(pending).not.toContain(copy.downgradeToFree);
  });

  it("Free active: muestra Gratis para siempre, sin fecha de período ni CTA", () => {
    const html = render(
      subscription("active", {
        planId: "free",
        plan: {
          id: "free",
          name: "Free",
          priceCopMonthly: 0,
          priceCopYearly: 0,
          modules: ["crm_ai"],
          maxAgents: 1,
          maxConversationsMo: 50,
          isFree: true,
          allowByok: false,
          allowAiPacks: false,
          includedSeats: 1,
          extraSeatPriceCopMonthly: null,
          extraSeatPriceCopYearly: null,
          trialDays: 0,
        },
      }),
    );
    expect(html).toContain(copy.freeForever);
    expect(html).not.toContain(copy.periodEnds);
    expect(html).not.toContain("/settings/billing/checkout");
    expect(html).not.toContain(copy.payPlan);
  });
});
