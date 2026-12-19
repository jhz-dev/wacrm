/**
 * Static verification of migration 116 (broadcasts paid module + quota).
 * Functional DB behavior is covered by supabase/ci/broadcasts-module-checks.sql.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");
const MIGRATION_NAME = "116_broadcasts_module.sql";

function readMigration(): string {
  return readFileSync(join(migrationsDir, MIGRATION_NAME), "utf8");
}

function stripLineComments(sql: string): string {
  return sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
}

function norm(sql: string): string {
  return sql.replace(/\s+/g, " ").toLowerCase();
}

describe("116_broadcasts_module migration", () => {
  const raw = stripLineComments(readMigration());
  const sql = norm(raw);

  it("exists and is sequential after 115", () => {
    const names = readdirSync(migrationsDir).filter((n) => n.endsWith(".sql")).sort();
    expect(names).toContain(MIGRATION_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    expect(names[idx - 1]).toMatch(/^115_/);
  });

  it("is expand-only and idempotent", () => {
    expect(sql).not.toMatch(/drop\s+table/);
    expect(sql).not.toMatch(/drop\s+column/);
    expect(sql).not.toMatch(/disable\s+row\s+level\s+security/);
    expect(sql).toContain("add column if not exists max_broadcasts_mo");
    expect(sql).toContain("add value if not exists 'broadcasts'");
    expect(sql).toContain("on conflict (key) do update");
    expect(sql).toContain("on conflict (plan_id, feature_key) do update");
    expect(sql).toContain("drop trigger if exists");
    expect(sql).toContain("create or replace function");
  });

  it("adds the module only to Pro/Business and seeds the catalog limits", () => {
    expect(sql).toMatch(
      /update public\.plans set modules = case when 'broadcasts' = any \(modules\) then modules else array_append\(modules, 'broadcasts'\) end where id in \('pro', 'business'\)/
    );
    expect(sql).toMatch(/update public\.plans set max_broadcasts_mo = 20 where id = 'pro'/);
    expect(sql).toMatch(/update public\.plans set max_broadcasts_mo = null where id = 'business'/);
    expect(sql).toMatch(
      /update public\.plans set max_broadcasts_mo = 0 where id in \('free', 'starter'\)/
    );
    expect(sql).toMatch(/'broadcasts',\s*'difusiones'/);
    expect(sql).toContain("'module'");
  });

  it("enforces module + quota on INSERT via a security definer trigger", () => {
    expect(sql).toContain("create or replace function public.claim_broadcast_quota");
    expect(sql).toMatch(/insert into usage_counters \(account_id, period, metric, used\)/);
    expect(sql).toContain("for update");
    expect(sql).toContain("create or replace function public.broadcast_quota_status");
    expect(sql).toContain("create or replace function public.enforce_broadcasts_module_quota");
    expect(sql).toContain("before insert on public.broadcasts");
    expect(sql).toContain("broadcast_quota_exceeded");
    expect(sql).toContain("broadcasts_not_available");
    expect(sql).toMatch(
      /revoke all on function public\.claim_broadcast_quota\(uuid\) from public, anon, authenticated/
    );
    expect(sql).toMatch(
      /grant execute on function public\.claim_broadcast_quota\(uuid\) to service_role/
    );
  });

  it("is wired into CI checks", () => {
    const checksPath = join(repoRoot(), "supabase", "ci", "broadcasts-module-checks.sql");
    expect(existsSync(checksPath)).toBe(true);
    const checks = readFileSync(checksPath, "utf8");
    expect(checks).toContain("broadcast_quota_exceeded");
    expect(checks).toContain("broadcasts_not_available");
    expect(checks).toContain("ROLLBACK;");
    const verify = readFileSync(join(repoRoot(), "supabase", "ci", "verify-schema.sql"), "utf8");
    expect(verify).toContain("migration 116 did not apply");
  });
});
