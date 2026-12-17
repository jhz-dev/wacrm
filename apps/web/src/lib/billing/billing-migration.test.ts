/**
 * Static verification of migration 061 (billing SaaS).
 *
 * Follows the precedent of `src/lib/auth/membership-integrity-migration.test.ts`:
 * migrations are parsed as text because the test suite runs without a live
 * database. These assertions lock the decisions recorded in the vault
 * ("Plan - Build Fase 1", Etapa 0, 2026-12-10):
 *
 *  - D1: plan seed follows the APPROVED tier structure (2026-12-09), not the
 *    older Schema doc: starter={crm_ai,collections}, pro adds `scheduling`,
 *    business adds `dian,parser`.
 *  - D3: trial is per-tier — 15 days Starter, 20 days Pro/Business.
 *  - Multi-gateway: `subscriptions.payment_provider` exists from day one
 *    (Wompi decision doc, architecture condition #1).
 *  - Forward compatibility (R4): `billing_metric` already includes
 *    `appointments` so Fase 2 (M5) never needs an ALTER TYPE.
 *  - Client access is SELECT-only; every write goes through the service
 *    role (webhooks, renewal cron).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");

const MIGRATION_NAME = "073_billing_saas.sql";

function readMigration(): string {
  return readFileSync(join(migrationsDir, MIGRATION_NAME), "utf8");
}

/** Whitespace-collapsed, lowercased SQL for robust regex matching. */
function norm(sql: string): string {
  return sql.replace(/\s+/g, " ").toLowerCase();
}

