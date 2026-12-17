/**
 * Static verification of migration 064 (checkout_sessions).
 *
 * Follows the precedent of `billing-migration.test.ts`: migrations are
 * parsed as text because the test suite runs without a live database.
 * These assertions lock the C1 fix (review de billing, 2026-12-10):
 *
 *  - The pending 3DS payment source is persisted SERVER-SIDE, bound to
 *    the account that started the checkout — the client never resumes
 *    with a raw gateway source id again.
 *  - The table is service-role only (RLS on, ZERO client policies):
 *    it holds payment source ids, same category as `wompi_events`.
 *  - Sessions expire (1 hour) so an abandoned 3DS challenge cannot be
 *    resumed indefinitely.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");

const MIGRATION_NAME = "076_checkout_sessions.sql";

function readMigration(): string {
  return readFileSync(join(migrationsDir, MIGRATION_NAME), "utf8");
}

/** Whitespace-collapsed, lowercased SQL for robust regex matching. */
function norm(sql: string): string {
  return sql.replace(/\s+/g, " ").toLowerCase();
}

describe("076_checkout_sessions migration", () => {
  it("exists and is the next migration after 063", () => {
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith(".sql"))
      .sort();
    expect(names).toContain(MIGRATION_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    expect(names[idx - 1]).toMatch(/^075_/);
  });

  it("creates checkout_sessions idempotently", () => {
    const sql = norm(readMigration());
    expect(sql).toContain("create table if not exists checkout_sessions ");
  });

  it("binds every session to an account with cascading FK", () => {
    const sql = norm(readMigration());
    expect(sql).toMatch(
      /account_id uuid not null references accounts\(id\) on delete cascade/,
    );
  });

  it("persists the pending payment source, the plan and a pending-by-default status", () => {
    const sql = norm(readMigration());
    expect(sql).toMatch(/payment_source_id text not null/);
    expect(sql).toMatch(/plan_id text not null references plans\(id\)/);
    expect(sql).toMatch(/status text not null default 'pending'/);
  });

  it("expires sessions after one hour (bounded 3DS window)", () => {
    const sql = norm(readMigration());
    expect(sql).toMatch(
      /expires_at timestamptz not null default now\(\) \+ interval '1 hour'/,
    );
  });

  it("enables RLS with ZERO client policies — service role only, like wompi_events", () => {
    const sql = readMigration();
    expect(norm(sql)).toContain(
      "alter table checkout_sessions enable row level security",
    );
    expect(sql).not.toMatch(/CREATE POLICY[\s\S]*ON\s+checkout_sessions/i);
  });

  it("indexes lookups by account and status (the resume query)", () => {
    const sql = norm(readMigration());
    expect(sql).toMatch(
      /create index if not exists idx_checkout_sessions_account on checkout_sessions \(account_id, status\)/,
    );
  });
});
