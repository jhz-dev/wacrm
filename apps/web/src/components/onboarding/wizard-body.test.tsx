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

import { OnboardingLoadError, WizardBody } from "./onboarding-wizard";

const ob = esMessages.Onboarding;

function snapshot(partial: Partial<OnboardingSnapshot> = {}): OnboardingSnapshot {
  return {
    state: {},
    detected: { whatsapp: false, payments: false },
    accountName: "Gimnasio Norte",
    finished: false,
    plan: null,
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
    expect(html).toContain("Paso 1 de 4");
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
    expect(html).toContain("Paso 2 de 4");
    expect(html).toContain(ob.steps.payments.title);
    expect(html).toContain('href="/settings/payments"');
  });

  it("ambas conexiones → paso 3 con las 4 verticales en español", () => {
    const html = body({
      snapshot: snapshot({
        detected: { whatsapp: true, payments: true },
      }),
    });
    expect(html).toContain("Paso 3 de 4");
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

describe("WizardBody — paso 4 'Tu negocio' (S4b)", () => {
  it("vertical recién confirmada → muestra paso 4 con el formulario de negocio", () => {
    const html = body({
      businessUnlocked: true,
      snapshot: snapshot({
        state: { vertical: "clinic" },
        detected: { whatsapp: false, payments: false },
      }),
    });
    expect(html).toContain("Paso 4 de 4");
    expect(html).toContain(ob.steps.business.title);
    expect(html).toContain("Descripción de tu negocio");
    expect(html).toContain("Guardar y terminar");
    expect(html).toContain("Subir archivo a la base de conocimiento");
    expect(html).toContain("Omitir por ahora");
  });

  it("prellena el sitio web guardado en onboarding_state", () => {
    const html = body({
      businessUnlocked: true,
      snapshot: snapshot({
        state: { vertical: "clinic", websiteUrl: "https://katycabakery.co" },
        detected: { whatsapp: false, payments: false },
      }),
    });
    expect(html).toContain(ob.steps.business.websiteLabel);
    expect(html).toContain('value="https://katycabakery.co"');
  });

  it("vertical + businessPending persistido → retoma paso 4 tras reload", () => {
    const html = body({
      snapshot: snapshot({
        state: {
          vertical: "clinic",
          completedAt: "2027-01-01T00:00:00Z",
          businessPending: true,
        },
        detected: { whatsapp: false, payments: false },
        finished: false,
      }),
    });
    expect(html).toContain("Paso 4 de 4");
    expect(html).toContain(ob.steps.business.title);
    expect(html).toContain("Descripción de tu negocio");
    expect(html).not.toContain(ob.finished.title);
  });

  it("businessPending + business capturado → cierra en pantalla final", () => {
    const html = body({
      snapshot: snapshot({
        state: {
          vertical: "shop",
          completedAt: "2027-01-01T00:00:00Z",
          businessPending: true,
          kbCapturedAt: "2027-01-02T00:00:00Z",
        },
      }),
    });
    expect(html).toContain(ob.finished.title);
    expect(html).not.toContain("Descripción de tu negocio");
  });

  it("businessPending + skipped → cierra en pantalla final", () => {
    const html = body({
      snapshot: snapshot({
        state: {
          vertical: "shop",
          businessPending: true,
          skipped: true,
          completedAt: "2027-01-01T00:00:00Z",
        },
        finished: true,
      }),
    });
    expect(html).toContain(ob.finished.title);
    expect(html).not.toContain("Descripción de tu negocio");
  });

  it("cuenta legacy (vertical + completedAt sin marker) sigue cerrando", () => {
    const html = body({
      snapshot: snapshot({
        state: { vertical: "clinic", completedAt: "2027-01-01T00:00:00Z" },
        finished: false,
      }),
    });
    expect(html).toContain(ob.finished.title);
    expect(html).not.toContain("Descripción de tu negocio");
  });

  it("cuenta existente con vertical confirmada no se fuerza de vuelta al paso 4", () => {
    const html = body({
      snapshot: snapshot({
        state: { vertical: "clinic" },
        finished: false,
      }),
    });
    expect(html).toContain(ob.finished.title);
    expect(html).not.toContain("Descripción de tu negocio");
  });

  it("business capturado (kbCapturedAt) → cierra con pantalla final", () => {
    const html = body({
      snapshot: snapshot({
        state: {
          vertical: "shop",
          kbCapturedAt: "2027-01-01T00:00:00Z",
        },
      }),
    });
    expect(html).toContain(ob.finished.title);
    expect(html).toContain("Ir al dashboard");
  });

  it("businessUnlocked sin vertical todavía → NO salta al paso 4", () => {
    const html = body({
      businessUnlocked: true,
      snapshot: snapshot(),
    });
    expect(html).not.toContain("Descripción de tu negocio");
    expect(html).toContain(ob.steps.whatsapp.title);
  });

  it("Business + enforcement ON → muestra campo de respuestas por conversación 1..50", () => {
    const html = body({
      businessUnlocked: true,
      snapshot: snapshot({
        state: { vertical: "clinic" },
        plan: {
          id: "business",
          name: "Business",
          is_business: true,
          enforcement_enabled: true,
          plan_max_per_conversation: 10,
          max_per_conversation_override: 25,
          effective_max_per_conversation: 25,
        },
      }),
    });
    expect(html).toContain(ob.steps.business.aiMaxPerConversationLabel);
    expect(html).toContain(ob.steps.business.aiMaxPerConversationHint);
    expect(html).toContain('id="business-ai-max-per-conversation"');
    expect(html).toContain('value="25"');
  });

  it("Starter/Pro o enforcement OFF → NO muestra campo de respuestas por conversación", () => {
    const starter = body({
      businessUnlocked: true,
      snapshot: snapshot({
        state: { vertical: "clinic" },
        plan: {
          id: "starter",
          name: "Starter",
          is_business: false,
          enforcement_enabled: true,
          plan_max_per_conversation: 10,
          max_per_conversation_override: null,
          effective_max_per_conversation: 10,
        },
      }),
    });
    expect(starter).not.toContain(ob.steps.business.aiMaxPerConversationLabel);
    expect(starter).not.toContain('id="business-ai-max-per-conversation"');

    const flagOff = body({
      businessUnlocked: true,
      snapshot: snapshot({
        state: { vertical: "clinic" },
        plan: {
          id: "business",
          name: "Business",
          is_business: true,
          enforcement_enabled: false,
          plan_max_per_conversation: 10,
          max_per_conversation_override: null,
          effective_max_per_conversation: 10,
        },
      }),
    });
    expect(flagOff).not.toContain(ob.steps.business.aiMaxPerConversationLabel);
  });
});

// K2c FIX 4: el copy español se afirma con LITERALES escritos a mano en
// este archivo — no derivados del catálogo importado. Si alguien muta
// messages/es.json a inglés (o rebatea las claves), estas aserciones
// enrojecen; con `expect(html).toContain(ob.pageTitle)` el test se
// autorreferencia y pasa siempre.
describe("WizardBody — copy ES literal (no autorreferenciado)", () => {
  it("título y subtítulo en español", () => {
    const html = body();
    expect(html).toContain("Configura tu cuenta");
    expect(html).toContain(
      "Tres pasos recomendados para que la IA empiece a atender a tus clientes.",
    );
  });

  it("acciones en español: continuar y omitir", () => {
    const html = body();
    expect(html).toContain("Continuar");
    expect(html).toContain("Omitir por ahora");
  });

  it("skip en curso → 'Omitiendo…'", () => {
    expect(body({ skipping: true })).toContain("Omitiendo…");
  });

  it("paso 1 en español con su deep-link", () => {
    const html = body();
    expect(html).toContain("Conecta tu WhatsApp");
    expect(html).toContain("Abrir ajustes de WhatsApp");
    expect(html).toContain("Sin conectar todavía");
  });

  it("placeholder del nombre del negocio en español", () => {
    const html = body({
      snapshot: snapshot({
        detected: { whatsapp: true, payments: true },
      }),
    });
    expect(html).toContain("Ej.: Gimnasio Norte");
    expect(html).toContain("Nombre del negocio");
    expect(html).toContain("Confirmar y terminar");
  });

  it("pantalla final en español", () => {
    const html = body({
      snapshot: snapshot({
        state: { skipped: true, completedAt: "2027-01-01T00:00:00Z" },
        finished: true,
      }),
    });
    expect(html).toContain("¡Todo listo!");
    expect(html).toContain("Ir al dashboard");
  });

  it("error de carga → botón 'Reintentar' en español", () => {
    const html = render(
      <OnboardingLoadError message="boom" onRetry={vi.fn()} />,
    );
    expect(html).toContain("Reintentar");
    expect(html).toContain("boom");
  });
});
