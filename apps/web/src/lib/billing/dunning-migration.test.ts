/**
 * Verificación estática de la migración 063 (estado de dunning).
 * Misma técnica que billing-migration.test.ts / trial-migration.test.ts.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");
const MIGRATION_NAME = "075_billing_dunning.sql";

function readMigration(): string {
  return readFileSync(join(migrationsDir, MIGRATION_NAME), "utf8");
}

function norm(sql: string): string {
  return sql.replace(/\s+/g, " ").toLowerCase();
}

describe("075_billing_dunning migration", () => {
  it("exists and is the next migration after 062", () => {
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith(".sql"))
      .sort();
    expect(names).toContain(MIGRATION_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    expect(names[idx - 1]).toMatch(/^074_/);
  });

  it.each([
    ["attempts", /add column if not exists attempts integer not null default 0/],
    ["last_attempt_at", /add column if not exists last_attempt_at timestamptz/],
    ["failure_code", /add column if not exists failure_code text/],
  ])("agrega billing_invoices.%s idempotentemente", (_col, pattern) => {
    expect(norm(readMigration())).toMatch(pattern as RegExp);
  });

  it("extiende el CHECK de notifications.type con los eventos de billing", () => {
    const sql = norm(readMigration());
    expect(sql).toMatch(
      /drop constraint if exists notifications_type_check/,
    );
    for (const type of [
      "conversation_assigned",
      "billing_trial_ended",
      "billing_payment_failed",
      "billing_renewal_paid",
    ]) {
      expect(sql).toContain(`'${type}'`);
    }
  });

  it("no crea tablas — el data-guard de redeem_invitation no cambia", () => {
    expect(norm(readMigration())).not.toMatch(/create table/);
  });
});
