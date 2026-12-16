/**
 * SignupPage — precios COP del selector de plan (fix F4/S1).
 *
 * La página sufría un hydration mismatch en CADA carga: los botones de
 * plan renderizaban el precio con `formatCurrency`, que formatea con
 * `Intl.NumberFormat(undefined, …)` — el locale default del runtime.
 * El server (Node, en-US) rendía "COP 90,000" y el browser (es-CO)
 * "$ 90.000": texto distinto → React aborta la hidratación y
 * re-renderiza cliente-side con warning en consola.
 *
 * El fix usa `formatCop` (locale es-CO pineado), igual que la UI
 * pública de /pricing (pricing-tiers.tsx). Este test pinea el markup
 * SSR: si alguien vuelve a un formateador locale-dependiente en esta
 * página, el snapshot estable se rompe acá y no en el browser del
 * usuario.
 *
 * Molde del repo (wizard-body.test.tsx): renderToStaticMarkup +
 * NextIntlClientProvider con messages/es.json importado — el suite
 * pinea `en` (vitest.config), así que este archivo prueba el copy
 * español real contra el catálogo.
 */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../../messages/es.json";

// useSearchParams necesita el contexto del App Router; fuera de él
// devolvemos params vacíos (signup sin invitación — el caso que
// muestra el selector de plan).
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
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
    // 4 botones de plan y el preseleccionado es Free (aria-pressed=true).
    expect(html.match(/aria-pressed="(true|false)"/g)).toHaveLength(4);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    const freeIdx = html.indexOf(">Free</span>");
    expect(freeIdx).toBeGreaterThan(-1);
    expect(html.indexOf('aria-pressed="true"')).toBeLessThan(freeIdx);
  });
});
