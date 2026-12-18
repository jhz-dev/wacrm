/**
 * Modelo de estado del wizard de onboarding (T5.2 + S4 business).
 *
 * El estado persiste en `accounts.onboarding_state` (JSONB, 083) —
 * un documento chico por cuenta. La DB no impone schema: estas
 * funciones puras son la única autoridad de forma. Reglas:
 *
 *  - Los pasos 1 (WhatsApp) y 2 (Wompi BYOA) NO se marcan a mano:
 *    su `done` sale del estado DETECTADO en vivo (whatsapp_config
 *    conectado / credenciales BYOA conectadas). Mentirían menos que
 *    la detección y se auto-corrigen si el usuario desconecta.
 *  - El paso 3 (vertical) sí persiste: `vertical` elegido +
 *    `completedAt`.
 *  - El paso 4 (business) persiste descripción/Q&A/ids y su `done`
 *    sale de `kbCapturedAt`. Claves opcionales: estados viejos sin
 *    ellas normalizan sin lanzar.
 *  - El wizard es skippable: `skipped: true` lo da por cerrado sin
 *    exigir pasos (recomendado, no obligatorio).
 *  - `normalizeOnboardingState` acepta `unknown` (lo que venga del
 *    JSONB) y devuelve SIEMPRE un estado válido — campos basura se
 *    descartan, nunca lanzan.
 */
import { describe, expect, it } from "vitest";

import { isVertical } from "@/lib/ai/vertical-knowledge";
import {
  ONBOARDING_STEPS,
  isOnboardingFinished,
  normalizeOnboardingState,
  stepStatus,
  withBusinessCaptured,
  withSkipped,
  withTemplateSuggestions,
  withTemplatesCompleted,
  withVerticalCompleted,
  withoutTemplateSuggestions,
  type OnboardingDetected,
} from "./state";

const NOW = "2027-01-10T12:00:00.000Z";

