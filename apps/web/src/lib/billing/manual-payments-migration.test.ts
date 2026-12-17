/**
 * Static verification of migration 113 (manual bank transfers /
 * Bre-B). Functional behavior is covered by
 * supabase/ci/manual-payments-checks.sql and tenant-write-checks.sql.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");
const MIGRATION_NAME = "113_manual_payments.sql";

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

const verifySchema = readFileSync(
  join(repoRoot(), "supabase", "ci", "verify-schema.sql"),
  "utf8",
);
const manualChecks = readFileSync(
  join(repoRoot(), "supabase", "ci", "manual-payments-checks.sql"),
  "utf8",
);
const tenantChecks = readFileSync(
  join(repoRoot(), "supabase", "ci", "tenant-write-checks.sql"),
  "utf8",
);
const registrySource = readFileSync(
  join(repoRoot(), "libs", "feature-flags", "src", "index.ts"),
  "utf8",
);

describe("113_manual_payments migration", () => {
  const raw = stripLineComments(readMigration());
  const sql = norm(raw);

  it("exists and is sequential after 112", () => {
    const names = readdirSync(migrationsDir)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    expect(names).toContain(MIGRATION_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    expect(names[idx - 1]).toMatch(/^112_/);
  });

  it("is expand-only and idempotent", () => {
    expect(sql).not.toMatch(/drop\s+table/);
    expect(sql).not.toMatch(/drop\s+column/);
    expect(sql).not.toMatch(/alter\s+table[^;]*disable\s+row\s+level\s+security/);
    expect((sql.match(/create table if not exists/g) ?? []).length).toBe(3);
    expect(sql).toContain("create table if not exists public.account_bank_accounts");
    expect(sql).toContain("create table if not exists public.manual_payment_requests");
    expect(sql).toContain("create table if not exists public.manual_payment_receipts");
    expect(sql).toContain("if not exists");
    expect(sql).toContain("on conflict (key) do nothing");
  });

  it("defines bank account columns, checks, default uniqueness, RLS and grants", () => {
    expect(sql).toMatch(
      /create table if not exists public\.account_bank_accounts \([^;]*account_id uuid not null references public\.accounts\(id\) on delete cascade/,
    );
    for (const column of [
      "label",
      "bank_name",
      "account_type",
      "account_number",
      "id_type",
      "id_number",
      "holder_name",
      "bre_b_key",
      "is_default",
      "created_by_user_id",
    ]) {
      expect(sql).toContain(column);
    }
    expect(sql).toContain("check (account_type in ('savings', 'checking'))");
    expect(sql).toContain("check (account_number ~ '^[0-9]{4,40}$')");
    expect(sql).toContain("check (id_type in ('cc', 'nit'))");
    expect(sql).toContain("check (id_number ~ '^[0-9]{5,20}$')");
    expect(sql).toContain("create unique index if not exists uq_account_bank_accounts_default");
    expect(sql).toContain("where is_default");
    expect(sql).toContain("alter table public.account_bank_accounts enable row level security");
    expect(sql).toContain("create policy account_bank_accounts_select");
    expect(sql).toContain("is_account_member(account_id)");
    expect(sql).toContain("grant select on table public.account_bank_accounts to authenticated");
    expect(sql).toContain(
      "grant select, insert, update, delete on table public.account_bank_accounts to service_role",
    );
  });

  it("defines requests and receipts columns/checks/unique idempotency", () => {
    expect(sql).toMatch(
      /create table if not exists public\.manual_payment_requests \([^;]*bank_account_snapshot jsonb not null/,
    );
    expect(sql).toContain("amount_cents integer not null check (amount_cents > 0)");
    expect(sql).toContain("check (status in ('pending', 'confirmed', 'rejected', 'expired', 'cancelled'))");
    expect(sql).toContain("expires_at timestamptz not null default (now() + interval '30 days')");
    expect(sql).toContain("create unique index if not exists uq_manual_payment_requests_account_request");
    expect(sql).toContain("on public.manual_payment_requests (account_id, request_id)");
    expect(sql).toContain("references public.account_bank_accounts(id) on delete set null");

    expect(sql).toMatch(
      /create table if not exists public\.manual_payment_receipts \([^;]*payment_request_id uuid not null references public\.manual_payment_requests\(id\) on delete cascade/,
    );
    expect(sql).toContain("references public.parser_documents(id) on delete set null");
    expect(sql).toContain("check (status in ('processing', 'needs_review', 'failed', 'confirmed', 'rejected'))");
    expect(sql).toContain("create unique index if not exists uq_manual_payment_receipts_parser_document");
    expect(sql).toContain("alter table public.manual_payment_requests enable row level security");
    expect(sql).toContain("alter table public.manual_payment_receipts enable row level security");
    expect(sql).toContain("create policy manual_payment_requests_select");
    expect(sql).toContain("create policy manual_payment_receipts_select");
  });

  it("extends parser_documents with purpose/payment_request_id and parser filters exist", () => {
    expect(sql).toContain(
      "add column if not exists purpose text not null default 'parser'",
    );
    expect(sql).toContain("add column if not exists payment_request_id uuid");
    expect(sql).toContain("parser_documents_purpose_check");
    expect(sql).toContain("check (purpose in ('parser', 'payment_receipt'))");
    expect(sql).toContain("parser_documents_payment_request_id_fkey");
    expect(sql).toContain("idx_parser_documents_account_purpose_status");

    for (const rel of [
      "src/lib/parser/documents.ts",
      "src/lib/parser/export.ts",
      "src/lib/parser/inbound.ts",
    ]) {
      const source = readFileSync(join(repoRoot(), "apps", "web", rel), "utf8");
      expect(source).toContain('eq("purpose", "parser")');
    }
  });

  it("seeds both manual-payments flags default false and the registry matches", () => {
    expect(sql).toContain("'payments_bank_transfer_enabled'");
    expect(sql).toContain("'payments_receipt_review_enabled'");
    expect(registrySource).toContain("payments_bank_transfer_enabled:");
    expect(registrySource).toContain("payments_receipt_review_enabled:");
  });

  it("redeclares redeem_invitation preserving prior guards and adding the three tables", () => {
    const body = functionBody(raw, "redeem_invitation");
    for (const table of [
      "account_bank_accounts",
      "manual_payment_requests",
      "manual_payment_receipts",
      "account_feature_overrides",
      "lead_qualifications",
      "parser_documents",
    ]) {
      expect(body).toContain(
        `from ${table} where account_id = v_old_account_id`,
      );
    }
    expect(body).toContain("seat_limit_reached");
  });

  it("CI checks cover schema/RLS/tenant guard/flags", () => {
    expect(verifySchema).toContain("migration 113 did not apply");
    expect(verifySchema).toContain("manual-payments table is missing");
    expect(verifySchema).toContain("manual-payments feature flag seeds are wrong");
    expect(verifySchema).toContain("account_bank_accounts");

    expect(manualChecks).toContain("manual-payments feature flags are missing or not default-off");
    expect(manualChecks).toContain("account A saw foreign bank accounts");
    expect(manualChecks).toContain("redeem_invitation ignored manual payment data");
    expect(manualChecks).toContain("manual_payment_requests");
    expect(manualChecks).toContain("manual_payment_receipts");

    expect(tenantChecks).toContain("account B saw account A bank accounts");
    expect(tenantChecks).toContain("account B saw account A manual payment requests");
    expect(tenantChecks).toContain("account B saw account A manual payment receipts");
    expect(existsSync(join(repoRoot(), "supabase", "ci", "manual-payments-checks.sql"))).toBe(true);
  });
});
