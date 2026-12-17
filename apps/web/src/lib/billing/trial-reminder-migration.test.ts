/**
 * Verificación estática de la migración 072 (aviso preventivo de fin
 * de trial). Misma técnica que dunning-migration.test.ts: la suite
 * corre sin DB viva, el SQL se parsea como texto.
 *
 * Fija las decisiones de T5.2:
 *  - el aviso D-3/D-1 reusa el mecanismo de notificaciones in-app de
 *    027/063 con un type NUEVO (`billing_trial_reminder`) — no se
 *    recicla `billing_trial_ended`, que significa "el trial YA venció"
 *    y dispararía copy errado en la bandeja;
 *  - la CHECK de type conserva TODOS los valores previos (068 es el
 *    último estado: conversation_assigned + 3 billing + payment_link_paid).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");
const MIGRATION_NAME = "084_trial_reminder_notifications.sql";

function readMigration(): string {
  return readFileSync(join(migrationsDir, MIGRATION_NAME), "utf8");
}

function norm(sql: string): string {
  return sql.replace(/\s+/g, " ");
}

describe("migración 072 — notifications type billing_trial_reminder", () => {
  it("recrea la CHECK incluyendo el type nuevo", () => {
    const sql = norm(readMigration());
    expect(sql).toMatch(/DROP CONSTRAINT IF EXISTS notifications_type_check/i);
    expect(sql).toMatch(/ADD CONSTRAINT notifications_type_check\s+CHECK \(type IN \(/i);
    expect(sql).toMatch(/'billing_trial_reminder'/);
  });

  it("conserva los 5 types previos (068)", () => {
    const sql = readMigration();
    for (const type of [
      "conversation_assigned",
      "billing_trial_ended",
      "billing_payment_failed",
      "billing_renewal_paid",
      "payment_link_paid",
    ]) {
      expect(sql).toContain(`'${type}'`);
    }
  });

  it("no toca datos ni otras tablas", () => {
    const sql = norm(readMigration()).toLowerCase();
    expect(sql).not.toMatch(/create table/);
    expect(sql).not.toMatch(/drop table/);
    expect(sql).not.toMatch(/delete from/);
    expect(sql).not.toMatch(/update /);
  });
});
