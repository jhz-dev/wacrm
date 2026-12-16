// ============================================================
// Catálogo de planes del landing — los números deben coincidir con
// los seeds de las migraciones 061/089/092 (la fuente de verdad) y
// con el espejo del app (src/lib/billing/plans.ts, cuya paridad con
// las migraciones garantiza plans.test.ts allá). Este test fija los
// valores en la landing para que un cambio manual acá — o un drift
// del espejo del app que se copie sin actualizar — falle en CI en
// vez de publicar precios o límites equivocados en el sitio público.
// ============================================================
import { describe, expect, it } from "vitest";

import { PLANS, TRIAL_DAYS } from "./plans";
import { MODULE_IDS, PLAN_IDS, isModuleId, isPlanId } from "./types";

describe("catálogo espejo del seed 061 (landing)", () => {
  it("trial por tier (D3): 15 starter, 20 pro/business", () => {
    expect(TRIAL_DAYS).toEqual({ starter: 15, pro: 20, business: 20 });
  });

  it("precios COP exactos del seed 061 (mensual y anual ≈ 10×, D2)", () => {
    expect(
      PLANS.map((p) => [p.id, p.priceCopMonthly, p.priceCopYearly])
    ).toEqual([
      ["starter", 90_000, 900_000],
      ["pro", 150_000, 1_500_000],
      ["business", 249_000, 2_490_000],
    ]);
  });

  it("módulos por tier (D1) y límites de asientos/WhatsApp", () => {
    expect(PLANS.map((p) => p.modules)).toEqual([
      ["crm_ai", "collections"],
      ["crm_ai", "collections", "scheduling"],
      ["crm_ai", "collections", "scheduling", "dian", "parser"],
    ]);
    expect(PLANS.map((p) => p.maxAgents)).toEqual([2, null, null]);
    expect(PLANS.map((p) => p.maxConversationsMo)).toEqual([1_000, null, null]);
  });

  it("límites IA aprobados (092/093): 30/100/ilimitado y 10 respuestas por conversación", () => {
    expect(PLANS.map((p) => p.aiConversationsMo)).toEqual([30, 100, null]);
    // aiMessagesMo es el cap interno fair-use de Business: no se publica en copy.
    expect(PLANS.map((p) => p.aiMessagesMo)).toEqual([null, null, 10_000]);
    expect(PLANS.map((p) => p.aiMaxPerConversation)).toEqual([10, 10, 10]);
  });

  it("ids de plan y módulo idénticos a los enums de 061", () => {
    expect(PLAN_IDS).toEqual(["starter", "pro", "business"] as const);
    expect(MODULE_IDS).toEqual([
      "crm_ai",
      "collections",
      "scheduling",
      "dian",
      "parser",
    ] as const);
    expect(isPlanId("starter")).toBe(true);
    expect(isPlanId("gold")).toBe(false);
    expect(isModuleId("crm_ai")).toBe(true);
    expect(isModuleId("nómina")).toBe(false);
  });
});
