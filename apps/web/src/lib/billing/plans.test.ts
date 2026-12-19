/**
 * El catálogo TS (`plans.ts`) es el espejo del seed/UPDATE de la
 * migración 106. La DB sigue siendo la fuente de verdad en runtime;
 * este test garantiza que el espejo no deriva: parsea los valores de
 * 106 y los compara campo por campo contra el catálogo.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

import { PLANS, TRIAL_DAYS, getPlan } from "./plans";
import { isModuleId, isPlanId } from "./types";

const migrationSql = readFileSync(
  join(repoRoot(), "supabase", "migrations", "106_pricing_free_seats.sql"),
  "utf8",
);

const annualMigrationSql = readFileSync(
  join(repoRoot(), "supabase", "migrations", "111_annual_billing.sql"),
  "utf8",
);

const broadcastsMigrationSql = readFileSync(
  join(repoRoot(), "supabase", "migrations", "116_broadcasts_module.sql"),
  "utf8",
);

function splitTopLevel(input: string): string[] {
  const out: string[] = [];
  let current = "";
  let depth = 0;
  let quote = false;
  for (const ch of input) {
    if (ch === "'" && depth === 0) quote = !quote;
    if (!quote) {
      if (ch === "{" || ch === "(") depth++;
      if (ch === "}" || ch === ")") depth--;
      if (ch === "," && depth === 0) {
        out.push(current.trim());
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function sqlValue(raw: string): string | number | boolean | string[] | null {
  const v = raw.trim();
  if (v.toLowerCase() === "null") return null;
  if (v.toLowerCase() === "true") return true;
  if (v.toLowerCase() === "false") return false;
  if (v.startsWith("'{") && v.endsWith("}'")) {
    return v.slice(2, -2).split(",").filter(Boolean);
  }
  if (v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1);
  return Number(v);
}

function assignmentPlan(id: string): Record<string, string | number | boolean | string[] | null> {
  const blocks = migrationSql.split(/UPDATE plans SET/i).slice(1);
  for (const block of blocks) {
    const where = new RegExp(`^([\\s\\S]*?)WHERE id = '${id}';`, "i").exec(block);
    if (!where) continue;
    const out: Record<string, string | number | boolean | string[] | null> = {};
    for (const part of splitTopLevel(where[1])) {
      const idx = part.indexOf("=");
      if (idx === -1) continue;
      const key = part.slice(0, idx).trim();
      const value = part.slice(idx + 1).trim();
      out[key] = sqlValue(value);
    }
    return out;
  }
  throw new Error(`UPDATE for ${id} not found`);
}

function freeInsertPlan(): Record<string, string | number | boolean | string[] | null> {
  const match =
    /INSERT INTO plans \(([\s\S]*?)\) VALUES \(([\s\S]*?)\)\s*ON CONFLICT/i.exec(
      migrationSql,
    );
  if (!match) throw new Error("free INSERT not found");
  const cols = splitTopLevel(match[1]);
  const vals = splitTopLevel(match[2]);
  const out: Record<string, string | number | boolean | string[] | null> = {};
  cols.forEach((col, i) => {
    out[col.trim()] = sqlValue(vals[i] ?? "");
  });
  return out;
}

/** Overrides de precios anuales de la migración 111 (vigentes sobre 106). */
function annualOverrides(): Record<
  string,
  Record<string, string | number | boolean | string[] | null>
> {
  const out: Record<
    string,
    Record<string, string | number | boolean | string[] | null>
  > = {};
  const matches = annualMigrationSql.matchAll(
    /UPDATE plans SET([\s\S]*?)WHERE id = '(\w+)';/gi,
  );
  for (const match of matches) {
    const patch: Record<string, string | number | boolean | string[] | null> = {};
    for (const part of splitTopLevel(match[1])) {
      const idx = part.indexOf("=");
      if (idx === -1) continue;
      patch[part.slice(0, idx).trim()] = sqlValue(part.slice(idx + 1).trim());
    }
    out[match[2]] = { ...(out[match[2]] ?? {}), ...patch };
  }
  return out;
}