describe("normalizeOnboardingState", () => {
  it("null/undefined/{} → estado vacío", () => {
    for (const raw of [null, undefined, {}, "garbage", 42, []]) {
      expect(normalizeOnboardingState(raw)).toEqual({});
    }
  });

  it("conserva vertical válido + businessName + skipped + completedAt", () => {
    const raw = {
      vertical: "clinic",
      businessName: "Consultorio Dra. Ruiz",
      skipped: true,
      completedAt: NOW,
      basura: { no: "viaja" },
    };
    expect(normalizeOnboardingState(raw)).toEqual({
      vertical: "clinic",
      businessName: "Consultorio Dra. Ruiz",
      skipped: true,
      completedAt: NOW,
    });
  });

  it("conserva los campos del paso business", () => {
    const raw = {
      businessDescription: "  Vendemos empanadas  ",
      businessProfile: {
        whatYouSell: "Empanadas",
        prices: "3.000 COP",
        hours: "8 a 6",
        shipping: "Domicilio 5.000",
        policies: "No cambios",
        faq: ["¿Abren festivos?", "Sí"],
      },
      knowledgeDocIds: ["doc-1", "doc-2", "doc-1"],
      kbCapturedAt: NOW,
    };
    expect(normalizeOnboardingState(raw)).toEqual({
      businessDescription: "Vendemos empanadas",
      businessProfile: {
        whatYouSell: "Empanadas",
        prices: "3.000 COP",
        hours: "8 a 6",
        shipping: "Domicilio 5.000",
        policies: "No cambios",
        faq: ["¿Abren festivos?", "Sí"],
      },
      knowledgeDocIds: ["doc-1", "doc-2"],
      kbCapturedAt: NOW,
    });
  });

  it("tolera estados viejos sin claves de business", () => {
    expect(normalizeOnboardingState({ vertical: "gym" })).toEqual({
      vertical: "gym",
    });
  });

  it("conserva templatesCompletedAt válido y descarta basura", () => {
    expect(
      normalizeOnboardingState({ templatesCompletedAt: `  ${NOW}  ` }),
    ).toEqual({ templatesCompletedAt: NOW });
    for (const garbage of ["", "   ", 42, false, null, {}]) {
      expect(
        normalizeOnboardingState({ templatesCompletedAt: garbage }),
      ).toEqual({});
    }
  });

  it("descarta basura del paso business sin perder el resto", () => {
    const raw = {
      vertical: "gym",
      businessDescription: 42,
      businessProfile: {
        whatYouSell: { no: true },
        hours: "x".repeat(501),
        policies: "  Política válida  ",
        faq: ["ok", 123, "", "otra"],
      },
      knowledgeDocIds: ["doc-1", 5, " ", null, "doc-2"],
      kbCapturedAt: false,
    };
    expect(normalizeOnboardingState(raw)).toEqual({
      vertical: "gym",
      businessProfile: {
        policies: "Política válida",
        faq: ["ok", "otra"],
      },
      knowledgeDocIds: ["doc-1", "doc-2"],
    });
  });

  it("conserva websiteUrl válida y descarta inválidas/largas", () => {
    expect(
      normalizeOnboardingState({
        websiteUrl: "  https://katycabakery.co  ",
      }),
    ).toEqual({ websiteUrl: "https://katycabakery.co" });
    expect(
      normalizeOnboardingState({ websiteUrl: "ftp://example.com" }),
    ).toEqual({});
    expect(normalizeOnboardingState({ websiteUrl: 123 })).toEqual({});
    expect(
      normalizeOnboardingState({
        websiteUrl: `https://example.com/${"x".repeat(2048)}`,
      }),
    ).toEqual({});
  });

  it("descarta descripción demasiado larga", () => {
    expect(
      normalizeOnboardingState({
        businessDescription: "x".repeat(4001),
      }),
    ).toEqual({});
  });

  it("descarta vertical inválido (no lanza)", () => {
    expect(normalizeOnboardingState({ vertical: "astrologia" })).toEqual({});
    expect(isVertical("gym")).toBe(true); // sanity: el guard real existe
  });

  it("conserva businessPending solo si es booleano true", () => {
    expect(
      normalizeOnboardingState({
        vertical: "gym",
        completedAt: NOW,
        businessPending: true,
      }),
    ).toEqual({
      vertical: "gym",
      completedAt: NOW,
      businessPending: true,
    });
    for (const garbage of ["true", 1, false, null, {}]) {
      expect(
        normalizeOnboardingState({ businessPending: garbage }),
      ).toEqual({});
    }
  });

  it("tolera estados legacy sin businessPending", () => {
    expect(
      normalizeOnboardingState({ vertical: "clinic", completedAt: NOW }),
    ).toEqual({ vertical: "clinic", completedAt: NOW });
  });

  it("conserva templatesPending y normaliza templateSuggestions", () => {
    const suggestion = {
      slug: "recordatorio_cita",
      name: "recordatorio_cita",
      title: "Recordatorio de cita",
      description: "Recuerda la cita",
      category: "Utility",
      language: "es_CO",
      body_text: "Hola {{1}}, tu cita es {{2}}.",
      sample_values: { body: ["Ana", "viernes"] },
    };
    const normalized = normalizeOnboardingState({
      templatesPending: true,
      templateSuggestions: {
        generatedAt: NOW,
        language: "es_CO",
        sourceHash: "hash-1",
        items: [
          suggestion,
          { ...suggestion, name: "MAL", slug: "MAL" },
          { ...suggestion, name: "sin_titulo", title: "" },
        ],
      },
    });
    expect(normalized.templatesPending).toBe(true);
    expect(normalized.templateSuggestions).toEqual({
      generatedAt: NOW,
      language: "es_CO",
      sourceHash: "hash-1",
      items: [suggestion],
    });
    expect(
      normalizeOnboardingState({ templateSuggestions: { language: "es_CO" } }),
    ).toEqual({});
  });

  it("descarta tipos equivocados campo por campo", () => {
    const raw = {
      vertical: 7,
      businessName: false,
      skipped: "yes",
      completedAt: 123,
      businessPending: "yes",
    };
    expect(normalizeOnboardingState(raw)).toEqual({});
  });
});

