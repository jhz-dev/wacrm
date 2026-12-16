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

function render(sub: SubscriptionPayload | null): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      <BillingSubscriptionCard subscription={sub} />
    </NextIntlClientProvider>,
  );
}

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