function broadcastOverrides(
  rows: Record<string, Record<string, string | number | boolean | string[] | null>>,
): void {
  // 116 appends `broadcasts` to Pro/Business modules via array_append.
  if (
    /UPDATE public\.plans[\s\S]*?array_append\(modules, 'broadcasts'\)[\s\S]*?WHERE id IN \('pro', 'business'\);/i.test(
      broadcastsMigrationSql,
    )
  ) {
    for (const id of ["pro", "business"]) {
      const mods = rows[id].modules;
      if (Array.isArray(mods) && !mods.includes("broadcasts")) {
        rows[id].modules = [...mods, "broadcasts"];
      }
    }
  }
  const one = /UPDATE public\.plans SET max_broadcasts_mo = (\d+|NULL) WHERE id = '(\w+)';/gi;
  for (const match of broadcastsMigrationSql.matchAll(one)) {
    const id = match[2];
    if (!rows[id]) continue;
    rows[id].max_broadcasts_mo = match[1].toUpperCase() === "NULL" ? null : Number(match[1]);
  }
  const many = /UPDATE public\.plans SET max_broadcasts_mo = (\d+|NULL) WHERE id IN \(([^)]+)\);/gi;
  for (const match of broadcastsMigrationSql.matchAll(many)) {
    const value = match[1].toUpperCase() === "NULL" ? null : Number(match[1]);
    for (const raw of match[2].split(",")) {
      const id = raw.trim().replace(/^'|'$/g, "");
      if (rows[id]) rows[id].max_broadcasts_mo = value;
    }
  }
}

function planRows(): Record<string, Record<string, string | number | boolean | string[] | null>> {
  const overrides = annualOverrides();
  const rows = {
    free: { ...freeInsertPlan(), ...(overrides.free ?? {}) },
    starter: { ...assignmentPlan("starter"), ...(overrides.starter ?? {}) },
    pro: { ...assignmentPlan("pro"), ...(overrides.pro ?? {}) },
    business: { ...assignmentPlan("business"), ...(overrides.business ?? {}) },
  };
  broadcastOverrides(rows);
  return rows;
}

