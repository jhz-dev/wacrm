/**
 * payments-config — wiring español del panel BYOA.
 *
 * Molde del repo para UI sin jsdom/RTL (pt-context.test.tsx):
 * renderToStaticMarkup + NextIntlClientProvider cargando
 * messages/es.json IMPORTADO — el suite pinea `en` (vitest.config),
 * así que este archivo es el que prueba el copy español real contra
 * el catálogo, no contra strings hardcodeados.
 *
 * Las ramas interactivas (guardado/ping) viven en payments-form-logic
 * (savePaymentsConfig / resolveTestOutcome, testeadas en node); acá se
 * renderiza el banner con sus resultados y el panel completo en su
 * estado inicial.
 */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTranslator, NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const h = vi.hoisted(() => ({
  auth: {
    accountId: "acc-1",
    accountRole: "admin" as const,
    profileLoading: false,
  },
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => h.auth,
}));

import { PaymentsConfig, PaymentsTestResultBanner } from "./payments-config";
import { resolveTestOutcome } from "./payments-form-logic";

const tEs = createTranslator({
  locale: "es",
  messages: esMessages,
  namespace: "Payments" as never,
  onError: (err) => {
    throw err;
  },
}) as unknown as (key: string) => string;

function render(ui: React.ReactNode): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

describe("PaymentsConfig — copy ES desde messages/es.json", () => {
  it("renderiza título, descripción y carga en español", () => {
    const html = render(<PaymentsConfig />);
    expect(html).toContain(esMessages.Payments.settings.pageTitle);
    expect(html).toContain(esMessages.Payments.settings.pageDesc);
    expect(html).toContain(esMessages.Payments.settings.loading);
    // Ni claves en crudo ni raw keypaths de next-intl.
    expect(html).not.toContain("Payments with Wompi");
    expect(html).not.toContain("Payments.settings.");
  });
});

describe("PaymentsTestResultBanner — ramas de handleTest", () => {
  it("rama OK: {ok:true} renderiza el éxito del catálogo ES", () => {
    const outcome = resolveTestOutcome(
      { httpOk: true, data: { ok: true } },
      tEs,
    );
    expect(outcome.kind).toBe("ok");
    const html = render(<PaymentsTestResultBanner outcome={outcome} />);
    expect(html).toContain("¡Listo! Wompi aceptó tus claves.");
    expect(html).toContain(esMessages.Payments.test.success);
    expect(html).toContain('role="status"');
  });

  it("rama error: {ok:false, reason} renderiza el reason del server", () => {
    const reason = esMessages.Payments.api.testInvalidCredentials;
    const outcome = resolveTestOutcome(
      { httpOk: true, data: { ok: false, reason } },
      tEs,
    );
    expect(outcome.kind).toBe("error");
    const html = render(<PaymentsTestResultBanner outcome={outcome} />);
    expect(html).toContain(reason);
  });

  it("rama error sin reason: fallback al test.failed del catálogo ES", () => {
    const outcome = resolveTestOutcome(
      { httpOk: true, data: { ok: false } },
      tEs,
    );
    expect(outcome.text).toBe(esMessages.Payments.test.failed);
    const html = render(<PaymentsTestResultBanner outcome={outcome} />);
    expect(html).toContain(esMessages.Payments.test.failed);
  });
});
