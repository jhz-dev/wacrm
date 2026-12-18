/**
 * Lógica del wizard de onboarding extraída del componente (T5.2):
 * navegación de pasos, adapters HTTP (fetch de estado, skip, clonado
 * de plantilla y confirmación de vertical) y el cableado con
 * confirmVertical. Todo inyectando `fetch`, sin DOM.
 */
import { describe, expect, it, vi } from "vitest";

import { confirmVertical } from "./confirm-vertical";
import {
  completeTemplatesStep,
  fetchOnboarding,
  firstPendingStep,
  makeVerticalConfirmActions,
  parseOnboardingSnapshot,
  skipOnboarding,
} from "./wizard";
import { stepStatus } from "./state";

function jsonResponse(body: unknown, ok = true, status = 200) {
  return Promise.resolve({
    ok,
    status,
    json: async () => body,
  } as Response);
}

const SNAPSHOT_BODY = {
  state: { vertical: "gym", completedAt: "2027-01-01T00:00:00Z" },
  detected: { whatsapp: true, payments: false },
  accountName: "Gym Norte",
  finished: false,
};

describe("parseOnboardingSnapshot", () => {
  it("respuesta válida → snapshot con estado normalizado", () => {
    const snap = parseOnboardingSnapshot(SNAPSHOT_BODY);
    expect(snap).toEqual({
      state: { vertical: "gym", completedAt: "2027-01-01T00:00:00Z" },
      detected: { whatsapp: true, payments: false },
      accountName: "Gym Norte",
      finished: false,
      plan: null,
    });
  });

  it("parsea el plan tolerante (Business + enforcement + override) y tolera ausencia/basura", () => {
    const snap = parseOnboardingSnapshot({
      ...SNAPSHOT_BODY,
      plan: {
        id: "business",
        name: "Business",
        is_business: true,
        enforcement_enabled: true,
        plan_max_per_conversation: 10,
        max_per_conversation_override: 25,
        effective_max_per_conversation: 25,
      },
    });
    expect(snap?.plan).toEqual({
      id: "business",
      name: "Business",
      is_business: true,
      enforcement_enabled: true,
      plan_max_per_conversation: 10,
      max_per_conversation_override: 25,
      effective_max_per_conversation: 25,
    });

    const garbage = parseOnboardingSnapshot({
      ...SNAPSHOT_BODY,
      plan: { id: "", name: 42 },
    });
    expect(garbage?.plan).toBeNull();

    const partial = parseOnboardingSnapshot({
      ...SNAPSHOT_BODY,
      plan: {
        id: "business",
        is_business: true,
        enforcement_enabled: true,
        plan_max_per_conversation: 10,
        max_per_conversation_override: 999,
      },
    });
    expect(partial?.plan).toEqual({
      id: "business",
      name: "business",
      is_business: true,
      enforcement_enabled: true,
      plan_max_per_conversation: 10,
      max_per_conversation_override: null,
      effective_max_per_conversation: 10,
    });
  });

  it("estado basura dentro de una respuesta válida → se normaliza", () => {
    const snap = parseOnboardingSnapshot({
      ...SNAPSHOT_BODY,
      state: { vertical: "no-existe" },
    });
    expect(snap?.state).toEqual({});
  });

  it("cuerpos inválidos → null (no lanza)", () => {
    expect(parseOnboardingSnapshot(null)).toBeNull();
    expect(parseOnboardingSnapshot("x")).toBeNull();
    expect(parseOnboardingSnapshot({ state: {} })).toBeNull();
    expect(
      parseOnboardingSnapshot({ detected: { whatsapp: true, payments: true } }),
    ).toBeNull();
  });

  it("detected coerciona a booleanos; finished default false", () => {
    const snap = parseOnboardingSnapshot({
      state: {},
      detected: { whatsapp: "yes", payments: null },
      accountName: 42,
    });
    expect(snap?.detected).toEqual({ whatsapp: false, payments: false });
    expect(snap?.finished).toBe(false);
    expect(snap?.accountName).toBe("");
  });
});

describe("fetchOnboarding", () => {
  it("GET /api/onboarding → snapshot", async () => {
    const fetchImpl = vi.fn(() => jsonResponse(SNAPSHOT_BODY));
    const snap = await fetchOnboarding(fetchImpl as unknown as typeof fetch);
    expect(fetchImpl).toHaveBeenCalledWith("/api/onboarding");
    expect(snap?.accountName).toBe("Gym Norte");
  });

  it("respuesta no-ok → lanza", async () => {
    const fetchImpl = vi.fn(() => jsonResponse({ error: "boom" }, false, 500));
    await expect(
      fetchOnboarding(fetchImpl as unknown as typeof fetch),
    ).rejects.toThrow();
  });

  it("cuerpo inesperado → lanza", async () => {
    const fetchImpl = vi.fn(() => jsonResponse({ nope: true }));
    await expect(
      fetchOnboarding(fetchImpl as unknown as typeof fetch),
    ).rejects.toThrow();
  });
});

