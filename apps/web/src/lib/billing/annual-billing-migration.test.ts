/**
 * Static verification of migration 111 (annual billing, 11× monthly).
 * Functional behavior is covered by supabase/ci/annual-billing-checks.sql.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");
const MIGRATION_NAME = "111_annual_billing.sql";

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

describe("111_annual_billing migration", () => {
  const raw = stripLineComments(readMigration());
  const sql = norm(raw);

  it("exists and is sequential after 110", () => {
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith(".sql"))
      .sort();
    expect(names).toContain(MIGRATION_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    expect(names[idx - 1]).toMatch(/^110_/);
  });

  it("is expand-only and idempotent", () => {
    expect(sql).not.toMatch(/drop\s+table/);
    expect(sql).not.toMatch(/drop\s+column/);
    expect(sql).not.toMatch(/create\s+table/);
    expect(sql).not.toMatch(/create\s+policy/);
    expect(sql).not.toMatch(/create\s+index/);
    expect(sql).toContain("add column if not exists");
    expect(sql).toContain("drop constraint if exists");
  });

  it("sets yearly catalog prices to 11x monthly (1 month free) and leaves monthly prices untouched", () => {
    expect(sql).toMatch(/update plans set price_cop_yearly = 990000 where id = 'starter';/);
    expect(sql).toMatch(/update plans set price_cop_yearly = 1650000 where id = 'pro';/);
    expect(sql).toMatch(
      /update plans set price_cop_yearly = 2739000, extra_seat_price_cop_yearly = 759000 where id = 'business';/,
    );
    expect(sql).toMatch(/update plans set price_cop_yearly = 0 where id = 'free';/);
    expect(sql).not.toMatch(/price_cop_monthly/);
    expect(sql).not.toMatch(/extra_seat_price_cop_monthly/);
    expect(sql).not.toMatch(/trial_days/);
  });

  it("adds billing_interval to subscriptions, checkout_sessions and billing_invoices with monthly default + CHECK + backfill", () => {
    for (const table of ["subscriptions", "checkout_sessions", "billing_invoices"]) {
      expect(sql).toContain(
        `alter table public.${table} add column if not exists billing_interval text not null default 'monthly'`,
      );
      expect(sql).toContain(
        `alter table public.${table} add constraint ${table}_billing_interval_check check (billing_interval in ('monthly', 'yearly'))`,
      );
      expect(sql).toContain(
        `update public.${table} set billing_interval = 'monthly' where billing_interval is null`,
      );
    }
  });

  it("does not touch redeem_invitation / new account-scoped tables", () => {
    expect(sql).not.toContain("redeem_invitation");
    expect(sql).not.toContain("create table");
  });

  it("apply_scheduled_downgrade resets billing_interval to monthly and keeps service_role-only grants", () => {
    expect(sql).toMatch(/create or replace function public\.apply_scheduled_downgrade\(p_subscription_id uuid\)/);
    const start = sql.indexOf("create or replace function public.apply_scheduled_downgrade");
    const bodyStart = sql.indexOf("$$", start);
    const bodyEnd = sql.indexOf("$$", bodyStart + 2);
    const body = sql.slice(bodyStart + 2, bodyEnd);
    expect(body).toContain("billing_interval = 'monthly'");
    expect(body).toContain("plan_id = 'free'");
    expect(body).toContain("status = 'active'");
    expect(sql).toMatch(
      /revoke all on function public\.apply_scheduled_downgrade\(uuid\) from public, anon, authenticated;/,
    );
    expect(sql).toMatch(
      /grant execute on function public\.apply_scheduled_downgrade\(uuid\) to service_role;/,
    );
  });

  it("verify-schema, tenant-write checks and functional checks assert migration 111", () => {
    const verify = readFileSync(
      join(repoRoot(), "supabase", "ci", "verify-schema.sql"),
      "utf8",
    );
    for (const needle of [
      "migration 111 did not apply",
      "billing_interval",
      "990000",
      "1650000",
      "2739000",
      "759000",
    ]) {
      expect(verify).toContain(needle);
    }
    const tenant = readFileSync(
      join(repoRoot(), "supabase", "ci", "tenant-write-checks.sql"),
      "utf8",
    );
    expect(tenant).toContain("Annual billing interval (111)");
    const checksPath = join(repoRoot(), "supabase", "ci", "annual-billing-checks.sql");
    expect(existsSync(checksPath)).toBe(true);
    const checks = readFileSync(checksPath, "utf8");
    for (const needle of [
      "annual billing prices are wrong",
      "billing_interval check rejected an invalid value",
      "downgrade did not reset billing_interval to monthly",
      "ROLLBACK;",
    ]) {
      expect(checks).toContain(needle);
    }
  });
});
