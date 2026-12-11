/**
 * confirmVertical — orquestación del paso 3 del wizard (T5.2).
 *
 * Al confirmar la vertical corren DOS acciones best-effort y el
 * marcado del paso:
 *   1. clonar la plantilla de flow de la vertical vía la API
 *      existente (POST /api/flows con template_slug=vertical_<slug>),
 *   2. sembrar la KB inicial + marcar el paso completo vía
 *      POST /api/onboarding (seedVerticalKnowledge corre server-side,
 *      también best-effort),
 * y NINGUNO de los dos puede romper el wizard: un fallo se absorbe y
 * se reporta en el resultado (`cloned`/`completed`/`errors`) para que
 * la UI lo degrade con honestidad en vez de colgar.
 *
 * Extraída del componente para testearla sin DOM: las acciones se
 * inyectan (fetch real en el wizard, fakes acá).
 */
import { describe, expect, it, vi } from "vitest";

import { confirmVertical, verticalTemplateSlug } from "./confirm-vertical";

describe("verticalTemplateSlug", () => {
  it.each([
    ["gym", "vertical_gym"],
    ["classes", "vertical_classes"],
    ["clinic", "vertical_clinic"],
    ["shop", "vertical_shop"],
  ] as const)("%s → %s (slugs de flows/templates.ts)", (vertical, slug) => {
    expect(verticalTemplateSlug(vertical)).toBe(slug);
  });
});

describe("confirmVertical — camino feliz", () => {
  it("clona la plantilla con el slug de la vertical y completa con vertical+businessName", async () => {
    const cloneFlowTemplate = vi.fn(async () => undefined);
    const completeVertical = vi.fn(async () => undefined);

    const result = await confirmVertical({
      vertical: "clinic",
      businessName: "Consultorio Dra. Ruiz",
      cloneFlowTemplate,
      completeVertical,
    });

    expect(cloneFlowTemplate).toHaveBeenCalledWith("vertical_clinic");
    expect(completeVertical).toHaveBeenCalledWith(
      "clinic",
      "Consultorio Dra. Ruiz",
    );
    expect(result).toEqual({ cloned: true, completed: true, errors: [] });
  });
});

describe("confirmVertical — idempotencia del clonado (L4)", () => {
  it("alreadyConfirmed → NO clona (POST /api/flows inserta un draft nuevo por llamada) y completa igual", async () => {
    const cloneFlowTemplate = vi.fn(async () => undefined);
    const completeVertical = vi.fn(async () => undefined);

    const result = await confirmVertical({
      vertical: "gym",
      businessName: "Gym Norte",
      alreadyConfirmed: true,
      cloneFlowTemplate,
      completeVertical,
    });

    expect(cloneFlowTemplate).not.toHaveBeenCalled();
    expect(completeVertical).toHaveBeenCalledWith("gym", "Gym Norte");
    expect(result).toEqual({ cloned: true, completed: true, errors: [] });
  });

  it("doble confirmación de la misma vertical → UN solo flow clonado", async () => {
    let clonedFlows = 0;
    const actions = {
      cloneFlowTemplate: vi.fn(async () => {
        clonedFlows += 1;
      }),
      completeVertical: vi.fn(async () => undefined),
    };

    // Primera confirmación: la cuenta no tenía vertical → clona.
    await confirmVertical({ vertical: "clinic", businessName: "C", ...actions });
    expect(clonedFlows).toBe(1);

    // Reintento (doble click, segunda pestaña, retry tras partial):
    // el wizard ya vio state.vertical='clinic' → alreadyConfirmed.
    await confirmVertical({
      vertical: "clinic",
      businessName: "C",
      alreadyConfirmed: true,
      ...actions,
    });
    expect(clonedFlows).toBe(1);
  });

  it("alreadyConfirmed ausente/false → clona (camino por defecto intacto)", async () => {
    const cloneFlowTemplate = vi.fn(async () => undefined);
    await confirmVertical({
      vertical: "shop",
      businessName: "S",
      cloneFlowTemplate,
      completeVertical: vi.fn(async () => undefined),
    });
    expect(cloneFlowTemplate).toHaveBeenCalledWith("vertical_shop");
  });
});

describe("confirmVertical — fallos absorbidos (best-effort)", () => {
  it("clone roto → igual completa el paso y reporta el fallo", async () => {
    const completeVertical = vi.fn(async () => undefined);
    const result = await confirmVertical({
      vertical: "gym",
      businessName: "Gym Norte",
      cloneFlowTemplate: vi.fn(async () => {
        throw new Error("flows 500");
      }),
      completeVertical,
    });
    expect(result.cloned).toBe(false);
    expect(result.completed).toBe(true);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("flows 500");
    expect(completeVertical).toHaveBeenCalledOnce();
  });

  it("complete roto → igual reporta cloned=true y el fallo", async () => {
    const cloneFlowTemplate = vi.fn(async () => undefined);
    const result = await confirmVertical({
      vertical: "shop",
      businessName: "Tienda",
      cloneFlowTemplate,
      completeVertical: vi.fn(async () => {
        throw new Error("onboarding 502");
      }),
    });
    expect(result.cloned).toBe(true);
    expect(result.completed).toBe(false);
    expect(result.errors[0]).toContain("onboarding 502");
  });

  it("ambos rotos → nunca lanza, dos errores, wizard puede continuar", async () => {
    const result = await confirmVertical({
      vertical: "classes",
      businessName: "Yoga",
      cloneFlowTemplate: vi.fn(async () => {
        throw new Error("red caída");
      }),
      completeVertical: vi.fn(async () => {
        throw new Error("red caída");
      }),
    });
    expect(result).toMatchObject({ cloned: false, completed: false });
    expect(result.errors).toHaveLength(2);
  });

  it("errores no-Error se stringifican sin romper", async () => {
    const result = await confirmVertical({
      vertical: "gym",
      businessName: "Gym",
      cloneFlowTemplate: vi.fn(async () => {
        throw { weird: true }; // eslint-disable-line @typescript-eslint/only-throw-error
      }),
      completeVertical: vi.fn(async () => undefined),
    });
    expect(result.cloned).toBe(false);
    expect(typeof result.errors[0]).toBe("string");
  });

  it("el clone corre ANTES del complete (si el clone cuelga, el paso igual se completa después)", async () => {
    const order: string[] = [];
    await confirmVertical({
      vertical: "clinic",
      businessName: "C",
      cloneFlowTemplate: vi.fn(async () => {
        order.push("clone");
      }),
      completeVertical: vi.fn(async () => {
        order.push("complete");
      }),
    });
    expect(order).toEqual(["clone", "complete"]);
  });
});
