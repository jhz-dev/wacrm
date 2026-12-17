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
  plan("starter", "Starter", 1, 2, {
    price_cop_monthly: 90000,
    price_cop_yearly: 990000,
    max_conversations_mo: 200,
  }),
  plan("pro", "Pro", 2, 5, {
    price_cop_monthly: 150000,
    price_cop_yearly: 1650000,
    max_conversations_mo: 500,
    ai_conversations_mo: 100,
    trial_days: 20,
  }),
  plan("business", "Business", 3, null, {
    price_cop_monthly: 249000,
    price_cop_yearly: 2739000,
    modules: ["crm_ai", "collections", "scheduling", "dian", "parser"],
    ai_conversations_mo: null,
    ai_max_per_conversation: 10,
    allow_byok: true,
    allow_ai_packs: false,
    included_seats: 2,
    extra_seat_price_cop_monthly: 69000,
    extra_seat_price_cop_yearly: 759000,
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
    expect(count(html, `>${copy.subscribe}<`)).toBe(3);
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
    expect(count(html, `>${copy.subscribe}<`)).toBe(2);
    expect(html).not.toContain("/settings/billing/checkout?plan=starter");
    expect(html).toContain("/settings/billing/checkout?plan=pro");
    expect(html).toContain("/settings/billing/checkout?plan=business");
  });

  it("Free active: badge Plan actual, sin CTA ni checkout para Free; pagos ofrecen Suscribirme", () => {
    const html = render("free", "active");
    expect(count(html, copy.currentPlanBadge)).toBe(1);
    expect(count(html, `>${copy.subscribe}<`)).toBe(3);
    expect(html).not.toContain("/settings/billing/checkout?plan=free");
    expect(html).toContain("/settings/billing/checkout?plan=starter");
  });

  it("trialing: Activar plan en el plan actual con href al checkout, sin badge, y Suscribirme en los otros pagos", () => {
    const html = render("pro", "trialing");
    expect(count(html, copy.activatePlan)).toBe(1);
    expect(count(html, `>${copy.subscribe}<`)).toBe(2);
    expect(html).not.toContain(copy.currentPlanBadge);
    expect(html).toContain("/settings/billing/checkout?plan=pro");
    expect(html).toContain("/settings/billing/checkout?plan=starter");
    expect(html).toContain("/settings/billing/checkout?plan=business");
  });

  it("past_due: Pagar plan en el plan actual con estilo destructivo y href al checkout, sin badge", () => {
    const html = render("business", "past_due");
    expect(count(html, copy.payPlan)).toBe(1);
    expect(count(html, `>${copy.subscribe}<`)).toBe(2);
    expect(html).not.toContain(copy.currentPlanBadge);
    expect(html).toContain("text-destructive");
    expect(html).toContain("/settings/billing/checkout?plan=business");
    expect(html).toContain("/settings/billing/checkout?plan=starter");
    expect(html).toContain("/settings/billing/checkout?plan=pro");
  });

  it("canceled: Suscribirme en los 3 planes pagos (Free nunca link), sin badge, con href al checkout del plan actual", () => {
    const html = render("starter", "canceled");
    expect(count(html, `>${copy.subscribe}<`)).toBe(3);
    expect(html).not.toContain(copy.currentPlanBadge);
    expect(html).not.toContain(copy.payPlan);
    expect(html).not.toContain(copy.activatePlan);
    expect(html).toContain("/settings/billing/checkout?plan=starter");
    expect(html).not.toContain("/settings/billing/checkout?plan=free");
  });

  it("planes no actuales siempre muestran Suscribirme aunque el plan actual esté past_due", () => {
    const html = render("starter", "past_due");
    expect(count(html, copy.payPlan)).toBe(1);
    expect(count(html, `>${copy.subscribe}<`)).toBe(2);
    expect(html.match(/href="\/settings\/billing\/checkout\?plan=[^"&]+"/g)).toHaveLength(3);
    expect(html.match(/&amp;interval=yearly"/g)).toHaveLength(3);
    expect(count(html, `>${copy.subscribeAnnual}<`)).toBe(3);
  });

  it("cada plan pago ofrece CTA anual hacia checkout?plan=<id>&interval=yearly y copy anual con equivalencia/ahorro", () => {
    const html = render(null, null);
    for (const id of ["starter", "pro", "business"]) {
      expect(html).toContain(
        `href="/settings/billing/checkout?plan=${id}&amp;interval=yearly"`,
      );
    }
    expect(html).not.toContain(
      "/settings/billing/checkout?plan=free&interval=yearly",
    );
    expect(count(html, `>${copy.subscribeAnnual}<`)).toBe(3);
    expect(html).toContain("o $990.000 al año (1 mes gratis)");
    expect(html).toContain("o $1.650.000 al año (1 mes gratis)");
    expect(html).toContain("o $2.739.000 al año (1 mes gratis)");
    expect(html).toContain("equivale a $82.500/mes · ahorras $90.000 al año");
    expect(html).toContain(
      "equivale a $137.500/mes · ahorras $150.000 al año",
    );
    expect(html).toContain(
      "equivale a $228.250/mes · ahorras $249.000 al año",
    );
    expect(html).toContain(copy.taxNote);
    expect(html).toContain(
      "Precios en COP · IVA no aplica (servicio excluido de IVA)",
    );
  });

  it("plan actual active no muestra CTA mensual ni anual en su card", () => {
    const html = render("starter", "active");
    expect(html).not.toContain(
      'href="/settings/billing/checkout?plan=starter"',
    );
    expect(html).not.toContain(
      'href="/settings/billing/checkout?plan=starter&amp;interval=yearly"',
    );
    expect(html).toContain(
      'href="/settings/billing/checkout?plan=pro&amp;interval=yearly"',
    );
    expect(html).toContain(
      'href="/settings/billing/checkout?plan=business&amp;interval=yearly"',
    );
  });

  it("muestra usuarios del equipo, Business híbrido en un solo bloque y copy sin jerga", () => {
    const html = render(null, null);
    expect(html).toContain("2 usuarios del equipo incluidos");
    expect(html).toContain("5 usuarios del equipo incluidos");
    expect(html).toContain("1 usuario del equipo incluido");
    // Un solo bloque de asiento Business (mensual + anual + ahorro).
    expect(html).toContain(
      "Incluye 2 usuarios · usuario adicional $69.000/mes o $759.000/año (ahorras $69.000 al año)",
    );
    expect(html).not.toContain("2 usuarios incluidos");
    expect(html).not.toContain("incluye 2 usuarios");
    expect(html).toContain("$759.000/año");
    expect(html).toContain("Usa tu propia clave de IA (opcional)");
    expect(html).not.toContain("BYOK");
    expect(html).toContain(copy.aiPlatformIncluded);
    expect(html).toContain(
      "Respuestas de IA por chat configurables (10 por defecto)",
    );
    expect(html).toContain("Hasta 10 respuestas de IA por chat");
    expect(html).toContain(copy.maxAiConversationsUnlimited);
    expect(html).not.toContain("Usuarios del equipo sin límite");
    expect(html).toContain("Conversaciones sin límite");
    expect(html).not.toMatch(/\bagentes?\b/i);
  });
});
