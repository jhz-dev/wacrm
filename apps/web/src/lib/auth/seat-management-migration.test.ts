/**
 * Static verification of migration 107 (seat-management).
 * Migrations are parsed as text because the suite runs without a live DB;
 * functional behavior is covered by supabase/ci/seats-checks.sql.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");
const MIGRATION_NAME = "107_seat_management.sql";

function readMigration(): string {
  return readFileSync(join(migrationsDir, MIGRATION_NAME), "utf8");
}

function norm(sql: string): string {
  return sql.replace(/\s+/g, " ").toLowerCase();
}

function functionBody(sql: string, name: string): string {
  const header = new RegExp(
    `create\\s+or\\s+replace\\s+function\\s+public\\.${name}\\s*\\(`,
    "i",
  );
  const start = sql.search(header);
  if (start < 0) throw new Error(`${name} not found`);
  const bodyStart = sql.indexOf("$$", start);
  const bodyEnd = sql.indexOf("$$", bodyStart + 2);
  return sql.slice(bodyStart + 2, bodyEnd).toLowerCase();
}

describe("107_seat_management migration", () => {
  const sql = readMigration();

  it("exists after 106 (sequential numbering)", () => {
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith(".sql"))
      .sort();
    expect(names).toContain(MIGRATION_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    expect(names[idx - 1]).toMatch(/^106_/);
  });

  it("adds seat columns/constraints and pending downgrade columns", () => {
    const n = norm(sql);
    expect(n).toContain("alter table public.subscriptions add column if not exists seats integer not null default 1");
    expect(n).toContain("alter table public.subscriptions add column if not exists pending_plan_id text references public.plans(id)");
    expect(n).toContain("alter table public.subscriptions add column if not exists pending_plan_at timestamptz");
    expect(n).toContain("alter table public.checkout_sessions add column if not exists seats integer not null default 1");
    expect(n).toContain("alter table public.billing_invoices add column if not exists seats integer not null default 1");
    expect(n).toContain("subscriptions_seats_check");
    expect(n).toContain("checkout_sessions_seats_check");
    expect(n).toContain("billing_invoices_seats_check");
    expect(n).toContain("check (seats >= 1)");
    // Backfill Business to included/occupancy; fixed to max_agents.
    expect(n).toContain("p.max_agents is not null then greatest(p.max_agents, 1)");
    expect(n).toContain("coalesce(p.included_seats, 1)");
    expect(n).toContain("from public.account_invitations ai");
  });

  it("start_trial persists seats from the plan catalog", () => {
    const body = functionBody(sql, "start_trial");
    expect(body).toContain("v_included_seats");
    expect(body).toContain("v_max_agents");
    expect(body).toContain("v_seats := greatest");
    expect(body).toContain("seats)");
    expect(norm(sql)).toMatch(/revoke all on function public\.start_trial\(uuid, text\) from public, anon, authenticated/);
  });

  it("account_seat_limit mirrors the SQL limit rule and is service_role only", () => {
    const body = functionBody(sql, "account_seat_limit");
    expect(body).toContain("when p.max_agents is not null then p.max_agents");
    expect(body).toContain("greatest(coalesce(s.seats, 1), coalesce(p.included_seats, 1), 1)");
    expect(body).toContain("s.status in ('trialing', 'active', 'past_due')");
    const n = norm(sql);
    expect(n).toMatch(/revoke all on function public\.account_seat_limit\(uuid\) from public, anon, authenticated/);
    expect(n).toMatch(/grant execute on function public\.account_seat_limit\(uuid\) to service_role/);
  });

  it("account_seat_state exposes occupancy state and enforces membership/service_role", () => {
    const body = functionBody(sql, "account_seat_state");
    expect(body).toContain("v_is_service");
    expect(body).toContain("is_account_member(target_account_id, 'viewer')");
    expect(body).toContain("pending_invitations");
    expect(body).toContain("seats_used");
    expect(body).toContain("pending_plan_id");
    const n = norm(sql);
    expect(n).toMatch(/grant execute on function public\.account_seat_state\(uuid\) to authenticated, service_role/);
  });

  it("create_account_invitation locks the account and reserves seat atomically", () => {
    const body = functionBody(sql, "create_account_invitation");
    expect(body).toContain("from public.accounts a where a.id = v_account_id for update");
    expect(body).toContain("account_seat_limit(v_account_id)");
    expect(body).toContain("seat_limit_reached");
    expect(body).toContain("accepted_at is null");
    expect(body).toContain("expires_at > now()");
    expect(body).toContain("v_caller_role not in ('owner', 'admin')");
    const n = norm(sql);
    expect(n).toMatch(/revoke all on function public\.create_account_invitation\(account_role_enum, text, timestamptz, text\) from public, anon/);
    expect(n).toMatch(/grant execute on function public\.create_account_invitation\(account_role_enum, text, timestamptz, text\) to authenticated/);
  });

  it("set_business_seats enforces per-seat plan, trial/active, min included, max 100, occupancy and lock", () => {
    const body = functionBody(sql, "set_business_seats");
    expect(body).toContain("p_seats > 100");
    expect(body).toContain("from public.accounts a where a.id = v_account_id for update");
    expect(body).toContain("v_plan.max_agents is not null");
    expect(body).toContain("not_per_seat_plan");
    expect(body).toContain("seat_change_not_allowed");
    expect(body).toContain("seats_below_included");
    expect(body).toContain("seats_below_usage");
    expect(body).toContain("v_sub.trial_ends_at <= now()");
    expect(body).toMatch(/update public\.subscriptions\s+set seats = p_seats/);
    expect(norm(sql)).toMatch(/grant execute on function public\.set_business_seats\(integer\) to authenticated/);
  });

  it("redeem_invitation revalidates seats atomically and keeps the full data-guard", () => {
    const body = functionBody(sql, "redeem_invitation");
    expect(body).toContain("seat_limit_reached");
    expect(body).toContain("account_seat_limit(v_inv.account_id)");
    expect(body).toContain("and ai.id <> v_inv.id");
    expect(body).toContain("from public.accounts a where a.id = v_inv.account_id for update");
    expect(body).toContain("from lead_qualifications where account_id = v_old_account_id");
    expect(body).toContain("from dian_outbox where account_id = v_old_account_id");
    // Seat revalidation must happen before moving the profile.
    expect(body.indexOf("seat_limit_reached")).toBeLessThan(
      body.indexOf("update profiles"),
    );
  });

  it("downgrade RPCs: owner-only schedule/cancel, service_role apply with detach (no auth.users delete)", () => {
    const schedule = functionBody(sql, "schedule_free_downgrade");
    expect(schedule).toContain("v_caller_role <> 'owner'");
    expect(schedule).toContain("from public.accounts a where a.id = v_account_id for update");
    expect(schedule).toContain("pending_plan_id = 'free'");
    expect(schedule).toContain("v_sub.trial_ends_at");
    expect(schedule).toContain("v_sub.current_period_end");

    const cancel = functionBody(sql, "cancel_pending_free_downgrade");
    expect(cancel).toContain("v_caller_role <> 'owner'");
    expect(cancel).toContain("pending_plan_id = null");

    const apply = functionBody(sql, "apply_scheduled_downgrade");
    expect(apply).toContain("detach_member_to_personal_account");
    expect(apply).toContain("p.user_id <> v_owner_user_id");
    expect(apply).toContain("set account_role = 'owner'");
    expect(apply).toContain("plan_id = 'free'");
    expect(apply).toContain("status = 'active'");
    expect(apply).toContain("seats = 1");
    expect(apply).toContain("pending_plan_id = null");
    expect(apply).toContain("gateway_source_token = null");
    expect(apply).toContain("status = 'void'");
    expect(apply).not.toContain("delete from auth.users");
    expect(apply).not.toContain("delete from accounts");

    const n = norm(sql);
    expect(n).toMatch(/revoke all on function public\.schedule_free_downgrade\(\) from public, anon/);
    expect(n).toMatch(/grant execute on function public\.schedule_free_downgrade\(\) to authenticated/);
    expect(n).toMatch(/grant execute on function public\.cancel_pending_free_downgrade\(\) to authenticated/);
    expect(n).toMatch(/revoke all on function public\.apply_scheduled_downgrade\(uuid\) from public, anon, authenticated/);
    expect(n).toMatch(/grant execute on function public\.apply_scheduled_downgrade\(uuid\) to service_role/);
  });

  it("verify-schema, tenant-write and seats-checks assert migration 107", () => {
    const verify = readFileSync(
      join(repoRoot(), "supabase", "ci", "verify-schema.sql"),
      "utf8",
    );
    expect(verify).toContain("migration 107 did not apply");
    expect(verify).toContain("account_seat_state");
    expect(verify).toContain("apply_scheduled_downgrade");

    const tenant = readFileSync(
      join(repoRoot(), "supabase", "ci", "tenant-write-checks.sql"),
      "utf8",
    );
    expect(tenant).toContain("Seat management cross-tenant isolation (107)");
    expect(tenant).toContain("account_seat_state");

    const seats = readFileSync(
      join(repoRoot(), "supabase", "ci", "seats-checks.sql"),
      "utf8",
    );
    for (const needle of [
      "seat_limit_reached",
      "seats_below_usage",
      "seats_below_included",
      "schedule_free_downgrade",
      "cancel_pending_free_downgrade",
      "apply_scheduled_downgrade",
      "not_per_seat_plan",
    ]) {
      expect(seats).toContain(needle);
    }
  });
});
