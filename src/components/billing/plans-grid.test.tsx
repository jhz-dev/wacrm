import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";

import esMessages from "../../../messages/es.json";
import { BillingPlansGrid } from "./plans-grid";
import type { PlanPayload } from "./types";
import type { PlanId, SubscriptionStatus } from "@/lib/billing/types";

const copy = esMessages.Billing.settings;

function plan(
  id: PlanId,
  name: string,
  sortOrder: number,
  maxAgents: number | null = null,
  overrides: Partial<PlanPayload> = {},
): PlanPayload {
  return {
    id,
    name,
    price_cop_monthly: 100000,
    price_cop_yearly: null,
    modules: ["crm_ai"],
    max_agents: maxAgents,
    max_conversations_mo: null,
    ai_conversations_mo: 30,
    ai_max_per_conversation: 10,
    is_free: false,
    allow_byok: false,
    allow_ai_packs: true,
    included_seats: maxAgents ?? 1,
    extra_seat_price_cop_monthly: null,
    extra_seat_price_cop_yearly: null,
    trial_days: 15,
    sort_order: sortOrder,
    ...overrides,
  };
}

const plans: PlanPayload[] = [
  plan("free", "Free", 0, 1, {
    price_cop_monthly: 0,
    price_cop_yearly: 0,
    max_conversations_mo: 50,
    ai_conversations_mo: 5,
    is_free: true,
    allow_ai_packs: false,
    trial_days: 0,
  }),
  plan("starter", "Starter", 1, 2, { max_conversations_mo: 200 }),
  plan("pro", "Pro", 2, 5, {
    max_conversations_mo: 500,
    ai_conversations_mo: 100,
    trial_days: 20,
  }),
  plan("business", "Business", 3, null, {
    price_cop_monthly: 249000,
    price_cop_yearly: 2490000,
    modules: ["crm_ai", "collections", "scheduling", "dian", "parser"],
    ai_conversations_mo: null,
    ai_max_per_conversation: 10,
    allow_byok: true,
    allow_ai_packs: false,
    included_seats: 2,
    extra_seat_price_cop_monthly: 69000,
    extra_seat_price_cop_yearly: 690000,
    trial_days: 20,
  }),
];

function render(
  currentPlanId: PlanId | null,
  currentStatus: SubscriptionStatus | null = null,
): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      <BillingPlansGrid
        plans={plans}
        currentPlanId={currentPlanId}
        currentStatus={currentStatus}
      />
    </NextIntlClientProvider>,
  );
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("BillingPlansGrid — current plan CTA matrix", () => {
  it("sin suscripción: 4 planes, Suscribirme solo en pagos y Free sin link a checkout", () => {
    const html = render(null, null);
    expect(count(html, copy.subscribe)).toBe(3);
    expect(html).not.toContain(copy.currentPlanBadge);
    expect(html).toContain("/settings/billing/checkout?plan=starter");
    expect(html).toContain("/settings/billing/checkout?plan=pro");
    expect(html).toContain("/settings/billing/checkout?plan=business");
    expect(html).not.toContain("/settings/billing/checkout?plan=free");
    expect(html).toContain(copy.freePlanPrice);
    expect(html).toContain(copy.freeForever);
    expect(html).toContain(copy.freePlanNoCheckout);
  });

  it("active: badge Plan actual en el plan actual, sin CTA en ese plan y Suscribirme en los otros pagos", () => {
    const html = render("starter", "active");
    expect(count(html, copy.currentPlanBadge)).toBe(1);
    expect(count(html, copy.subscribe)).toBe(2);
    expect(html).not.toContain("/settings/billing/checkout?plan=starter");
    expect(html).toContain("/settings/billing/checkout?plan=pro");
    expect(html).toContain("/settings/billing/checkout?plan=business");
  });

  it("Free active: badge Plan actual, sin CTA ni checkout para Free; pagos ofrecen Suscribirme", () => {
    const html = render("free", "active");
    expect(count(html, copy.currentPlanBadge)).toBe(1);
    expect(count(html, copy.subscribe)).toBe(3);
    expect(html).not.toContain("/settings/billing/checkout?plan=free");
    expect(html).toContain("/settings/billing/checkout?plan=starter");
  });

  it("trialing: Activar plan en el plan actual con href al checkout, sin badge, y Suscribirme en los otros pagos", () => {
    const html = render("pro", "trialing");
    expect(count(html, copy.activatePlan)).toBe(1);
    expect(count(html, copy.subscribe)).toBe(2);
    expect(html).not.toContain(copy.currentPlanBadge);
    expect(html).toContain("/settings/billing/checkout?plan=pro");
    expect(html).toContain("/settings/billing/checkout?plan=starter");
    expect(html).toContain("/settings/billing/checkout?plan=business");
  });

  it("past_due: Pagar plan en el plan actual con estilo destructivo y href al checkout, sin badge", () => {
    const html = render("business", "past_due");
    expect(count(html, copy.payPlan)).toBe(1);
    expect(count(html, copy.subscribe)).toBe(2);
    expect(html).not.toContain(copy.currentPlanBadge);
    expect(html).toContain("text-destructive");
    expect(html).toContain("/settings/billing/checkout?plan=business");
    expect(html).toContain("/settings/billing/checkout?plan=starter");
    expect(html).toContain("/settings/billing/checkout?plan=pro");
  });

  it("canceled: Suscribirme en los 3 planes pagos (Free nunca link), sin badge, con href al checkout del plan actual", () => {
    const html = render("starter", "canceled");
    expect(count(html, copy.subscribe)).toBe(3);
    expect(html).not.toContain(copy.currentPlanBadge);
    expect(html).not.toContain(copy.payPlan);
    expect(html).not.toContain(copy.activatePlan);
    expect(html).toContain("/settings/billing/checkout?plan=starter");
    expect(html).not.toContain("/settings/billing/checkout?plan=free");
  });

  it("planes no actuales siempre muestran Suscribirme aunque el plan actual esté past_due", () => {
    const html = render("starter", "past_due");
    expect(count(html, copy.payPlan)).toBe(1);
    expect(count(html, copy.subscribe)).toBe(2);
    expect(count(html, "/settings/billing/checkout?plan=")).toBe(3);
  });

  it("muestra asientos como usuarios del equipo, no como agentes, y Business híbrido", () => {
    const html = render(null, null);
    expect(html).toContain("2 usuarios del equipo incluidos");
    expect(html).toContain("5 usuarios del equipo incluidos");
    expect(html).toContain("2 usuarios incluidos");
    expect(html).toContain("1 usuario del equipo incluido");
    expect(html).toContain("incluye 2 usuarios");
    expect(html).toContain("$69.000");
    expect(html).toContain("$2.490.000/año");
    expect(html).toContain("$690.000/año");
    expect(html).toContain(copy.byokIncluded);
    expect(html).toContain(copy.aiPlatformIncluded);
    expect(html).toContain(copy.maxAiConversationsUnlimited);
    expect(html).not.toContain("Usuarios del equipo sin límite");
    expect(html).toContain("Conversaciones sin límite");
    expect(html).not.toMatch(/\bagentes?\b/i);
  });
});
