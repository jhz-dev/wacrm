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
): PlanPayload {
  return {
    id,
    name,
    price_cop_monthly: 100000,
    price_cop_yearly: null,
    modules: ["crm_ai"],
    max_agents: maxAgents,
    max_conversations_mo: null,
    sort_order: sortOrder,
  };
}

const plans: PlanPayload[] = [
  plan("starter", "Starter", 1, 2),
  plan("pro", "Pro", 2),
  plan("business", "Business", 3),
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
  it("sin suscripción: muestra Suscribirme en los 3 planes y ningún badge", () => {
    const html = render(null, null);
    expect(count(html, copy.subscribe)).toBe(3);
    expect(html).not.toContain(copy.currentPlanBadge);
    expect(html).toContain("/settings/billing/checkout?plan=starter");
    expect(html).toContain("/settings/billing/checkout?plan=pro");
    expect(html).toContain("/settings/billing/checkout?plan=business");
  });

  it("active: badge Plan actual en el plan actual, sin CTA en ese plan y Suscribirme en los otros", () => {
    const html = render("starter", "active");
    expect(count(html, copy.currentPlanBadge)).toBe(1);
    expect(count(html, copy.subscribe)).toBe(2);
    expect(html).not.toContain("/settings/billing/checkout?plan=starter");
    expect(html).toContain("/settings/billing/checkout?plan=pro");
    expect(html).toContain("/settings/billing/checkout?plan=business");
  });

  it("trialing: Activar plan en el plan actual con href al checkout, sin badge, y Suscribirme en los otros", () => {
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

  it("canceled: Suscribirme en los 3 planes, sin badge, con href al checkout del plan actual", () => {
    const html = render("starter", "canceled");
    expect(count(html, copy.subscribe)).toBe(3);
    expect(html).not.toContain(copy.currentPlanBadge);
    expect(html).not.toContain(copy.payPlan);
    expect(html).not.toContain(copy.activatePlan);
    expect(html).toContain("/settings/billing/checkout?plan=starter");
  });

  it("planes no actuales siempre muestran Suscribirme aunque el plan actual esté past_due", () => {
    const html = render("starter", "past_due");
    expect(count(html, copy.payPlan)).toBe(1);
    expect(count(html, copy.subscribe)).toBe(2);
    expect(count(html, "/settings/billing/checkout?plan=")).toBe(3);
  });

  it("muestra asientos como usuarios del equipo, no como agentes", () => {
    const html = render(null, null);
    expect(html).toContain("2 usuarios del equipo incluidos");
    expect(html).toContain("Usuarios del equipo sin límite");
    expect(html).not.toMatch(/\bagentes?\b/i);
  });
});
