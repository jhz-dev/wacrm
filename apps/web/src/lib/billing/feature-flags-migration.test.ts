/**
 * Static verification of migration 112 (feature flags + entitlements,
 * Slice A foundation). Functional behavior is covered by
 * supabase/ci/feature-flags-checks.sql.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");
const MIGRATION_NAME = "112_feature_flags.sql";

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

describe("112_feature_flags migration", () => {
  const raw = stripLineComments(readMigration());
  const sql = norm(raw);

  it("exists and is sequential after 111", () => {
    const names = readdirSync(migrationsDir)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    expect(names).toContain(MIGRATION_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    expect(names[idx - 1]).toMatch(/^111_/);
  });

  it("is expand-only and idempotent", () => {
    expect(sql).not.toMatch(/drop\s+table/);
    expect(sql).not.toMatch(/drop\s+column/);
    expect(sql).not.toMatch(/create\s+policy/);
    expect(sql).not.toMatch(/alter\s+table[^;]*disable\s+row\s+level\s+security/);
    expect((sql.match(/create table if not exists/g) ?? []).length).toBe(6);
    expect(sql).toContain("drop trigger if exists");
    expect(sql).toContain("create or replace function");
    expect(sql).toContain("on conflict");
  });

  it("creates the six tables with required columns, keys and checks", () => {
    for (const table of [
      "public.features",
      "public.plan_features",
      "public.account_feature_overrides",
      "public.feature_flags",
      "public.feature_flag_rules",
      "public.feature_flag_audit",
    ]) {
      expect(sql).toContain(`create table if not exists ${table}`);
    }

    expect(sql).toMatch(/create table if not exists public\.features \([^;]*kind text not null default 'capability'/);
    expect(sql).toContain("check (kind in ('module', 'capability'))");

    expect(sql).toMatch(/create table if not exists public\.plan_features \([^;]*plan_id text not null references public\.plans\(id\) on delete cascade/);
    expect(sql).toMatch(/feature_key text not null references public\.features\(key\) on delete cascade/);
    expect(sql).toContain("enabled boolean not null default true");
    expect(sql).toContain("limit_value integer");
    expect(sql).toContain("primary key (plan_id, feature_key)");

    expect(sql).toMatch(/create table if not exists public\.account_feature_overrides \([^;]*account_id uuid not null references public\.accounts\(id\) on delete cascade/);
    expect(sql).toContain("feature_key text not null references public.features(key) on delete cascade");
    expect(sql).toContain("reason text");
    expect(sql).toContain("expires_at timestamptz");
    expect(sql).toContain("granted_by uuid references auth.users(id) on delete set null");
    expect(sql).toContain("unique (account_id, feature_key)");
    expect(sql).toContain("idx_account_feature_overrides_account");

    expect(sql).toMatch(/create table if not exists public\.feature_flags \([^;]*default_enabled boolean not null default false/);
    expect(sql).toContain("check (status in ('active', 'archived'))");
    expect(sql).toContain("updated_by uuid references auth.users(id) on delete set null");

    expect(sql).toMatch(/create table if not exists public\.feature_flag_rules \([^;]*flag_key text not null references public\.feature_flags\(key\) on delete cascade/);
    expect(sql).toContain("check (subject_type in ('global', 'user', 'account', 'plan', 'rollout'))");
    expect(sql).toContain("check (rollout_percentage between 0 and 100)");
    expect(sql).toContain("feature_flag_rules_subject_coherence_check");
    expect(sql).toContain("(subject_type = 'global' and subject_id is null and rollout_percentage is null)");
    expect(sql).toContain("(subject_type = 'rollout' and subject_id is null and rollout_percentage is not null)");
    expect(sql).toContain("(subject_type in ('user', 'account', 'plan') and subject_id is not null and rollout_percentage is null)");
    expect(sql).toContain("idx_feature_flag_rules_flag_key");

    expect(sql).toMatch(/create table if not exists public\.feature_flag_audit \([^;]*entity text not null/);
    expect(sql).toContain("check (entity in ('flag', 'rule', 'plan_feature', 'account_override'))");
    expect(sql).toContain("check (action in ('insert', 'update', 'delete'))");
    expect(sql).toContain("before jsonb");
    expect(sql).toContain("after jsonb");
    expect(sql).toContain("actor_user_id uuid");
  });

  it("installs updated_at and generic JSONB audit triggers", () => {
    for (const table of [
      "features",
      "plan_features",
      "account_feature_overrides",
      "feature_flags",
      "feature_flag_rules",
    ]) {
      expect(sql).toMatch(
        new RegExp(`create trigger set_updated_at before update on public\\.${table} for each row execute function update_updated_at_column\\(\\)`),
      );
    }

    const auditFn = functionBody(raw, "feature_flag_audit_trigger");
    expect(sql).toMatch(
      /create or replace function public\.feature_flag_audit_trigger\(\) returns trigger language plpgsql security definer set search_path = public/,
    );
    expect(auditFn).toContain("to_jsonb(new)");
    expect(auditFn).toContain("to_jsonb(old)");
    expect(auditFn).toContain("auth.uid()");
    expect(auditFn).toContain("insert into public.feature_flag_audit");
    expect(auditFn).toContain("when 'flag' then v_row ->> 'key'");
    expect(auditFn).toContain("when 'rule' then v_row ->> 'id'");
    expect(auditFn).toContain("when 'plan_feature' then (v_row ->> 'plan_id') || ':' || (v_row ->> 'feature_key')");
    expect(auditFn).toContain("when 'account_override' then (v_row ->> 'account_id') || ':' || (v_row ->> 'feature_key')");

    for (const [table, entity] of [
      ["feature_flags", "flag"],
      ["feature_flag_rules", "rule"],
      ["plan_features", "plan_feature"],
      ["account_feature_overrides", "account_override"],
    ] as const) {
      expect(sql).toContain(
        `create trigger feature_flag_audit after insert or update or delete on public.${table} for each row execute function public.feature_flag_audit_trigger('${entity}')`,
      );
    }
  });

  it("enables RLS with no policies and grants DML only to service_role on all six tables", () => {
    for (const table of [
      "features",
      "plan_features",
      "account_feature_overrides",
      "feature_flags",
      "feature_flag_rules",
      "feature_flag_audit",
    ]) {
      expect(sql).toContain(`alter table public.${table} enable row level security;`);
      expect(sql).toContain(`revoke all on table public.${table} from public, anon, authenticated;`);
      expect(sql).toContain(
        `grant select, insert, update, delete on table public.${table} to service_role;`,
      );
    }
  });

  it("account_has_feature implements override > live plan_features > false and is service_role only", () => {
    expect(sql).toMatch(
      /create or replace function public\.account_has_feature\(\s*target_account_id uuid,\s*target_feature_key text\s*\) returns boolean language sql stable security definer set search_path = public/,
    );
    const body = functionBody(raw, "account_has_feature");
    expect(body).toContain("from public.account_feature_overrides o");
    expect(body).toContain("(o.expires_at is null or o.expires_at > now())");
    expect(body).toContain("from public.subscriptions s");
    expect(body).toContain("join public.plan_features pf");
    expect(body).toContain("s.status in ('trialing', 'active')");
    expect(body).toContain("(s.status <> 'trialing' or s.trial_ends_at > now())");
    expect(body).toMatch(/,\s*false\s*\)/);

    // Override comes before plan_features in COALESCE.
    expect(body.indexOf("account_feature_overrides")).toBeLessThan(
      body.indexOf("plan_features"),
    );

    expect(sql).toMatch(
      /revoke all on function public\.account_has_feature\(uuid, text\) from public, anon, authenticated;/,
    );
    expect(sql).toMatch(
      /grant execute on function public\.account_has_feature\(uuid, text\) to service_role;/,
    );
  });

  it("account_has_module is redeclared to delegate and keeps service_role-only grants", () => {
    expect(sql).toMatch(
      /create or replace function public\.account_has_module\(\s*target_account_id uuid,\s*target_module text\s*\) returns boolean language sql stable security definer set search_path = public/,
    );
    const body = functionBody(raw, "account_has_module");
    expect(body).toContain("public.account_has_feature(target_account_id, target_module)");
    expect(sql).toMatch(
      /revoke all on function public\.account_has_module\(uuid, text\) from public, anon, authenticated;/,
    );
    expect(sql).toMatch(
      /grant execute on function public\.account_has_module\(uuid, text\) to service_role;/,
    );
  });

  it("seeds features, plan_features matrix and the 11 production flags idempotently", () => {
    expect(sql).toContain("insert into public.features (key, name, description, kind) values");
    for (const key of [
      "crm_ai",
      "collections",
      "scheduling",
      "dian",
      "parser",
      "payments.wompi_byoa",
      "payments.bank_transfer",
      "payments.receipt_review",
    ]) {
      expect(sql).toContain(`('${key}',`);
    }
    expect(sql).toContain("on conflict (key) do update set");

    expect(sql).toContain("insert into public.plan_features (plan_id, feature_key, enabled)");
    expect(sql).toContain("when f.kind = 'module' then f.key = any (p.modules)");
    expect(sql).toContain("p.id in ('starter', 'pro', 'business')");
    expect(sql).toContain("on conflict (plan_id, feature_key) do update");

    const expectedFlags: Array<[string, boolean]> = [
      ["scheduling_enabled", true],
      ["scheduling_google_sync_enabled", false],
      ["scheduling_deposits_enabled", true],
      ["parser_enabled", true],
      ["dian_enabled", true],
      ["dian_email_enabled", false],
      ["single_session_enforced", true],
      ["conversation_send_enforcement", true],
      ["ai_quota_enforcement", true],
      ["ai_breaker_enabled", true],
      ["ai_addon_packs_enabled", true],
    ];
    for (const [key, value] of expectedFlags) {
      expect(sql).toContain(`('${key}',`);
      const pattern = new RegExp(
        `\\('${key}',\\s*'[^']*',\\s*'[^']*',\\s*${value}\\)`,
      );
      expect(sql).toMatch(pattern);
    }
    expect(sql).toContain("on conflict (key) do nothing");
  });

  it("redeclares redeem_invitation with the full guard plus account_feature_overrides", () => {
    expect(sql).toContain("create or replace function public.redeem_invitation(");
    const body = functionBody(raw, "redeem_invitation");
    expect(body).toContain("from account_feature_overrides where account_id = v_old_account_id");
    expect(body).toContain("seat_limit_reached");
    expect(body).toContain("account_seat_limit(v_inv.account_id)");
    expect(body).toContain("from lead_qualifications where account_id = v_old_account_id");
    expect(body).toContain("from dian_outbox where account_id = v_old_account_id");
    expect(sql).toContain(
      "alter function public.redeem_invitation(text) owner to postgres;",
    );
    expect(sql).toMatch(
      /revoke all on function public\.redeem_invitation\(text\) from public;/,
    );
    expect(sql).toMatch(
      /grant execute on function public\.redeem_invitation\(text\) to authenticated;/,
    );
  });

  it("verify-schema, tenant-write and functional checks assert migration 112", () => {
    const verify = readFileSync(
      join(repoRoot(), "supabase", "ci", "verify-schema.sql"),
      "utf8",
    );
    for (const needle of [
      "migration 112 did not apply",
      "feature_flags seed values are wrong",
      "plan_features seed matrix is incomplete",
      "account_feature_overrides",
      "account_has_feature",
      "feature_flag_audit_trigger",
    ]) {
      expect(verify).toContain(needle);
    }

    const tenant = readFileSync(
      join(repoRoot(), "supabase", "ci", "tenant-write-checks.sql"),
      "utf8",
    );
    expect(tenant).toContain("Feature flags + entitlements (112)");
    expect(tenant).toContain("account_feature_overrides");

    const checksPath = join(
      repoRoot(),
      "supabase",
      "ci",
      "feature-flags-checks.sql",
    );
    expect(existsSync(checksPath)).toBe(true);
    const checks = readFileSync(checksPath, "utf8");
    for (const needle of [
      "free plan entitlements are wrong",
      "starter plan entitlements are wrong",
      "pro plan entitlements are wrong",
      "business plan entitlements are wrong",
      "account_has_module delegation is wrong",
      "expired true override was applied",
      "flag insert was not audited",
      "authenticated read %",
      "anon read %",
      "ROLLBACK;",
    ]) {
      expect(checks).toContain(needle);
    }
  });
});
