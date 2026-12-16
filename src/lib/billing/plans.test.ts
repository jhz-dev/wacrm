/**
 * El catálogo TS (`plans.ts`) es el espejo del seed de la migración 061.
 * La DB sigue siendo la fuente de verdad en runtime; este test garantiza
 * que el espejo no deriva: parsea el INSERT del seed y compara plan por
 * plan (precios, módulos, límites) contra el catálogo.
 *
 * Molde: `billing-migration.test.ts` (misma técnica de parseo estático).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { PLANS, TRIAL_DAYS, getPlan } from "./plans";
import { isModuleId, isPlanId } from "./types";

const seedSql = readFileSync(
  join(process.cwd(), "supabase", "migrations", "073_billing_saas.sql"),
  "utf8",
);
// El seed vigente de límites IA es el último re-seed (092); 089 queda
// como historia de la creación de las columnas.
const aiSeedSql = readFileSync(
  join(process.cwd(), "supabase", "migrations", "092_ai_quota_tiers.sql"),
  "utf8",
);
// Precio vigente de Business tras 096 (el seed base sigue en 073).
const priceSql = readFileSync(
  join(process.cwd(), "supabase", "migrations", "096_business_price_249k.sql"),
  "utf8",
);

/** Filas del seed: ('id', 'Name', monthly, yearly, '{mods}', maxAgents, maxConv, sort) */
function seedRows(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const re =
    /\('(\w+)',\s*'([^']+)',\s*(\d+),\s*(\d+|NULL),\s*'\{([^}]*)\}',\s*(\d+|NULL),\s*(\d+|NULL),\s*(\d+)\)/gi;
  for (const m of seedSql.matchAll(re)) {
    out[m[1]] = m.slice(2);
  }
  return out;
}

/** UPDATE de precios de 096 por plan: { business: { monthly, yearly } } */
function priceOverrides(): Record<
  string,
  { monthly: string; yearly: string }
> {
  const out: Record<string, { monthly: string; yearly: string }> = {};
  const re =
    /UPDATE plans\s+SET\s+price_cop_monthly\s*=\s*(\d+),\s*price_cop_yearly\s*=\s*(\d+)\s+WHERE id = '(\w+)';/gi;
  for (const m of priceSql.matchAll(re)) {
    out[m[3]] = { monthly: m[1], yearly: m[2] };
  }
  return out;
}

/** UPDATE de límites IA de 089 por plan:
 *  { starter: { conversations: '5', messages: '500', perConversation: '100' }, ... }
 *  NULL se conserva como string 'NULL' para comparar contra el catálogo. */
function aiSeedRows(): Record<
  string,
  { conversations: string; messages: string; perConversation: string }
> {
  const out: Record<
    string,
    { conversations: string; messages: string; perConversation: string }
  > = {};
  const re =
    /UPDATE plans\s+SET\s+ai_conversations_mo\s*=\s*(\d+|NULL),\s*ai_messages_mo\s*=\s*(\d+|NULL),\s*ai_max_per_conversation\s*=\s*(\d+|NULL)\s+WHERE id = '(\w+)';/gi;
  for (const m of aiSeedSql.matchAll(re)) {
    out[m[4]] = {
      conversations: m[1],
      messages: m[2],
      perConversation: m[3],
    };
  }
  return out;
}

