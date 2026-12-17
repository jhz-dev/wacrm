/**
 * Static verification of migration 106 (pricing-free-seats).
 * Migrations are parsed as text because the suite runs without a live DB.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");
const MIGRATION_NAME = "106_pricing_free_seats.sql";

function readMigration(): string {
  return readFileSync(join(migrationsDir, MIGRATION_NAME), "utf8");
}

function norm(sql: string): string {
  return sql.replace(/\s+/g, " ").toLowerCase();
}

describe("106_pricing_free_seats migration", () => {
  it("exists after 105 (sequential numbering)", () => {
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith(".sql"))
      .sort();
    expect(names).toContain(MIGRATION_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    expect(names[idx - 1]).toMatch(/^105_/);
  });

  it("adds the catalog columns with defaults/constraints and invoice plan_id", () => {
    const sql = norm(readMigration());
    for (const col of [
      "is_free boolean not null default false",
      "allow_byok boolean not null default false",
      "allow_ai_packs boolean not null default false",
      "trial_days integer not null default 0",
      "included_seats integer not null default 1",
      "extra_seat_price_cop_monthly integer",
      "extra_seat_price_cop_yearly integer",
    ]) {
      expect(sql).toContain(`add column if not exists ${col}`);
    }
    expect(sql).toMatch(/alter table billing_invoices add column if not exists plan_id text references plans\(id\)/);
    expect(sql).toContain("plans_trial_days_check");
    expect(sql).toContain("plans_included_seats_check");
  });

  it("seeds Free and updates Starter/Pro/Business idempotently", () => {
    const sql = norm(readMigration());
    expect(sql).toMatch(/insert into plans[\s\S]*'free', 'free', 0, 0, '\{crm_ai\}', 1, 50, true, 0, true, false, false, 0, 1, null, null, 5, null, 10/);
    expect(sql).toContain("on conflict (id) do update set");
    expect(sql).toMatch(/update plans set name = 'starter', price_cop_monthly = 90000, price_cop_yearly = 900000, modules = '\{crm_ai,collections\}', max_agents = 2, max_conversations_mo = 200, is_active = true, sort_order = 1, is_free = false, allow_byok = false, allow_ai_packs = true, trial_days = 15, included_seats = 2/);
    expect(sql).toMatch(/update plans set name = 'pro', price_cop_monthly = 150000, price_cop_yearly = 1500000, modules = '\{crm_ai,collections,scheduling\}', max_agents = 5, max_conversations_mo = 500, is_active = true, sort_order = 2, is_free = false, allow_byok = false, allow_ai_packs = true, trial_days = 20, included_seats = 5/);
    expect(sql).toMatch(/update plans set name = 'business', price_cop_monthly = 249000, price_cop_yearly = 2490000, modules = '\{crm_ai,collections,scheduling,dian,parser\}', max_agents = null, max_conversations_mo = null, is_active = true, sort_order = 3, is_free = false, allow_byok = true, allow_ai_packs = false, trial_days = 20, included_seats = 2, extra_seat_price_cop_monthly = 69000, extra_seat_price_cop_yearly = 690000/);
  });

  it("start_trial handles free active rolling + trial_days minted in plans, idempotently, service_role only", () => {
    const sql = norm(readMigration());
    expect(sql).toMatch(/create or replace function public\.start_trial\([^)]*\)[^$]*security definer set search_path = public/);
    const start = sql.indexOf("create or replace function public.start_trial");
    const bodyStart = sql.indexOf("$$", start);
    const bodyEnd = sql.indexOf("$$", bodyStart + 2);
    const body = sql.slice(bodyStart + 2, bodyEnd);
    expect(body).toContain("select p.is_free, p.trial_days");
    expect(body).toMatch(/if v_is_free then/);
    expect(body).toContain("'active', null, now(), now() + interval '1 month'");
    expect(body).toMatch(/make_interval\(days => v_trial_days\)/);
    expect(body).toContain("if v_existing is not null then return v_existing; end if;");
    expect(sql).toMatch(/revoke all on function public\.start_trial\(uuid, text\) from public, anon, authenticated/);
    expect(sql).toMatch(/grant execute on function public\.start_trial\(uuid, text\) to service_role/);
  });

  it("account_allows_byok is SECURITY DEFINER, scoped to live subscriptions with allow_byok, service_role only", () => {
    const sql = norm(readMigration());
    expect(sql).toMatch(/create or replace function public\.account_allows_byok\(target_account_id uuid\) returns boolean language sql stable security definer set search_path = public/);
    const start = sql.indexOf("create or replace function public.account_allows_byok");
    const bodyStart = sql.indexOf("$$", start);
    const bodyEnd = sql.indexOf("$$", bodyStart + 2);
    const body = sql.slice(bodyStart + 2, bodyEnd);
    expect(body).toContain("s.account_id = target_account_id");
    expect(body).toContain("s.status in ('trialing', 'active')");
    expect(body).toContain("s.trial_ends_at > now()");
    expect(body).toContain("p.allow_byok");
    expect(sql).toMatch(/revoke all on function public\.account_allows_byok\(uuid\) from public, anon, authenticated/);
    expect(sql).toMatch(/grant execute on function public\.account_allows_byok\(uuid\) to service_role/);
  });

  it("does not create tables or touch redeem_invitation (no new account-scoped tables)", () => {
    const sql = norm(readMigration());
    expect(sql).not.toMatch(/create table/);
    expect(sql).not.toContain("redeem_invitation");
  });

  it("verify-schema and tenant-write checks assert migration 106", () => {
    const verify = readFileSync(
      join(repoRoot(), "supabase", "ci", "verify-schema.sql"),
      "utf8",
    );
    expect(verify).toContain("migration 106 did not apply");
    expect(verify).toContain("account_allows_byok");
    const tenant = readFileSync(
      join(repoRoot(), "supabase", "ci", "tenant-write-checks.sql"),
      "utf8",
    );
    expect(tenant).toContain("Pricing Free + Business hybrid + BYOK gating (106)");
    expect(tenant).toContain("account_allows_byok");
  });
});