describe("stepStatus — done por paso", () => {
  const detected: OnboardingDetected = { whatsapp: false, payments: false };

  it("los 5 pasos del wizard, en orden", () => {
    expect(ONBOARDING_STEPS).toEqual([
      "whatsapp",
      "payments",
      "vertical",
      "business",
      "templates",
    ]);
    expect(stepStatus({}, detected).map((s) => s.id)).toEqual([
      "whatsapp",
      "payments",
      "vertical",
      "business",
      "templates",
    ]);
  });

  it("whatsapp/payments salen de la detección en vivo, no del JSONB", () => {
    const steps = stepStatus({}, { whatsapp: true, payments: false });
    expect(steps[0]).toEqual({ id: "whatsapp", done: true });
    expect(steps[1]).toEqual({ id: "payments", done: false });
  });

  it("vertical sale del estado persistido", () => {
    expect(stepStatus({}, detected)[2].done).toBe(false);
    expect(stepStatus({ vertical: "gym" }, detected)[2].done).toBe(true);
  });

  it("business sale de kbCapturedAt", () => {
    expect(stepStatus({}, detected)[3].done).toBe(false);
    expect(stepStatus({ kbCapturedAt: NOW }, detected)[3].done).toBe(true);
  });

  it("templates sale de templatesCompletedAt", () => {
    expect(stepStatus({}, detected)[4].done).toBe(false);
    expect(stepStatus({ templatesCompletedAt: NOW }, detected)[4].done).toBe(true);
  });

  it("skipped NO marca pasos individuales como done (solo cierra el wizard)", () => {
    const steps = stepStatus({ skipped: true }, detected);
    expect(steps.every((s) => !s.done)).toBe(true);
  });
});

describe("isOnboardingFinished", () => {
  const allConnected: OnboardingDetected = { whatsapp: true, payments: true };

  it("estado vacío sin conectar → pendiente", () => {
    expect(isOnboardingFinished({}, { whatsapp: false, payments: false })).toBe(
      false,
    );
  });

  it("los 5 pasos done → terminado", () => {
    expect(
      isOnboardingFinished(
        {
          vertical: "shop",
          kbCapturedAt: NOW,
          templatesCompletedAt: NOW,
        },
        allConnected,
      ),
    ).toBe(true);
  });

  it("vertical confirmada sin business → pendiente", () => {
    expect(
      isOnboardingFinished({ vertical: "shop" }, allConnected),
    ).toBe(false);
  });

  it("todos los demás pasos sin templatesCompletedAt → pendiente", () => {
    expect(
      isOnboardingFinished(
        { vertical: "shop", kbCapturedAt: NOW },
        allConnected,
      ),
    ).toBe(false);
  });

  it("skipped → terminado aunque falten pasos", () => {
    expect(isOnboardingFinished({ skipped: true }, { whatsapp: false, payments: false })).toBe(
      true,
    );
  });

  it("conexiones solas sin vertical → pendiente", () => {
    expect(isOnboardingFinished({}, allConnected)).toBe(false);
  });
});

