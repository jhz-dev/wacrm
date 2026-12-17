/**
 * Verificación estática de 081_collections_reminder_unique (molde:
 * migration.test.ts — la suite corre sin DB viva, la migración se
 * parsea como texto). Fija el cinturón DB-level de idempotencia de
 * scheduleCollectionReminders (review I2c FIX 2):
 *
 *  - UNIQUE partial index, no plain index: dos schedulers concurrentes
 *    (doble click, webhook + panel) no pueden duplicar la secuencia —
 *    el segundo insert muere con 23505 y el código responde
 *    already_scheduled.
 *  - La expresión incluye trigger_config->>'reminder' además de
 *    deal_id: el diseño crea UNA automation por recordatorio
 *    (pre_due/post_due_1/post_due_3), así que la unicidad correcta es
 *    por (deal, kind) — solo deal_id rechazaría el 2do y 3er
 *    recordatorio LEGÍTIMOS.
 *  - El marker trigger_config->>'source'='collections_reminder' acota
 *    el índice a estas automations y no colisiona con otros time_based
 *    que el usuario cree en el builder.
 *  - IF NOT EXISTS: migración idempotente (re-run safe).
 *
 * Mutación: quitar el índice (o cualquiera de sus partes) del SQL pone
 * estos tests en ROJO.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const sql = readFileSync(
  join(repoRoot(), "supabase", "migrations", "081_collections_reminder_unique.sql"),
  "utf8",
);

describe("081_collections_reminder_unique", () => {
  it("CREATE UNIQUE INDEX IF NOT EXISTS sobre automations", () => {
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS uq_automations_collections_reminder\s+ON automations/,
    );
  });

  it("la expresión cubre account_id + deal_id + reminder (granularidad por tipo de recordatorio)", () => {
    expect(sql).toContain("account_id");
    expect(sql).toMatch(/\(trigger_config->>'deal_id'\)/);
    expect(sql).toMatch(/\(trigger_config->>'reminder'\)/);
  });

  it("parcial: solo time_based con marker source='collections_reminder'", () => {
    expect(sql).toMatch(/WHERE trigger_type = 'time_based'/);
    expect(sql).toMatch(/trigger_config->>'source' = 'collections_reminder'/);
  });
});