describe("catálogo de planes (espejo de las migraciones 106 + 111)", () => {
  it("contiene exactamente los 4 planes del catálogo", () => {
    expect(PLANS.map((p) => p.id)).toEqual([
      "free",
      "starter",
      "pro",
      "business",
    ]);
    expect(Object.keys(planRows()).sort()).toEqual(
      PLANS.map((p) => p.id).sort(),
    );
  });

  it.each(PLANS.map((p) => [p.id, p] as const))(
    "%s replica campo a campo el seed/UPDATE de 106",
    (id, plan) => {
      const row = planRows()[id];
      expect(row).toBeDefined();
      expect(plan.name).toBe(String(row.name));
      expect(plan.priceCopMonthly).toBe(Number(row.price_cop_monthly));
      expect(plan.priceCopYearly).toBe(
        row.price_cop_yearly === null ? null : Number(row.price_cop_yearly),
      );
      expect(plan.modules).toEqual(row.modules);
      expect(plan.maxAgents).toBe(
        row.max_agents === null ? null : Number(row.max_agents),
      );
      expect(plan.maxConversationsMo).toBe(
        row.max_conversations_mo === null
          ? null
          : Number(row.max_conversations_mo),
      );
      expect(plan.maxBroadcastsMo).toBe(
        row.max_broadcasts_mo === null || row.max_broadcasts_mo === undefined
          ? null
          : Number(row.max_broadcasts_mo),
      );
      expect(plan.aiConversationsMo).toBe(
        row.ai_conversations_mo === null
          ? null
          : Number(row.ai_conversations_mo),
      );
      expect(plan.aiMessagesMo).toBe(
        row.ai_messages_mo === null ? null : Number(row.ai_messages_mo),
      );
      expect(plan.aiMaxPerConversation).toBe(Number(row.ai_max_per_conversation));
      expect(plan.isFree).toBe(row.is_free === true);
      expect(plan.allowByok).toBe(row.allow_byok === true);
      expect(plan.allowAiPacks).toBe(row.allow_ai_packs === true);
      expect(plan.includedSeats).toBe(Number(row.included_seats));
      expect(plan.extraSeatPriceCopMonthly).toBe(
        row.extra_seat_price_cop_monthly === null
          ? null
          : Number(row.extra_seat_price_cop_monthly),
      );
      expect(plan.extraSeatPriceCopYearly).toBe(
        row.extra_seat_price_cop_yearly === null
          ? null
          : Number(row.extra_seat_price_cop_yearly),
      );
      expect(plan.trialDays).toBe(Number(row.trial_days));
    },
  );

  it("valores comerciales aprobados: Free/Starter/Pro/Business híbrido", () => {
    expect(TRIAL_DAYS).toEqual({
      free: 0,
      starter: 15,
      pro: 20,
      business: 20,
    });
    expect(getPlan("free")).toMatchObject({
      priceCopMonthly: 0,
      priceCopYearly: 0,
      modules: ["crm_ai"],
      maxAgents: 1,
      maxConversationsMo: 50,
      maxBroadcastsMo: 0,
      aiConversationsMo: 5,
      aiMessagesMo: null,
      aiMaxPerConversation: 10,
      isFree: true,
      allowByok: false,
      allowAiPacks: false,
      includedSeats: 1,
      trialDays: 0,
    });
    expect(getPlan("starter")).toMatchObject({
      priceCopMonthly: 90_000,
      priceCopYearly: 990_000,
      modules: ["crm_ai", "collections"],
      maxAgents: 2,
      maxConversationsMo: 200,
      maxBroadcastsMo: 0,
      aiConversationsMo: 30,
      aiMessagesMo: null,
      aiMaxPerConversation: 10,
      isFree: false,
      allowByok: false,
      allowAiPacks: true,
      includedSeats: 2,
      trialDays: 15,
    });
    expect(getPlan("pro")).toMatchObject({
      priceCopMonthly: 150_000,
      priceCopYearly: 1_650_000,
      modules: ["crm_ai", "collections", "scheduling", "broadcasts"],
      maxAgents: 5,
      maxConversationsMo: 500,
      maxBroadcastsMo: 20,
      aiConversationsMo: 100,
      aiMessagesMo: null,
      aiMaxPerConversation: 10,
      isFree: false,
      allowByok: false,
      allowAiPacks: true,
      includedSeats: 5,
      trialDays: 20,
    });
    expect(getPlan("business")).toMatchObject({
      priceCopMonthly: 249_000,
      priceCopYearly: 2_739_000,
      modules: ["crm_ai", "collections", "scheduling", "dian", "parser", "broadcasts"],
      maxAgents: null,
      maxConversationsMo: null,
      maxBroadcastsMo: null,
      aiConversationsMo: null,
      aiMessagesMo: 10_000,
      aiMaxPerConversation: 10,
      isFree: false,
      allowByok: true,
      allowAiPacks: false,
      includedSeats: 2,
      extraSeatPriceCopMonthly: 69_000,
      extraSeatPriceCopYearly: 759_000,
      trialDays: 20,
    });
  });

  it("precios anuales = 11× mensual (paga 11 meses, 12.º gratis; migración 111)", () => {
    expect(annualOverrides()).toMatchObject({
      starter: { price_cop_yearly: 990_000 },
      pro: { price_cop_yearly: 1_650_000 },
      business: { price_cop_yearly: 2_739_000, extra_seat_price_cop_yearly: 759_000 },
      free: { price_cop_yearly: 0 },
    });
    expect(getPlan("starter")!.priceCopYearly).toBe(getPlan("starter")!.priceCopMonthly * 11);
    expect(getPlan("pro")!.priceCopYearly).toBe(getPlan("pro")!.priceCopMonthly * 11);
    expect(getPlan("business")!.priceCopYearly).toBe(getPlan("business")!.priceCopMonthly * 11);
    expect(getPlan("business")!.extraSeatPriceCopYearly).toBe(
      getPlan("business")!.extraSeatPriceCopMonthly! * 11,
    );
  });

  it("getPlan resuelve por id y devuelve undefined para ids desconocidos", () => {
    expect(getPlan("free")?.id).toBe("free");
    expect(getPlan("pro")?.id).toBe("pro");
    expect(getPlan("enterprise" as never)).toBeUndefined();
  });

  it("los módulos del catálogo son ModuleIds válidos y PLAN_IDS incluye free", () => {
    for (const plan of PLANS) {
      for (const mod of plan.modules) {
        expect(isModuleId(mod)).toBe(true);
      }
    }
    expect(isPlanId("free")).toBe(true);
    expect(isPlanId("starter")).toBe(true);
    expect(isPlanId("gold")).toBe(false);
  });
});
