/**
 * SignupPage — precios COP del selector de plan (fix F4/S1) +
 * deep-link ?plan=&interval= desde /pricing con resumen del plan.
 *
 * La página sufría un hydration mismatch en CADA carga: los botones de
 * plan renderizaban el precio con `formatCurrency`, que formatea con
 * `Intl.NumberFormat(undefined, …)` — el locale default del runtime.
 * El fix usa `formatCop` (locale es-CO pineado), igual que la UI
 * pública de /pricing (pricing-tiers.tsx). Este test pinea el markup
 * SSR y el resumen de plan/ciclo.
 */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";

import esMessages from "../../../../messages/es.json";

const nav = vi.hoisted(() => ({ search: "" }));

// useSearchParams necesita el contexto del App Router; fuera de él
// devolvemos los params de prueba.
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(nav.search),
}));

// La página construye el cliente Supabase al renderizar; el markup
// inicial no lo usa (solo handleSignup), así que basta un stub.
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({ auth: { signUp: vi.fn() } }),
}));

import SignupPage from "./page";

function renderSignup(): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      <SignupPage />
    </NextIntlClientProvider>,
  );
}

afterEach(() => {
  nav.search = "";
});

describe("SignupPage — selector de plan (F4: hydration-safe)", () => {
  it("renderiza los precios COP con formato es-CO determinista, no el del locale del runtime", () => {
    const html = renderSignup();
    // formatCop: es-CO pineado — idéntico en Node (SSR) y en cualquier
    // browser, sea cual sea su locale. Es lo que /pricing ya muestra.
    expect(html).toContain("$90.000");
    expect(html).toContain("$150.000");
    expect(html).toContain("$249.000");
  });

  it("no incluye el formateo locale-dependiente que divergía entre server y cliente", () => {
    // Normalizar NBSP/NBSP fino → espacio: Intl en-US separa "COP" del
    // número con NBSP, y un assert literal con espacio común no matchea.
    const html = renderSignup().replace(/[\u00a0\u202f]/g, " ");
    // Salida de Intl.NumberFormat(undefined, { currency: "COP" }) en un
    // runtime en-US: el texto que rompía la hidratación.
    expect(html).not.toContain("COP 90,000");
    expect(html).not.toContain("COP 150,000");
    expect(html).not.toContain("COP 249,000");
  });

  it("mantiene el copy del selector con 4 planes (Free preseleccionado por defecto)", () => {
    const html = renderSignup();
    expect(html).toContain(esMessages.SignupPage.planLabel);
    expect(html).toContain("Free");
    expect(html).toContain("Starter");
    expect(html).toContain("Pro");
    expect(html).toContain("Business");
    expect(html).toContain(esMessages.SignupPage.freePrice);
    expect(html).toContain(esMessages.SignupPage.freeForever);
    expect(html).toContain("15 días de prueba gratis");
    expect(html).toContain("20 días de prueba gratis");
    expect(html).toContain(esMessages.Billing.settings.perMonth);
    // Precio anual visible en los botones de planes pagos.
    expect(html).toContain("$990.000/año");
    expect(html).toContain("$1.650.000/año");
    expect(html).toContain("$2.739.000/año");
    // Resumen por defecto: Free.
    expect(html).toContain(esMessages.SignupPage.summaryFree);
    expect(html).toContain(esMessages.SignupPage.summaryFreeNote);
    // 4 botones de plan y el preseleccionado es Free (aria-pressed=true).
    expect(html.match(/aria-pressed="(true|false)"/g)).toHaveLength(4);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    const freeIdx = html.indexOf(">Free</span>");
    expect(freeIdx).toBeGreaterThan(-1);
    expect(html.indexOf('aria-pressed="true"')).toBeLessThan(freeIdx);
  });

  it("preselecciona el plan y ciclo del query y muestra el resumen con trial y nota de IVA", () => {
    nav.search = "plan=pro&interval=yearly";
    const html = renderSignup();
    expect(html).toContain(
      esMessages.SignupPage.summaryYearly.replace("{plan}", "Pro"),
    );
    expect(html).toContain(
      esMessages.SignupPage.summaryTrialNote.replace("{days}", "20"),
    );
    expect(html).toContain(esMessages.Billing.settings.taxNote);
    expect(html).toMatch(/aria-pressed="true"[^>]*>[\s\S]*?>Pro<\/span>/);
    expect(html.indexOf('aria-pressed="true"')).toBeGreaterThan(
      html.indexOf(">Starter</span>"),
    );
  });

  it("muestra ciclo mensual cuando el plan pago viene sin interval", () => {
    nav.search = "plan=business";
    const html = renderSignup();
    expect(html).toContain(
      esMessages.SignupPage.summaryMonthly.replace("{plan}", "Business"),
    );
    expect(html).toContain("$2.739.000/año");
  });

  it("plan o interval inválidos caen a Free / gratis", () => {
    nav.search = "plan=gold&interval=weekly";
    const html = renderSignup();
    expect(html).toContain(esMessages.SignupPage.summaryFree);
    expect(html).not.toContain(esMessages.SignupPage.summaryMonthly);
    expect(html).not.toContain(esMessages.SignupPage.summaryYearly);
  });

  it("con invitación ignora plan/interval y oculta el selector y el resumen", () => {
    nav.search = "invite=tok_123&plan=business&interval=yearly";
    const html = renderSignup();
    expect(html).not.toContain('aria-pressed="true"');
    expect(html).not.toContain(esMessages.SignupPage.summaryYearly);
    expect(html).not.toContain(esMessages.SignupPage.summaryFree);
    expect(html).toContain(esMessages.SignupPage.titleJoin);
  });
});