describe("skipOnboarding", () => {
  it("POST /api/onboarding {skipped:true}", async () => {
    const fetchImpl = vi.fn(() => jsonResponse({ state: { skipped: true } }));
    await skipOnboarding(fetchImpl as unknown as typeof fetch);
    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/onboarding",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ skipped: true }),
      }),
    );
  });

  it("respuesta no-ok → lanza", async () => {
    const fetchImpl = vi.fn(() => jsonResponse({ error: "x" }, false, 403));
    await expect(
      skipOnboarding(fetchImpl as unknown as typeof fetch),
    ).rejects.toThrow();
  });
});

describe("completeTemplatesStep", () => {
  it("POST /api/onboarding {templatesCompleted:true}", async () => {
    const fetchImpl = vi.fn(() =>
      jsonResponse({ state: { templatesCompletedAt: "2027-01-01T00:00:00Z" } }),
    );
    await completeTemplatesStep(fetchImpl as unknown as typeof fetch);
    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/onboarding",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ templatesCompleted: true }),
      }),
    );
  });

  it("respuesta no-ok → lanza", async () => {
    const fetchImpl = vi.fn(() => jsonResponse({ error: "x" }, false, 403));
    await expect(
      completeTemplatesStep(fetchImpl as unknown as typeof fetch),
    ).rejects.toThrow();
  });
});

describe("makeVerticalConfirmActions", () => {
  it("cloneFlowTemplate → POST /api/flows con template_slug", async () => {
    const fetchImpl = vi.fn(() => jsonResponse({ flow: { id: "f1" } }));
    const actions = makeVerticalConfirmActions(
      fetchImpl as unknown as typeof fetch,
    );
    await actions.cloneFlowTemplate("vertical_clinic");
    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/flows",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ template_slug: "vertical_clinic" }),
      }),
    );
  });

  it("completeVertical → POST /api/onboarding con vertical+businessName", async () => {
    const fetchImpl = vi.fn(() => jsonResponse({ state: {} }));
    const actions = makeVerticalConfirmActions(
      fetchImpl as unknown as typeof fetch,
    );
    await actions.completeVertical("shop", "Tienda Centro");
    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/onboarding",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          vertical: "shop",
          businessName: "Tienda Centro",
        }),
      }),
    );
  });

  it("no-ok → lanza con el error del server", async () => {
    const fetchImpl = vi.fn(() =>
      jsonResponse({ error: "Unknown template_slug" }, false, 400),
    );
    const actions = makeVerticalConfirmActions(
      fetchImpl as unknown as typeof fetch,
    );
    await expect(actions.cloneFlowTemplate("vertical_x")).rejects.toThrow(
      /Unknown template_slug/,
    );
  });
});

describe("cableado con confirmVertical", () => {
  it("acciones reales + servers rotos → fallos absorbidos, nunca lanza", async () => {
    const fetchImpl = vi.fn(() => jsonResponse({ error: "caído" }, false, 500));
    const actions = makeVerticalConfirmActions(
      fetchImpl as unknown as typeof fetch,
    );
    const result = await confirmVertical({
      vertical: "gym",
      businessName: "Gym Norte",
      ...actions,
    });
    expect(result.cloned).toBe(false);
    expect(result.completed).toBe(false);
    expect(result.errors).toHaveLength(2);
  });

  it("camino feliz end-to-end (fetch fake) → cloned+completed", async () => {
    const fetchImpl = vi.fn((url: string) =>
      jsonResponse(url === "/api/flows" ? { flow: { id: "f1" } } : { state: {} }),
    );
    const actions = makeVerticalConfirmActions(
      fetchImpl as unknown as typeof fetch,
    );
    const result = await confirmVertical({
      vertical: "classes",
      businessName: "Yoga",
      ...actions,
    });
    expect(result).toEqual({ cloned: true, completed: true, errors: [] });
  });
});

describe("firstPendingStep", () => {
  it("devuelve el primer paso sin done, o null si todo está completo", () => {
    expect(
      firstPendingStep(
        stepStatus({}, { whatsapp: true, payments: false }),
      ),
    ).toBe("payments");
    expect(
      firstPendingStep(
        stepStatus({ vertical: "gym" }, { whatsapp: true, payments: true }),
      ),
    ).toBe("business");
    expect(
      firstPendingStep(
        stepStatus(
          {
            vertical: "gym",
            kbCapturedAt: "2027-01-01T00:00:00Z",
            templatesPending: true,
          },
          { whatsapp: true, payments: true },
        ),
      ),
    ).toBe("templates");
    expect(
      firstPendingStep(
        stepStatus(
          {
            vertical: "gym",
            templatesCompletedAt: "2027-01-01T00:00:00Z",
            kbCapturedAt: "2027-01-01T00:00:00Z",
          },
          { whatsapp: true, payments: true },
        ),
      ),
    ).toBeNull();
    expect(firstPendingStep([])).toBeNull();
  });
});
