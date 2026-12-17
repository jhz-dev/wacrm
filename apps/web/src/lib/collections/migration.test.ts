/**
 * Verificación estática de 079_payment_links_idempotency (molde:
 * byoa-migration.test.ts — la suite corre sin DB viva, así que la
 * migración se parsea como texto). Fija las decisiones H5c:
 *
 *  - request_id UUID NULLable (filas legacy sin idempotencia coexisten;
 *    NULLs no colisionan en Postgres).
 *  - UNIQUE(account_id, request_id): último cinturón de la carrera
 *    concurrente; el lookup-before-create de la ruta es el primero.
 *  - sent_at TIMESTAMPTZ NULLable: created ≠ delivered.
 *  - Migración idempotente (IF NOT EXISTS + DROP CONSTRAINT IF EXISTS).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const sql = readFileSync(
  join(repoRoot(), "supabase", "migrations", "079_payment_links_idempotency.sql"),
  "utf8",
);

describe("079_payment_links_idempotency", () => {
  it("agrega request_id UUID nullable (sin NOT NULL)", () => {
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS request_id UUID\s*;/);
  });

  it("UNIQUE(account_id, request_id) con drop previo (re-run safe)", () => {
    expect(sql).toContain("DROP CONSTRAINT IF EXISTS uq_payment_links_account_request");
    expect(sql).toMatch(
      /ADD CONSTRAINT uq_payment_links_account_request UNIQUE \(account_id, request_id\)/,
    );
  });

  it("agrega sent_at TIMESTAMPTZ nullable (created ≠ delivered)", () => {
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ\s*;/);
    expect(sql).not.toMatch(/sent_at TIMESTAMPTZ NOT NULL/);
  });
});

/**
 * Verificación estática de 080_payment_link_notifications (T3B.4):
 * el CHECK cerrado de notifications.type (027→063) necesita el tipo
 * 'payment_link_paid' para la alerta in-app al negocio cuando un
 * link BYOA se paga. Molde: dunning-migration.test.ts.
 */
const sql068 = readFileSync(
  join(repoRoot(), "supabase", "migrations", "080_payment_link_notifications.sql"),
  "utf8",
);

describe("080_payment_link_notifications", () => {
  it("existe y es la siguiente migración después de 067", () => {
    const migrationsDir = join(repoRoot(), "supabase", "migrations");
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith(".sql"))
      .sort();
    expect(names).toContain("080_payment_link_notifications.sql");
    const idx = names.indexOf("080_payment_link_notifications.sql");
    expect(names[idx - 1]).toMatch(/^079_/);
  });

  it("extiende el CHECK de notifications.type preservando los tipos previos", () => {
    const norm = sql068.replace(/\s+/g, " ").toLowerCase();
    expect(norm).toMatch(/drop constraint if exists notifications_type_check/);
    expect(norm).toMatch(/add constraint notifications_type_check check/);
    for (const type of [
      "conversation_assigned",
      "billing_trial_ended",
      "billing_payment_failed",
      "billing_renewal_paid",
      "payment_link_paid",
    ]) {
      expect(sql068).toContain(`'${type}'`);
    }
  });

  it("no crea tablas — el data-guard de redeem_invitation no cambia", () => {
    const norm = sql068.replace(/\s+/g, " ").toLowerCase();
    expect(norm).not.toMatch(/create table/);
  });
});
