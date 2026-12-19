// ============================================================
// Catálogo de planes del landing — los números deben coincidir con
// el seed de la migración 106 y con el espejo del app
// (src/lib/billing/plans.ts, cuya paridad con las migraciones
// garantiza plans.test.ts allá). Este test fija los valores en la
// landing para que cualquier drift falle en CI.
// ============================================================
import { describe, expect, it } from "vitest";

import { PLANS, TRIAL_DAYS } from "./plans";
import { MODULE_IDS, PLAN_IDS, isModuleId, isPlanId } from "./types";

describe("catálogo espejo de 106 (landing)", () => {
  it("trial por tier: 0 free, 15 starter, 20 pro/business", () => {
    expect(TRIAL_DAYS).toEqual({
      free: 0,
      starter: 15,
      pro: 20,
      business: 20,
    });
  });

  it("precios COP exactos de 106+111 (mensual y anual 11×, 1 mes gratis)", () => {
    expect(
      PLANS.map((p) => [p.id, p.priceCopMonthly, p.priceCopYearly])
    ).toEqual([
      ["free", 0, 0],
      ["starter", 90_000, 990_000],
      ["pro", 150_000, 1_650_000],
      ["business", 249_000, 2_739_000],
    ]);
    for (const plan of PLANS.filter((p) => !p.isFree)) {
      expect(plan.priceCopYearly).toBe(plan.priceCopMonthly * 11);
    }
  });

  it("módulos por tier y límites de asientos/WhatsApp", () => {
    expect(PLANS.map((p) => p.modules)).toEqual([
      ["crm_ai"],
      ["crm_ai", "collections"],
      ["crm_ai", "collections", "scheduling", "broadcasts"],
      ["crm_ai", "collections", "scheduling", "dian", "parser", "broadcasts"],
    ]);
    expect(PLANS.map((p) => p.maxAgents)).toEqual([1, 2, 5, null]);
    expect(PLANS.map((p) => p.maxConversationsMo)).toEqual([50, 200, 500, null]);
    expect(PLANS.map((p) => p.maxBroadcastsMo)).toEqual([0, 0, 20, null]);
  });

  it("límites IA y flags de política (Free/Starter/Pro/Business híbrido)", () => {
    expect(PLANS.map((p) => p.aiConversationsMo)).toEqual([5, 30, 100, null]);
    // aiMessagesMo es el cap interno fair-use de Business: no se publica en copy.
    expect(PLANS.map((p) => p.aiMessagesMo)).toEqual([null, null, null, 10_000]);
    expect(PLANS.map((p) => p.aiMaxPerConversation)).toEqual([10, 10, 10, 10]);
    expect(PLANS.map((p) => p.isFree)).toEqual([true, false, false, false]);
    expect(PLANS.map((p) => p.allowByok)).toEqual([false, false, false, true]);
    expect(PLANS.map((p) => p.allowAiPacks)).toEqual([false, true, true, false]);
    expect(PLANS.map((p) => p.includedSeats)).toEqual([1, 2, 5, 2]);
    expect(PLANS.map((p) => p.extraSeatPriceCopMonthly)).toEqual([
      null,
      null,
      null,
      69_000,
    ]);
    expect(PLANS.map((p) => p.extraSeatPriceCopYearly)).toEqual([
      null,
      null,
      null,
      759_000,
    ]);
  });

  it("ids de plan y módulo idénticos a 106", () => {
    expect(PLAN_IDS).toEqual([
      "free",
      "starter",
      "pro",
      "business",
    ] as const);
    expect(MODULE_IDS).toEqual([
      "crm_ai",
      "collections",
      "scheduling",
      "dian",
      "parser",
      "broadcasts",
    ] as const);
    expect(isPlanId("free")).toBe(true);
    expect(isPlanId("starter")).toBe(true);
    expect(isPlanId("gold")).toBe(false);
    expect(isModuleId("crm_ai")).toBe(true);
    expect(isModuleId("nómina")).toBe(false);
  });
});
