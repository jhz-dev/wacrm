import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");
const MIGRATION_NAME = "093_conversation_quota_metric.sql";

function readMigration(): string {
  return readFileSync(join(migrationsDir, MIGRATION_NAME), "utf8");
}

function norm(sql: string): string {
  return sql.replace(/\s+/g, " ");
}

function stripLineComments(sql: string): string {
  return sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
}

function functionBody(sql: string, name: string): string {
  const header = new RegExp(
    `create\\s+or\\s+replace\\s+function\\s+public\\.${name}\\s*\\(`,
    "i",
  );
  const start = sql.search(header);
  expect(start, `${name} must be defined`).toBeGreaterThanOrEqual(0);
  const bodyStart = sql.indexOf("$$", start);
  const bodyEnd = sql.indexOf("$$", bodyStart + 2);
  return norm(sql.slice(bodyStart + 2, bodyEnd));
}

describe("migración 093 — cuota mensual de conversaciones", () => {
  it("existe y es la siguiente después de 092", () => {
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith(".sql"))
      .sort();
    expect(names).toContain(MIGRATION_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    expect(names[idx - 1]).toMatch(/^092_/);
  });

  it("extiende notifications.type con conversation_quota_exhausted preservando todos los tipos previos", () => {
    const sql = readMigration();
    expect(sql).toMatch(/DROP CONSTRAINT IF EXISTS notifications_type_check/i);
    expect(sql).toMatch(
      /ADD CONSTRAINT notifications_type_check\s+CHECK \(type IN \(/i,
    );
    for (const type of [
      "conversation_assigned",
      "billing_trial_ended",
      "billing_payment_failed",
      "billing_renewal_paid",
      "payment_link_paid",
      "billing_trial_reminder",
      "ai_quota_exhausted",
      "conversation_quota_exhausted",
    ]) {
      expect(sql).toContain(`'${type}'`);
    }
  });

  it("crea conversation_quota_usage con PK, cascades, índice, RLS SELECT-only y grants", () => {
    const sql = norm(stripLineComments(readMigration()));
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS conversation_quota_usage \(/i);
    expect(sql).toMatch(
      /account_id uuid NOT NULL REFERENCES accounts\(id\) ON DELETE CASCADE/i,
    );
    expect(sql).toMatch(
      /conversation_id uuid NOT NULL REFERENCES conversations\(id\) ON DELETE CASCADE/i,
    );
    expect(sql).toMatch(/period date NOT NULL/i);
    expect(sql).toMatch(/first_inbound_at timestamptz NOT NULL DEFAULT now\(\)/i);
    expect(sql).toMatch(/within_quota boolean NOT NULL DEFAULT true/i);
    expect(sql).toMatch(/created_at timestamptz NOT NULL DEFAULT now\(\)/i);
    expect(sql).toMatch(/PRIMARY KEY \(account_id, conversation_id, period\)/i);
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_conversation_quota_usage_account_period ON conversation_quota_usage \(account_id, period\);/i,
    );
    expect(sql).toMatch(
      /ALTER TABLE conversation_quota_usage ENABLE ROW LEVEL SECURITY;/i,
    );
    expect(sql).toMatch(
      /CREATE POLICY conversation_quota_usage_select ON conversation_quota_usage FOR SELECT USING \(is_account_member\(account_id\)\);/i,
    );
    expect(sql).not.toMatch(
      /CREATE POLICY [^;]* ON conversation_quota_usage FOR (INSERT|UPDATE|DELETE|ALL)/i,
    );
    expect(sql).toMatch(
      /REVOKE ALL ON TABLE conversation_quota_usage FROM anon, authenticated;/i,
    );
    expect(sql).toMatch(
      /GRANT SELECT ON TABLE conversation_quota_usage TO authenticated;/i,
    );
    expect(sql).toMatch(
      /GRANT ALL ON TABLE conversation_quota_usage TO service_role;/i,
    );
  });

  it("backfillea el mes UTC en curso desde messages y recalcula solo el contador actual", () => {
    const sql = norm(stripLineComments(readMigration()));
    expect(sql).toMatch(/JOIN conversations c ON c\.id = m\.conversation_id/i);
    expect(sql).toMatch(/c\.account_id/i);
    expect(sql).toMatch(/m\.sender_type = 'customer'/i);
    expect(sql).toMatch(/COALESCE\(m\.content_type, ''\) <> 'reaction'/i);
    expect(sql).toMatch(/m\.created_at >= date_trunc\('month', now\(\)\)/i);
    expect(sql).toMatch(/m\.created_at < date_trunc\('month', now\(\)\) \+ interval '1 month'/i);
    expect(sql).toMatch(/GROUP BY c\.account_id, m\.conversation_id/i);
    expect(sql).toMatch(/s\.status IN \('trialing', 'active', 'past_due'\)/i);
    expect(sql).toMatch(/row_number\(\) OVER \( PARTITION BY w\.account_id ORDER BY w\.first_inbound_at, w\.conversation_id \)/i);
    expect(sql).toMatch(/r\.plan_limit IS NULL OR r\.rn <= r\.plan_limit/i);
    expect(sql).toMatch(
      /ON CONFLICT \(account_id, conversation_id, period\) DO NOTHING/i,
    );
    expect(sql).toMatch(
      /DELETE FROM usage_counters WHERE period = date_trunc\('month', now\(\)\)::date AND metric = 'conversations';/i,
    );
    expect(sql).toMatch(
      /INSERT INTO usage_counters \(account_id, period, metric, used\) SELECT u\.account_id, date_trunc\('month', now\(\)\)::date, 'conversations', count\(\*\)::integer FROM conversation_quota_usage u/i,
    );
  });

  it("record_inbound_conversation_usage es SECURITY DEFINER, atómica, tenant-scoped y solo service_role", () => {
    const raw = stripLineComments(readMigration());
    const sql = norm(raw);
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.record_inbound_conversation_usage\( p_account_id uuid, p_conversation_id uuid \)/i,
    );
    expect(sql).toMatch(
      /RETURNS TABLE \( conversation_found boolean, recorded boolean, period date, used integer, quota_limit integer, within_quota boolean, quota_exhausted boolean, newly_exhausted boolean, notified boolean \)/i,
    );
    const header = raw.slice(
      raw.indexOf(
        "CREATE OR REPLACE FUNCTION public.record_inbound_conversation_usage",
      ),
      raw.indexOf(
        "AS $$",
        raw.indexOf(
          "CREATE OR REPLACE FUNCTION public.record_inbound_conversation_usage",
        ),
      ),
    );
    expect(norm(header)).toMatch(/SECURITY DEFINER/i);
    expect(norm(header)).toMatch(/SET search_path = public/i);
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.record_inbound_conversation_usage\(uuid, uuid\) FROM PUBLIC, anon, authenticated;/i,
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.record_inbound_conversation_usage\(uuid, uuid\) TO service_role;/i,
    );
    expect(sql).not.toMatch(
      /GRANT EXECUTE ON FUNCTION public\.record_inbound_conversation_usage\(uuid, uuid\) TO (authenticated|anon|PUBLIC)/i,
    );

    const body = functionBody(raw, "record_inbound_conversation_usage");
    // Lock tenancy (conversation then counter); cross-tenant not found.
    expect(body).toMatch(
      /FROM conversations c WHERE c\.id = p_conversation_id AND c\.account_id = p_account_id FOR UPDATE/i,
    );
    expect(body).toMatch(
      /IF NOT FOUND THEN RETURN QUERY SELECT false, false, v_period, 0, NULL::integer, false, false, false, false;/i,
    );
    expect(body).toMatch(/FROM subscriptions s JOIN plans p ON p\.id = s\.plan_id/i);
    expect(body).toMatch(/p\.max_conversations_mo/i);
    // Counter upsert + lock.
    expect(body).toMatch(
      /INSERT INTO usage_counters \(account_id, period, metric, used\) VALUES \(p_account_id, v_period, 'conversations', 0\) ON CONFLICT \(account_id, period, metric\) DO NOTHING;/i,
    );
    expect(body).toMatch(/FOR UPDATE/i);
    // Quota computation, promotion on upgrade, idempotent existing row.
    expect(body).toMatch(/v_within := \(v_limit IS NULL OR v_used < v_limit\)/i);
    expect(body).toMatch(/v_within_count < v_limit/i);
    expect(body).toMatch(/UPDATE conversation_quota_usage SET within_quota = true/i);
    expect(body).toMatch(/NOT v_existing/i);
    expect(body).toMatch(/UPDATE usage_counters SET used = used \+ 1/i);
    // Notification only when blocked/over-limit; once per account/period;
    // recipients owner/admin with accounts.owner_user_id fallback; error
    // isolated from return.
    expect(body).toMatch(/IF v_limit IS NOT NULL AND NOT v_within THEN/i);
    expect(body).toMatch(/conversation_quota_exhausted/i);
    expect(body).toMatch(/pr\.account_role IN \('owner', 'admin'\)/i);
    expect(body).toMatch(/a\.owner_user_id/i);
    expect(body).toMatch(/EXCEPTION WHEN OTHERS THEN RAISE WARNING/i);
    expect(body).toMatch(/n\.created_at >= date_trunc\('month', now\(\)\)/i);
  });

  it("redeem_invitation suma conversation_quota_usage al data-guard", () => {
    const body = functionBody(readMigration(), "redeem_invitation");
    expect(body).toMatch(
      /UNION ALL SELECT 1 FROM conversation_quota_usage WHERE account_id = v_old_account_id/i,
    );
    expect(body).toMatch(
      /UNION ALL SELECT 1 FROM ai_conversation_usage WHERE account_id = v_old_account_id/i,
    );
  });

  it("es expand-only: no dropea tablas/columnas ni cambia tipos", () => {
    const sql = norm(stripLineComments(readMigration())).toLowerCase();
    expect(sql).not.toMatch(/drop table/);
    expect(sql).not.toMatch(/drop column/);
    expect(sql).not.toMatch(/alter column/);
  });

  it("el webhook usa la RPC nueva y eliminó el viejo incrementUsage('conversations')", () => {
    const route = readFileSync(
      join(process.cwd(), "src", "app", "api", "whatsapp", "webhook", "route.ts"),
      "utf8",
    );
    expect(route).not.toContain("incrementUsage");
    expect(route).toContain("recordConversationInboundUsage");
    expect(route).toContain("conversationQuotaAllowed: quotaUsage.withinQuota");
  });

  it("verify-schema.sql afirma la tabla, RLS/grants, RPC y tipo de notificación de 093", () => {
    const verify = readFileSync(
      join(repoRoot(), "supabase", "ci", "verify-schema.sql"),
      "utf8",
    );
    for (const needle of [
      "conversation_quota_usage",
      "idx_conversation_quota_usage_account_period",
      "conversation_quota_usage_select",
      "within_quota",
      "record_inbound_conversation_usage(uuid,uuid)",
      "conversation_quota_exhausted",
      "c.account_id = p_account_id",
    ]) {
      expect(verify).toContain(needle);
    }
  });
});