describe("withVerticalCompleted / withSkipped — transiciones puras", () => {
  it("withVerticalCompleted setea vertical, businessName, completedAt y businessPending", () => {
    const next = withVerticalCompleted({}, "classes", "  Yoga Norte  ", NOW);
    expect(next).toEqual({
      vertical: "classes",
      businessName: "Yoga Norte",
      completedAt: NOW,
      businessPending: true,
    });
  });

  it("withVerticalCompleted con business ya capturado no marca businessPending", () => {
    const next = withVerticalCompleted(
      { kbCapturedAt: "2027-01-02T00:00:00Z", businessPending: true },
      "gym",
      "Gym Norte",
      NOW,
    );
    expect(next.businessPending).toBeUndefined();
    expect(next.kbCapturedAt).toBe("2027-01-02T00:00:00Z");
  });

  it("withVerticalCompleted preserva campos previos y es inmutable", () => {
    const prev = { skipped: true, businessName: "Viejo" };
    const next = withVerticalCompleted(prev, "gym", "Nuevo", NOW);
    expect(prev).toEqual({ skipped: true, businessName: "Viejo" });
    expect(next.businessName).toBe("Nuevo");
    expect(next.vertical).toBe("gym");
  });

  it("businessName vacío → null (no persiste string en blanco)", () => {
    const next = withVerticalCompleted({}, "clinic", "   ", NOW);
    expect(next.businessName ?? null).toBeNull();
  });

  it("withSkipped marca skipped + completedAt", () => {
    expect(withSkipped({}, NOW)).toEqual({ skipped: true, completedAt: NOW });
  });

  it("withTemplatesCompleted setea el marker, limpia templatesPending y es idempotente", () => {
    const prev = { vertical: "gym" as const, templatesPending: true };
    const next = withTemplatesCompleted(prev, NOW);
    expect(next).toEqual({ vertical: "gym", templatesCompletedAt: NOW });
    expect(prev).toEqual({ vertical: "gym", templatesPending: true });
    expect(
      withTemplatesCompleted(
        { templatesCompletedAt: "2027-01-01T00:00:00Z" },
        NOW,
      ),
    ).toEqual({ templatesCompletedAt: "2027-01-01T00:00:00Z" });
  });

  // K2c FIX 1a: skip DESPUÉS de cerrado es no-op — ni pisa el
  // completedAt de la confirmación ni le agrega skipped encima.
  it("skip después de vertical confirmada → no-op (no toca completedAt ni agrega skipped)", () => {
    const completed = {
      vertical: "gym" as const,
      businessName: "Gym Norte",
      completedAt: "2027-01-01T00:00:00Z",
    };
    const next = withSkipped(completed, NOW);
    expect(next).toEqual(completed);
    expect(next.skipped).toBeUndefined();
    expect(next.completedAt).toBe("2027-01-01T00:00:00Z");
  });

  it("skip con vertical + businessPending → cierra y limpia el marker", () => {
    const pending = {
      vertical: "gym" as const,
      completedAt: "2027-01-01T00:00:00Z",
      businessPending: true,
    };
    const next = withSkipped(pending, NOW);
    expect(next).toEqual({ vertical: "gym", skipped: true, completedAt: NOW });
    expect(next.businessPending).toBeUndefined();
  });

  it("skip limpia templatesPending", () => {
    const pending = {
      vertical: "gym" as const,
      templatesPending: true,
      kbCapturedAt: NOW,
    };
    const next = withSkipped(pending, NOW + "1");
    expect(next.templatesPending).toBeUndefined();
    expect(next.skipped).toBe(true);
  });

  it("withTemplateSuggestions guarda, reemplaza y limpia; without filtra por nombre", () => {
    const suggestion = {
      slug: "recordatorio_cita",
      name: "recordatorio_cita",
      title: "Recordatorio de cita",
      description: "Recuerda la cita",
      category: "Utility" as const,
      language: "es_CO",
      body_text: "Hola {{1}}",
      sample_values: { body: ["Ana"] },
    };
    const stored = withTemplateSuggestions({ vertical: "gym" }, {
      generatedAt: NOW,
      language: "es_CO",
      sourceHash: "hash-1",
      items: [suggestion],
    });
    expect(stored.templateSuggestions?.items).toHaveLength(1);

    const removed = withoutTemplateSuggestions(stored, ["recordatorio_cita"]);
    expect(removed.templateSuggestions).toBeUndefined();
    expect(stored.templateSuggestions?.items).toHaveLength(1);

    const kept = withoutTemplateSuggestions(stored, ["otra"]);
    expect(kept).toBe(stored);
    expect(withTemplateSuggestions(stored, undefined)).toEqual({
      vertical: "gym",
    });
  });

  it("skip después de skip → no-op (completedAt original intacto)", () => {
    const skipped = { skipped: true, completedAt: "2027-01-01T00:00:00Z" };
    const next = withSkipped(skipped, NOW);
    expect(next).toEqual(skipped);
    expect(next.completedAt).toBe("2027-01-01T00:00:00Z");
  });
});

