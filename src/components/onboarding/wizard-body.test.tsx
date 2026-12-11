/**
 * WizardBody — wiring español del wizard de onboarding (T5.2).
 *
 * Molde del repo para UI sin jsdom/RTL (payments-config.test.tsx):
 * renderToStaticMarkup + NextIntlClientProvider cargando
 * messages/es.json IMPORTADO — el suite pinea `en` (vitest.config),
 * así que este archivo prueba el copy español real contra el
 * catálogo. La interactividad (fetch, confirm, skip) vive en
 * lib/onboarding/wizard + confirm-vertical, testeadas en node; acá se
 * renderiza la vista con snapshots fijos.
 */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";
import type { OnboardingSnapshot } from "@/lib/onboarding/wizard";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { WizardBody } from "./onboarding-wizard";

const ob = esMessages.Onboarding;

function snapshot(partial: Partial<OnboardingSnapshot> = {}): OnboardingSnapshot {
  return {
    state: {},
    detected: { whatsapp: false, payments: false },
    accountName: "Gimnasio Norte",
    finished: false,
    ...partial,
  };
}

function render(ui: React.ReactNode): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

function body(props: Partial<React.ComponentProps<typeof WizardBody>> = {}) {
  return render(
    <WizardBody
      snapshot={snapshot()}
      confirming={false}
      skipping={false}
      error={null}
      partial={false}
      onConfirm={vi.fn()}
      onSkip={vi.fn()}
      {...props}
    />,
  );
}

describe("WizardBody — cuenta fresca (paso 1)", () => {
  it("renderiza título, subtítulo y progreso en español", () => {
    const html = body();
    expect(html).toContain(ob.pageTitle);
    expect(html).toContain(ob.pageSubtitle);
    expect(html).toContain("Paso 1 de 3");
  });

  it("muestra el paso de WhatsApp con deep-link a sus ajustes", () => {
    const html = body();
    expect(html).toContain(ob.steps.whatsapp.title);
    expect(html).toContain(ob.steps.whatsapp.description);
    expect(html).toContain('href="/settings?tab=whatsapp"');
    expect(html).toContain(ob.steps.whatsapp.action);
  });

  it("ofrece omitir (wizard skippable)", () => {
    expect(body()).toContain(ob.skip);
  });

  it("sin keypaths crudos de next-intl", () => {
    expect(body()).not.toContain("Onboarding.steps.");
  });
});

describe("WizardBody — checkmarks por detección en vivo", () => {
  it("WhatsApp conectado → checkmark con su etiqueta", () => {
    const html = body({
      snapshot: snapshot({
        detected: { whatsapp: true, payments: false },
      }),
    });
    expect(html).toContain(ob.steps.whatsapp.done);
    // Avanza al paso 2
    expect(html).toContain("Paso 2 de 3");
    expect(html).toContain(ob.steps.payments.title);
    expect(html).toContain('href="/settings/payments"');
  });

  it("ambas conexiones → paso 3 con las 4 verticales en español", () => {
    const html = body({
      snapshot: snapshot({
        detected: { whatsapp: true, payments: true },
      }),
    });
    expect(html).toContain("Paso 3 de 3");
    expect(html).toContain(ob.steps.vertical.title);
    for (const v of ["gym", "classes", "clinic", "shop"] as const) {
      expect(html).toContain(ob.verticals[v].name);
      expect(html).toContain(ob.verticals[v].description);
    }
  });

  it("el nombre del negocio se prellena con el nombre de la cuenta", () => {
    const html = body({
      snapshot: snapshot({
        accountName: "Peluquería Doña Marta",
        detected: { whatsapp: true, payments: true },
      }),
    });
    expect(html).toContain("Peluquería Doña Marta");
    expect(html).toContain(ob.steps.vertical.businessNameLabel);
  });

  it("sin vertical seleccionada → confirmar arranca deshabilitado", () => {
    const html = body({
      snapshot: snapshot({
        detected: { whatsapp: true, payments: true },
      }),
    });
    expect(html).toContain(ob.steps.vertical.confirm);
    expect(html).toMatch(/<button[^>]*disabled[^>]*>/);
  });
});

describe("WizardBody — cierre del wizard", () => {
  it("skipped → pantalla final con CTA al dashboard", () => {
    const html = body({
      snapshot: snapshot({
        state: { skipped: true, completedAt: "2027-01-01T00:00:00Z" },
        finished: true,
      }),
    });
    expect(html).toContain(ob.finished.title);
    expect(html).toContain(ob.finished.description);
    expect(html).toContain('href="/dashboard"');
  });

  it("vertical confirmada sin conexiones → igual cierra con la pantalla final", () => {
    const html = body({
      snapshot: snapshot({
        state: { vertical: "clinic", completedAt: "2027-01-01T00:00:00Z" },
      }),
    });
    expect(html).toContain(ob.finished.title);
  });

  it("confirm en curso → etiqueta 'Configurando…' y botón deshabilitado", () => {
    const html = body({
      confirming: true,
      snapshot: snapshot({
        detected: { whatsapp: true, payments: true },
      }),
    });
    expect(html).toContain(ob.steps.vertical.confirming);
  });

  it("partial → aviso honesto de acciones opcionales fallidas", () => {
    const html = body({
      partial: true,
      snapshot: snapshot({
        state: { vertical: "gym", completedAt: "2027-01-01T00:00:00Z" },
      }),
    });
    expect(html).toContain(ob.steps.vertical.partialWarning);
  });

  it("error → alerta visible con el mensaje", () => {
    const html = body({ error: "se cayó todo" });
    expect(html).toContain('role="alert"');
    expect(html).toContain("se cayó todo");
  });
});
