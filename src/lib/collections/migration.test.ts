/**
 * Verificación estática de 067_payment_links_idempotency (molde:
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
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  join(process.cwd(), "supabase", "migrations", "067_payment_links_idempotency.sql"),
  "utf8",
);

describe("067_payment_links_idempotency", () => {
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