describe("withBusinessCaptured", () => {
  it("guarda descripción, perfil, ids deduplicados y kbCapturedAt", () => {
    const next = withBusinessCaptured(
      { vertical: "shop", knowledgeDocIds: ["doc-old"] },
      {
        businessDescription: "  Vendemos café  ",
        businessProfile: {
          whatYouSell: "Café",
          prices: "5.000",
          faq: ["¿Tostado?"],
        },
      },
      ["doc-new", "doc-old"],
      NOW,
    );
    expect(next).toEqual({
      vertical: "shop",
      businessDescription: "Vendemos café",
      businessProfile: {
        whatYouSell: "Café",
        prices: "5.000",
        faq: ["¿Tostado?"],
      },
      knowledgeDocIds: ["doc-old", "doc-new"],
      kbCapturedAt: NOW,
      templatesPending: true,
    });
  });

  it("no marca templatesPending si las plantillas ya se completaron", () => {
    const next = withBusinessCaptured(
      { templatesCompletedAt: "2027-01-01T00:00:00Z" },
      { businessDescription: "Vendemos café" },
      ["doc-1"],
      NOW,
    );
    expect(next.templatesPending).toBeUndefined();
    expect(next.templatesCompletedAt).toBe("2027-01-01T00:00:00Z");
  });

  it("guarda websiteUrl válida y no pisa la previa si no viene en el payload", () => {
    const next = withBusinessCaptured(
      {},
      { websiteUrl: "  https://katycabakery.co  " },
      ["doc-web"],
      NOW,
    );
    expect(next.websiteUrl).toBe("https://katycabakery.co");

    const preserved = withBusinessCaptured(
      { websiteUrl: "https://katycabakery.co" },
      { businessProfile: { hours: "9 a 5" } },
      ["doc-2"],
      NOW,
    );
    expect(preserved.websiteUrl).toBe("https://katycabakery.co");

    const invalid = withBusinessCaptured(
      { websiteUrl: "https://katycabakery.co" },
      { websiteUrl: "javascript:alert(1)" },
      ["doc-3"],
      NOW,
    );
    expect(invalid.websiteUrl).toBe("https://katycabakery.co");
  });

  it("limpia businessPending y marca templatesPending al capturar el negocio", () => {
    const next = withBusinessCaptured(
      { vertical: "shop", completedAt: NOW, businessPending: true },
      { businessDescription: "Vendemos café" },
      ["doc-1"],
      NOW,
    );
    expect(next.businessPending).toBeUndefined();
    expect(next.kbCapturedAt).toBe(NOW);
    expect(next.templatesPending).toBe(true);
  });

  it("no pisa la descripción previa si el nuevo payload no la trae", () => {
    const next = withBusinessCaptured(
      { businessDescription: "Vieja" },
      { businessProfile: { hours: "9 a 5" } },
      ["doc-2"],
      NOW,
    );
    expect(next.businessDescription).toBe("Vieja");
    expect(next.businessProfile).toEqual({ hours: "9 a 5" });
    expect(next.knowledgeDocIds).toEqual(["doc-2"]);
  });
});

describe("isOnboardingFinished — completedAt huérfano (K2c FIX 1b)", () => {
  it("completedAt sin vertical y sin skipped → SIGUE pendiente", () => {
    expect(
      isOnboardingFinished(
        { completedAt: "2027-01-01T00:00:00Z" },
        { whatsapp: true, payments: true },
      ),
    ).toBe(false);
  });

  it("completedAt huérfano con pasos sin conectar → pendiente", () => {
    expect(
      isOnboardingFinished(
        { completedAt: "2027-01-01T00:00:00Z" },
        { whatsapp: false, payments: false },
      ),
    ).toBe(false);
  });
});