describe("catálogo de planes (espejo del seed 061)", () => {
  it("el seed de la migración contiene exactamente los 3 planes del catálogo", () => {
    const rows = seedRows();
    expect(Object.keys(rows).sort()).toEqual(
      PLANS.map((p) => p.id).sort(),
    );
  });

  it.each(PLANS.map((p) => [p.id, p] as const))(
    "%s replica precios, módulos y límites del seed",
    (id, plan) => {
      const row = seedRows()[id];
      expect(row, `plan ${id} ausente del seed`).toBeDefined();
      const [name, seedMonthly, seedYearly, modules, maxAgents, maxConv] = row;
      const override = priceOverrides()[id];
      const monthly = override?.monthly ?? seedMonthly;
      const yearly = override?.yearly ?? seedYearly;
      expect(plan.name).toBe(name);
      expect(plan.priceCopMonthly).toBe(Number(monthly));
      expect(plan.priceCopYearly).toBe(
        yearly === "NULL" ? null : Number(yearly),
      );
      expect(plan.modules).toEqual(modules.split(","));
      expect(plan.maxAgents).toBe(
        maxAgents === "NULL" ? null : Number(maxAgents),
      );
      expect(plan.maxConversationsMo).toBe(
        maxConv === "NULL" ? null : Number(maxConv),
      );
    },
  );

  it.each(PLANS.map((p) => [p.id, p] as const))(
    "%s replica los límites de IA del seed vigente de 092",
    (id, plan) => {
      const row = aiSeedRows()[id];
      expect(row, `límites IA del plan ${id} ausentes en 092`).toBeDefined();
      const parse = (v: string) => (v === "NULL" ? null : Number(v));
      expect(plan.aiConversationsMo).toBe(parse(row.conversations));
      expect(plan.aiMessagesMo).toBe(parse(row.messages));
      expect(plan.aiMaxPerConversation).toBe(parse(row.perConversation));
    },
  );

  it("límites de IA por tier: Starter 30/NULL/10, Pro 100/NULL/10, Business NULL/10000/10", () => {
    expect(getPlan("starter")).toMatchObject({
      aiConversationsMo: 30,
      aiMessagesMo: null,
      aiMaxPerConversation: 10,
    });
    expect(getPlan("pro")).toMatchObject({
      aiConversationsMo: 100,
      aiMessagesMo: null,
      aiMaxPerConversation: 10,
    });
    // Business: conversaciones ilimitadas (NULL), 10000 fair-use interno
    // de mensajes y 10 por conversación (override por cuenta 1..50).
    expect(getPlan("business")).toMatchObject({
      aiConversationsMo: null,
      aiMessagesMo: 10_000,
      aiMaxPerConversation: 10,
    });
  });

  it("los días de trial por tier son 15 Starter / 20 Pro y Business (D3)", () => {
    expect(TRIAL_DAYS).toEqual({ starter: 15, pro: 20, business: 20 });
    // Y la migración 061 (start_trial) codifica los mismos valores.
    expect(seedSql).toMatch(/target_plan = 'starter' THEN 15 ELSE 20 END/);
  });

  it("getPlan resuelve por id y devuelve undefined para ids desconocidos", () => {
    expect(getPlan("pro")?.id).toBe("pro");
    expect(getPlan("enterprise" as never)).toBeUndefined();
  });

  it("los módulos del catálogo son ModuleIds válidos", () => {
    for (const plan of PLANS) {
      for (const mod of plan.modules) {
        expect(isModuleId(mod)).toBe(true);
      }
    }
    expect(isModuleId("nómina")).toBe(false);
    expect(isPlanId("starter")).toBe(true);
    expect(isPlanId("gold")).toBe(false);
  });

  it("starter ya incluye el money loop (crm_ai + collections) — D1", () => {
    const starter = getPlan("starter");
    expect(starter?.modules).toEqual(["crm_ai", "collections"]);
  });

  it("096 fija Business en 249.000 COP/mes y 2.490.000 COP/año solo para business", () => {
    expect(priceOverrides()).toEqual({
      business: { monthly: "249000", yearly: "2490000" },
    });
    expect(getPlan("business")).toMatchObject({
      priceCopMonthly: 249_000,
      priceCopYearly: 2_490_000,
    });
    expect(getPlan("starter")).toMatchObject({
      priceCopMonthly: 90_000,
      priceCopYearly: 900_000,
    });
    expect(getPlan("pro")).toMatchObject({
      priceCopMonthly: 150_000,
      priceCopYearly: 1_500_000,
    });
  });
});
