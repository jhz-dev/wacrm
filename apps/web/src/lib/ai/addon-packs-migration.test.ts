import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");
const MIGRATION_NAME = "094_ai_addon_packs.sql";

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

describe("migración 094 — paquetes one-time de conversaciones IA", () => {
  it("existe y va después de 091/093", () => {
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith(".sql"))
      .sort();
    expect(names).toContain(MIGRATION_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    expect(idx).toBeGreaterThan(names.findIndex((n) => /^091_/.test(n)));
    expect(idx).toBeGreaterThan(names.findIndex((n) => /^093_/.test(n)));
  });

  it("crea ai_addon_packs con checks, seed editable y RLS SELECT-only", () => {
    const sql = norm(stripLineComments(readMigration()));
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS ai_addon_packs \(/i);
    expect(sql).toMatch(/id text PRIMARY KEY/i);
    expect(sql).toMatch(/metric text NOT NULL DEFAULT 'ai_conversations'/i);
    expect(sql).toMatch(/CHECK \(metric IN \('ai_conversations'\)\)/i);
    expect(sql).toMatch(/quantity integer NOT NULL CHECK \(quantity > 0\)/i);
    expect(sql).toMatch(/price_cop integer NOT NULL CHECK \(price_cop > 0\)/i);
    expect(sql).toMatch(/is_active boolean NOT NULL DEFAULT true/i);
    expect(sql).toMatch(/sort_order integer NOT NULL DEFAULT 0/i);
    expect(sql).toMatch(
      /INSERT INTO ai_addon_packs .*'ai_conv_10'.*10, 30000, true, 1.*ON CONFLICT \(id\) DO NOTHING/i,
    );
    expect(sql).toMatch(/ALTER TABLE ai_addon_packs ENABLE ROW LEVEL SECURITY;/i);
    expect(sql).toMatch(
      /CREATE POLICY ai_addon_packs_read_active ON ai_addon_packs FOR SELECT USING \(is_active\);/i,
    );
    expect(sql).not.toMatch(
      /CREATE POLICY [^;]* ON ai_addon_packs FOR (INSERT|UPDATE|DELETE|ALL)/i,
    );
    expect(sql).toMatch(
      /REVOKE ALL ON TABLE ai_addon_packs FROM anon, authenticated;/i,
    );
    expect(sql).toMatch(
      /GRANT SELECT ON TABLE ai_addon_packs TO authenticated;/i,
    );
    expect(sql).toMatch(/GRANT ALL ON TABLE ai_addon_packs TO service_role;/i);
  });

  it("crea ai_addon_purchases con snapshots, período/expiry, unique pending y RLS member", () => {
    const sql = norm(stripLineComments(readMigration()));
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS ai_addon_purchases \(/i);
    expect(sql).toMatch(
      /account_id uuid NOT NULL REFERENCES accounts\(id\) ON DELETE CASCADE/i,
    );
    expect(sql).toMatch(/pack_id text NOT NULL REFERENCES ai_addon_packs\(id\)/i);
    expect(sql).toMatch(/quantity integer NOT NULL CHECK \(quantity > 0\)/i);
    expect(sql).toMatch(/amount_cop integer NOT NULL CHECK \(amount_cop > 0\)/i);
    expect(sql).toMatch(
      /period date NOT NULL DEFAULT date_trunc\('month', now\(\)\)::date/i,
    );
    expect(sql).toMatch(
      /expires_at timestamptz NOT NULL DEFAULT \(date_trunc\('month', now\(\)\) \+ interval '1 month'\)/i,
    );
    expect(sql).toMatch(
      /status text NOT NULL DEFAULT 'pending' CHECK \(status IN \('pending', 'paid', 'failed', 'void'\)\)/i,
    );
    expect(sql).toMatch(
      /remaining integer NOT NULL DEFAULT 0 CHECK \(remaining >= 0 AND remaining <= quantity\)/i,
    );
    expect(sql).toMatch(/payment_source_id text/i);
    expect(sql).toMatch(/gateway_reference text NOT NULL UNIQUE/i);
    expect(sql).toMatch(/invoice_id uuid REFERENCES billing_invoices\(id\)/i);
    expect(sql).toMatch(/attempts integer NOT NULL DEFAULT 1 CHECK \(attempts >= 0\)/i);
    expect(sql).toMatch(
      /session_expires_at timestamptz DEFAULT \(now\(\) \+ interval '1 hour'\)/i,
    );
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_ai_addon_purchases_account_period ON ai_addon_purchases \(account_id, period, status\);/i,
    );
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_addon_purchases_pending ON ai_addon_purchases \(account_id, pack_id\) WHERE status = 'pending';/i,
    );
    expect(sql).toMatch(
      /ALTER TABLE ai_addon_purchases ENABLE ROW LEVEL SECURITY;/i,
    );
    expect(sql).toMatch(
      /CREATE POLICY ai_addon_purchases_select ON ai_addon_purchases FOR SELECT USING \(is_account_member\(account_id, 'viewer'\)\);/i,
    );
    expect(sql).not.toMatch(
      /CREATE POLICY [^;]* ON ai_addon_purchases FOR (INSERT|UPDATE|DELETE|ALL)/i,
    );
    expect(sql).toMatch(
      /REVOKE ALL ON TABLE ai_addon_purchases FROM anon, authenticated;/i,
    );
    expect(sql).toMatch(
      /GRANT SELECT ON TABLE ai_addon_purchases TO authenticated;/i,
    );
    expect(sql).toMatch(/GRANT ALL ON TABLE ai_addon_purchases TO service_role;/i);
  });

  it("extiende ai_conversation_usage con source y pack_purchase_id", () => {
    const sql = norm(stripLineComments(readMigration()));
    expect(sql).toMatch(
      /ALTER TABLE ai_conversation_usage ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'plan';/i,
    );
    expect(sql).toMatch(
      /ADD CONSTRAINT ai_conversation_usage_source_check CHECK \(source IN \('plan', 'pack'\)\);/i,
    );
    expect(sql).toMatch(
      /ADD COLUMN IF NOT EXISTS pack_purchase_id uuid REFERENCES ai_addon_purchases\(id\) ON DELETE SET NULL;/i,
    );
  });

  it("claim_ai_reply_quota conserva firma/grants y consume plan primero, luego packs FIFO con re-evaluación de pausa", () => {
    const raw = stripLineComments(readMigration());
    const sql = norm(raw);
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.claim_ai_reply_quota\( p_account_id uuid, p_conversation_id uuid \)/i,
    );
    expect(sql).toMatch(
      /RETURNS TABLE \( allowed boolean, reason text, period date, messages_used integer, messages_limit integer, conversations_used integer, conversations_limit integer, conversation_replies integer, conversation_limit integer, conversation_counted boolean \)/i,
    );
    const start = raw.indexOf(
      "CREATE OR REPLACE FUNCTION public.claim_ai_reply_quota",
    );
    const header = raw.slice(start, raw.indexOf("AS $$", start));
    expect(norm(header)).toMatch(/SECURITY DEFINER/i);
    expect(norm(header)).toMatch(/SET search_path = public/i);
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.claim_ai_reply_quota\(uuid, uuid\) FROM PUBLIC, anon, authenticated;/i,
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.claim_ai_reply_quota\(uuid, uuid\) TO service_role;/i,
    );
    expect(sql).not.toMatch(
      /GRANT EXECUTE ON FUNCTION public\.claim_ai_reply_quota\(uuid, uuid\) TO (authenticated|anon|PUBLIC)/i,
    );

    const body = functionBody(raw, "claim_ai_reply_quota");
    // Re-evalúa pausas por cuota incluso del período actual (packs).
    expect(body).toMatch(/v_quota_paused_period <= v_period/i);
    expect(body).toMatch(/ai_autoreply_disabled = false, ai_disable_reason = NULL, ai_quota_paused_period = NULL/i);
    // Plan primero: solo source='plan' consume el cupo del plan.
    expect(body).toMatch(/AND u\.source = 'plan'/i);
    expect(body).toMatch(/v_plan_conversations_used < v_limit_conversations/i);
    // Packs elegibles del período con doble cinturón y FIFO determinístico.
    expect(body).toMatch(/FROM ai_addon_purchases p WHERE p\.account_id = p_account_id/i);
    expect(body).toMatch(/p\.status = 'paid'/i);
    expect(body).toMatch(/p\.period = v_period/i);
    expect(body).toMatch(/p\.expires_at > now\(\)/i);
    expect(body).toMatch(/p\.remaining > 0/i);
    expect(body).toMatch(
      /ORDER BY p\.expires_at ASC, p\.paid_at ASC NULLS LAST, p\.id ASC LIMIT 1 FOR UPDATE/i,
    );
    expect(body).toMatch(/UPDATE ai_addon_purchases SET remaining = remaining - 1 WHERE id = v_pack_id/i);
    // Inserta la fila con su origen.
    expect(body).toMatch(/INSERT INTO ai_conversation_usage \( account_id, conversation_id, period, replies, source, pack_purchase_id \)/i);
    expect(body).toMatch(/v_new_source, v_new_pack_purchase_id/i);
    // No toca manual/handoff: solo limpia si reason = 'quota'.
    expect(body).toMatch(/AND v_disable_reason = 'quota'/i);
    // Reserva atómica y lock de serialización sigue igual.
    expect(body).toMatch(/FOR UPDATE/i);
    expect(body).toMatch(/SET used = used \+ 1/i);
    expect(body).toMatch(/SET ai_reply_count = ai_reply_count \+ 1/i);
  });

  it("release_ai_reply_quota conserva firma/grants y reembolsa +1 al pack solo si sigue vigente/paid", () => {
    const raw = stripLineComments(readMigration());
    const sql = norm(raw);
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.release_ai_reply_quota\( p_account_id uuid, p_conversation_id uuid, p_release_conversation boolean DEFAULT false \)/i,
    );
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.release_ai_reply_quota\(uuid, uuid, boolean\) FROM PUBLIC, anon, authenticated;/i,
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.release_ai_reply_quota\(uuid, uuid, boolean\) TO service_role;/i,
    );
    const body = functionBody(raw, "release_ai_reply_quota");
    expect(body).toMatch(
      /WHERE id = p_conversation_id AND account_id = p_account_id AND ai_reply_count > 0/i,
    );
    expect(body).toMatch(/SET used = GREATEST\(used - 1, 0\)/i);
    expect(body).toMatch(/SET replies = GREATEST\(replies - 1, 0\)/i);
    expect(body).toMatch(
      /DELETE FROM ai_conversation_usage .*RETURNING source, pack_purchase_id INTO v_released_source, v_released_pack_id/i,
    );
    expect(body).toMatch(
      /UPDATE ai_addon_purchases SET remaining = LEAST\(quantity, remaining \+ 1\)/i,
    );
    expect(body).toMatch(/AND status = 'paid'/i);
    expect(body).toMatch(/AND period = v_period/i);
    expect(body).toMatch(/AND expires_at > now\(\)/i);
    expect(body).toMatch(/AND remaining < quantity/i);
    expect(body).toMatch(/v_released_source = 'pack'/i);
  });

  it("grant_ai_addon_purchase es SECURITY DEFINER idempotente y solo service_role", () => {
    const raw = stripLineComments(readMigration());
    const sql = norm(raw);
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.grant_ai_addon_purchase\( p_purchase_id uuid, p_account_id uuid, p_gateway_transaction_id text \)/i,
    );
    const start = raw.indexOf(
      "CREATE OR REPLACE FUNCTION public.grant_ai_addon_purchase",
    );
    const header = raw.slice(start, raw.indexOf("AS $$", start));
    expect(norm(header)).toMatch(/SECURITY DEFINER/i);
    expect(norm(header)).toMatch(/SET search_path = public/i);
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.grant_ai_addon_purchase\(uuid, uuid, text\) FROM PUBLIC, anon, authenticated;/i,
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.grant_ai_addon_purchase\(uuid, uuid, text\) TO service_role;/i,
    );
    expect(sql).not.toMatch(
      /GRANT EXECUTE ON FUNCTION public\.grant_ai_addon_purchase\(uuid, uuid, text\) TO (authenticated|anon|PUBLIC)/i,
    );
    const body = functionBody(raw, "grant_ai_addon_purchase");
    expect(body).toMatch(/SET status = 'paid'/i);
    expect(body).toMatch(/remaining = quantity/i);
    expect(body).toMatch(/paid_at = now\(\)/i);
    expect(body).toMatch(/gateway_transaction_id = p_gateway_transaction_id/i);
    expect(body).toMatch(
      /WHERE id = p_purchase_id AND account_id = p_account_id AND status = 'pending' AND expires_at > now\(\)/i,
    );
    expect(body).toMatch(/RETURN FOUND/i);
  });

  it("redeem_invitation suma ai_addon_purchases al data-guard sin borrar los previos", () => {
    const body = functionBody(readMigration(), "redeem_invitation");
    expect(body).toMatch(
      /UNION ALL SELECT 1 FROM ai_addon_purchases WHERE account_id = v_old_account_id/i,
    );
    expect(body).toMatch(
      /UNION ALL SELECT 1 FROM ai_conversation_usage WHERE account_id = v_old_account_id/i,
    );
    expect(body).toMatch(
      /UNION ALL SELECT 1 FROM conversation_quota_usage WHERE account_id = v_old_account_id/i,
    );
  });

  it("es expand-only: no dropea tablas/columnas ni cambia tipos", () => {
    const sql = norm(stripLineComments(readMigration())).toLowerCase();
    expect(sql).not.toMatch(/drop table/);
    expect(sql).not.toMatch(/drop column/);
    expect(sql).not.toMatch(/alter column/);
  });

  it("verify-schema.sql afirma tablas, RLS, RPCs, grant y guard de 094", () => {
    const verify = readFileSync(
      join(repoRoot(), "supabase", "ci", "verify-schema.sql"),
      "utf8",
    );
    for (const needle of [
      "ai_addon_packs",
      "ai_addon_purchases",
      "ai_conv_10",
      "ai_conversation_usage_source_check",
      "uq_ai_addon_purchases_pending",
      "ai_addon_packs_read_active",
      "ai_addon_purchases_select",
      "grant_ai_addon_purchase(uuid,uuid,text)",
      "LEAST(quantity, remaining + 1)",
      "pack_purchase_id",
    ]) {
      expect(verify).toContain(needle);
    }
  });
});
