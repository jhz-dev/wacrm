/**
 * Verificación estática de la migración 083 (onboarding_state).
 *
 * Misma técnica que `trial-migration.test.ts` y los tests de
 * migraciones de billing: la suite corre sin DB viva, así que el SQL
 * se parsea como texto. Estas aserciones fijan las decisiones de T5.2:
 *
 *  - El estado del wizard de onboarding vive en UNA columna JSONB de
 *    `accounts` (no una tabla nueva): es un documento chico por cuenta,
 *    sin consultas relacionales ni writes concurrentes.
 *  - NOT NULL DEFAULT '{}': las cuentas existentes quedan con estado
 *    vacío (= wizard pendiente) sin backfill, y el código nunca
 *    encuentra NULL.
 *  - La columna NO toca RLS: las políticas de accounts (017) ya la
 *    cubren — members leen, admins+ actualizan; la ruta
 *    /api/onboarding escribe vía service role con requireRole('agent').
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");
const MIGRATION_NAME = "083_onboarding_state.sql";

function readMigration(): string {
  return readFileSync(join(migrationsDir, MIGRATION_NAME), "utf8");
}

/** Whitespace-collapsed SQL for robust regex matching. */
function norm(sql: string): string {
  return sql.replace(/\s+/g, " ");
}

describe("migración 083 — accounts.onboarding_state", () => {
  it("agrega la columna JSONB NOT NULL DEFAULT '{}' sobre accounts", () => {
    const sql = norm(readMigration());
    expect(sql).toMatch(
      /ALTER TABLE (IF EXISTS )?(public\.)?accounts ADD COLUMN IF NOT EXISTS onboarding_state JSONB NOT NULL DEFAULT '\{\}'(::jsonb)?;/i,
    );
  });

  it("es re-ejecutable (ADD COLUMN IF NOT EXISTS)", () => {
    const sql = norm(readMigration());
    const alters = sql.match(/ALTER TABLE[^;]*accounts[^;]*;/gi) ?? [];
    for (const stmt of alters) {
      expect(stmt).toMatch(/ADD COLUMN IF NOT EXISTS/i);
    }
  });

  it("no crea tablas ni toca RLS (el estado es un documento, no una entidad)", () => {
    const sql = norm(readMigration()).toLowerCase();
    expect(sql).not.toMatch(/create table/);
    expect(sql).not.toMatch(/create policy/);
    expect(sql).not.toMatch(/drop policy/);
    expect(sql).not.toMatch(/alter table[^;]*enable row level security/);
  });
});