describe("073_billing_saas migration", () => {
  it("exists and is the first migration after the upstream chain (069)", () => {
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith(".sql"))
      .sort();
    expect(names).toContain(MIGRATION_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    expect(names[idx - 1]).toMatch(/^069_/);
  });

  describe("enum types", () => {
    it("creates subscription_status guarded for idempotency", () => {
      const sql = norm(readMigration());
      expect(sql).toMatch(/pg_type where typname = 'subscription_status'/);
      expect(sql).toMatch(
        /create type subscription_status as enum \('trialing', ?'active', ?'past_due', ?'canceled'\)/,
      );
    });

    it("creates billing_metric including appointments (forward-compatible with Fase 2)", () => {
      const sql = norm(readMigration());
      expect(sql).toMatch(/pg_type where typname = 'billing_metric'/);
      const metric = sql.match(/create type billing_metric as enum \(([^)]*)\)/);
      expect(metric).not.toBeNull();
      for (const value of [
        "conversations",
        "ai_messages",
        "payment_links",
        "invoices_dian",
        "appointments",
      ]) {
        expect(metric![1]).toContain(`'${value}'`);
      }
    });
  });

  describe("tables", () => {
    it.each([
      "plans",
      "subscriptions",
      "usage_counters",
      "billing_invoices",
      "wompi_events",
    ])("creates %s idempotently", (table) => {
      const sql = norm(readMigration());
      expect(sql).toContain(`create table if not exists ${table} `);
    });

    it("gives subscriptions a payment_provider column defaulting to wompi (multi-gateway from day one)", () => {
      const sql = norm(readMigration());
      expect(sql).toMatch(
        /payment_provider text not null default 'wompi'/,
      );
    });

    it("enforces one active subscription per account with a partial unique index", () => {
      const sql = norm(readMigration());
      expect(sql).toMatch(
        /create unique index if not exists subscriptions_one_active_per_account on subscriptions \(account_id\) where status in \('trialing', ?'active', ?'past_due'\)/,
      );
    });

    it("keys usage_counters per account/period/metric", () => {
      const sql = norm(readMigration());
      expect(sql).toMatch(/primary key \(account_id, period, metric\)/);
    });
  });

  describe("plan seed (D1: approved tier structure)", () => {
    it("seeds starter at 90000 COP with crm_ai+collections", () => {
      const sql = norm(readMigration());
      expect(sql).toMatch(
        /\('starter', 'starter', 90000, 900000, '\{crm_ai,collections\}'/,
      );
    });

    it("seeds pro at 150000 COP adding scheduling", () => {
      const sql = norm(readMigration());
      expect(sql).toMatch(
        /\('pro', 'pro', 150000, 1500000, '\{crm_ai,collections,scheduling\}'/,
      );
    });

    it("seeds business with the full suite (price overridden to 249000 by 096)", () => {
      const sql = norm(readMigration());
      expect(sql).toMatch(
        /\('business', 'business', \d+, \d+, '\{crm_ai,collections,scheduling,dian,parser\}'/,
      );
      const priceSql = norm(
        readFileSync(join(migrationsDir, "096_business_price_249k.sql"), "utf8"),
      );
      expect(priceSql).toMatch(
        /update plans set price_cop_monthly = 249000, price_cop_yearly = 2490000 where id = 'business'/,
      );
    });

    it("seed is idempotent (ON CONFLICT DO NOTHING)", () => {
      const sql = norm(readMigration());
      expect(sql).toMatch(/on conflict \(id\) do nothing/);
    });
  });

  describe("row level security", () => {
    it.each([
      "plans",
      "subscriptions",
      "usage_counters",
      "billing_invoices",
      "wompi_events",
    ])("enables RLS on %s", (table) => {
      const sql = norm(readMigration());
      expect(sql).toContain(`alter table ${table} enable row level security`);
    });

    it("grants clients SELECT only — no INSERT/UPDATE/DELETE policies on billing tables", () => {
      const sql = readMigration();
      const policies = [...sql.matchAll(/CREATE POLICY\s+(\w+)\s+ON\s+(\w+)([^;]*)/gi)];
      const billingTables = new Set([
        "plans",
        "subscriptions",
        "usage_counters",
        "billing_invoices",
        "wompi_events",
      ]);
      expect(policies.length).toBeGreaterThan(0);
      for (const [, name, table, rest] of policies) {
        if (!billingTables.has(table.toLowerCase())) continue;
        // plans may be readable by anyone (pricing page); the rest by members.
        expect(rest.toUpperCase()).toContain("SELECT");
        expect(rest.toUpperCase()).not.toMatch(/FOR\s+(INSERT|UPDATE|DELETE|ALL)/);
        expect(name).toBeTruthy();
      }
    });

    it("scopes member reads with is_account_member", () => {
      const sql = norm(readMigration());
      const memberPolicies = sql.match(/is_account_member\(account_id, 'viewer'\)/g) ?? [];
      // subscriptions, usage_counters, billing_invoices — at least 3.
      expect(memberPolicies.length).toBeGreaterThanOrEqual(3);
    });
  });

  describe("helper functions", () => {
    function functionBody(name: string): string {
      const sql = readMigration();
      const header = new RegExp(
        `CREATE OR REPLACE FUNCTION ${name}\\s*\\(`,
        "i",
      );
      const start = sql.search(header);
      expect(start, `${name} must be defined`).toBeGreaterThanOrEqual(0);
      const bodyStart = sql.indexOf("$$", start);
      const bodyEnd = sql.indexOf("$$", bodyStart + 2);
      return norm(sql.slice(bodyStart + 2, bodyEnd));
    }

    it("account_has_module is SECURITY DEFINER and honors trial expiry", () => {
      const sql = norm(readMigration());
      expect(sql).toMatch(
        /create or replace function account_has_module\([^)]*\)[^$]*security definer/,
      );
      const body = functionBody("account_has_module");
      expect(body).toMatch(/status in \('trialing', ?'active'\)/);
      expect(body).toMatch(/trial_ends_at > now\(\)/);
      expect(body).toMatch(/modules @> array\[target_module\]/);
    });

    it("increment_usage is SECURITY DEFINER and upserts the monthly counter", () => {
      const sql = norm(readMigration());
      expect(sql).toMatch(
        /create or replace function increment_usage\([^)]*\)[^$]*security definer/,
      );
      const body = functionBody("increment_usage");
      expect(body).toMatch(/on conflict \(account_id, period, metric\)/);
      expect(body).toMatch(/used = usage_counters\.used \+ excluded\.used/);
    });

    it("start_trial creates a trialing subscription — 15 days Starter, 20 days the rest (D3)", () => {
      const sql = norm(readMigration());
      expect(sql).toMatch(
        /create or replace function start_trial\([^)]*\)[^$]*security definer/,
      );
      const body = functionBody("start_trial");
      expect(body).toMatch(/'trialing'/);
      expect(body).toMatch(/15/);
      expect(body).toMatch(/20/);
      expect(body).toMatch(/target_plan = 'starter'/);
    });
  });

  describe("COP defaults", () => {
    it("flips accounts.default_currency column default to COP", () => {
      const sql = norm(readMigration());
      expect(sql).toMatch(
        /alter table accounts alter column default_currency set default 'cop'/,
      );
    });
  });
});
