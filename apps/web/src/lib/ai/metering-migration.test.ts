import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), 'supabase', 'migrations')
const MIGRATION_NAME = '089_ai_metering.sql'

function readMigration(): string {
  return readFileSync(join(migrationsDir, MIGRATION_NAME), 'utf8')
}

function norm(sql: string): string {
  return sql.replace(/\s+/g, ' ')
}

function stripLineComments(sql: string): string {
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
}

function functionBody(sql: string, name: string): string {
  const header = new RegExp(
    `create\\s+or\\s+replace\\s+function\\s+public\\.${name}\\s*\\(`,
    'i',
  )
  const start = sql.search(header)
  expect(start, `${name} must be defined`).toBeGreaterThanOrEqual(0)
  const bodyStart = sql.indexOf('$$', start)
  const bodyEnd = sql.indexOf('$$', bodyStart + 2)
  return norm(sql.slice(bodyStart + 2, bodyEnd))
}

describe('migración 089 — metering y enforcement de cuota IA', () => {
  it('existe y es la siguiente después de 088', () => {
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith('.sql'))
      .sort()
    expect(names).toContain(MIGRATION_NAME)
    const idx = names.indexOf(MIGRATION_NAME)
    expect(names[idx - 1]).toMatch(/^088_/)
  })

  it('agrega las columnas ai_* a plans y siembra los límites por tier', () => {
    const sql = norm(stripLineComments(readMigration()))
    for (const col of [
      'ai_conversations_mo',
      'ai_messages_mo',
      'ai_max_per_conversation',
    ]) {
      expect(sql).toMatch(
        new RegExp(`ALTER TABLE plans ADD COLUMN IF NOT EXISTS ${col} integer;`, 'i'),
      )
    }
    expect(sql).toMatch(
      /UPDATE plans SET ai_conversations_mo = 5, ai_messages_mo = 500, ai_max_per_conversation = 100 WHERE id = 'starter';/i,
    )
    expect(sql).toMatch(
      /UPDATE plans SET ai_conversations_mo = 20, ai_messages_mo = 2500, ai_max_per_conversation = 150 WHERE id = 'pro';/i,
    )
    expect(sql).toMatch(
      /UPDATE plans SET ai_conversations_mo = NULL, ai_messages_mo = 10000, ai_max_per_conversation = 200 WHERE id = 'business';/i,
    )
  })

  it('crea ai_conversation_usage con PK, cascades, índice y RLS SELECT-only', () => {
    const sql = norm(stripLineComments(readMigration()))
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS ai_conversation_usage \(/i)
    expect(sql).toMatch(
      /account_id uuid NOT NULL REFERENCES accounts\(id\) ON DELETE CASCADE/i,
    )
    expect(sql).toMatch(
      /conversation_id uuid NOT NULL REFERENCES conversations\(id\) ON DELETE CASCADE/i,
    )
    expect(sql).toMatch(/period date NOT NULL/i)
    expect(sql).toMatch(/created_at timestamptz NOT NULL DEFAULT now\(\)/i)
    expect(sql).toMatch(
      /PRIMARY KEY \(account_id, conversation_id, period\)/i,
    )
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_ai_conversation_usage_account_period ON ai_conversation_usage \(account_id, period\);/i,
    )
    expect(sql).toMatch(
      /ALTER TABLE ai_conversation_usage ENABLE ROW LEVEL SECURITY;/i,
    )
    expect(sql).toMatch(
      /CREATE POLICY ai_conversation_usage_select ON ai_conversation_usage FOR SELECT USING \(is_account_member\(account_id\)\);/i,
    )
    expect(sql).not.toMatch(
      /CREATE POLICY [^;]* ON ai_conversation_usage FOR (INSERT|UPDATE|DELETE|ALL)/i,
    )
    expect(sql).toMatch(
      /REVOKE ALL ON TABLE ai_conversation_usage FROM anon, authenticated;/i,
    )
    expect(sql).toMatch(
      /GRANT SELECT ON TABLE ai_conversation_usage TO authenticated;/i,
    )
    expect(sql).toMatch(
      /GRANT ALL ON TABLE ai_conversation_usage TO service_role;/i,
    )
  })

  it('claim_ai_reply_quota es atómico, fail-closed, scoped por cuenta y solo service_role', () => {
    const raw = stripLineComments(readMigration())
    const sql = norm(raw)
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.claim_ai_reply_quota\( p_account_id uuid, p_conversation_id uuid \)/i,
    )
    expect(sql).toMatch(/RETURNS TABLE \( allowed boolean, reason text, period date, messages_used integer, messages_limit integer, conversations_used integer, conversations_limit integer, conversation_replies integer, conversation_limit integer, conversation_counted boolean \)/i)
    const header = raw.slice(
      raw.indexOf('CREATE OR REPLACE FUNCTION public.claim_ai_reply_quota'),
      raw.indexOf('AS $$', raw.indexOf('CREATE OR REPLACE FUNCTION public.claim_ai_reply_quota')),
    )
    expect(norm(header)).toMatch(/SECURITY DEFINER/i)
    expect(norm(header)).toMatch(/SET search_path = public/i)
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.claim_ai_reply_quota\(uuid, uuid\) FROM PUBLIC, anon, authenticated;/i,
    )
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.claim_ai_reply_quota\(uuid, uuid\) TO service_role;/i,
    )
    expect(sql).not.toMatch(
      /GRANT EXECUTE ON FUNCTION public\.claim_ai_reply_quota\(uuid, uuid\) TO (authenticated|anon|PUBLIC)/i,
    )

    const body = functionBody(raw, 'claim_ai_reply_quota')
    // Live plan + crm_ai module, like account_has_module.
    expect(body).toMatch(/FROM subscriptions s JOIN plans p ON p\.id = s\.plan_id/i)
    expect(body).toMatch(/p\.modules @> ARRAY\['crm_ai'\]/i)
    expect(body).toMatch(/s\.status IN \('trialing', 'active'\)/i)
    // Cross-tenant conversation denied by tenancy filter.
    expect(body).toMatch(
      /WHERE c\.id = p_conversation_id AND c\.account_id = p_account_id FOR UPDATE/i,
    )
    // Serializes on usage_counters and enforces both monthly limits.
    expect(body).toMatch(/INSERT INTO usage_counters/i)
    expect(body).toMatch(/FOR UPDATE/i)
    expect(body).toMatch(/v_messages_used >= v_limit_messages/i)
    expect(body).toMatch(/v_conversations_used >= v_limit_conversations/i)
    expect(body).toMatch(/FROM ai_conversation_usage u/i)
    // Per-conversation cap and quota disable reason.
    expect(body).toMatch(/v_replies >= v_limit_conversation/i)
    expect(body).toMatch(/SET ai_autoreply_disabled = true, ai_disable_reason = 'quota'/i)
    // Reserva atómica: +1 ai_messages, +1 ai_reply_count, nueva fila de conversación.
    expect(body).toMatch(/INSERT INTO ai_conversation_usage/i)
    expect(body).toMatch(/SET used = used \+ 1/i)
    expect(body).toMatch(/SET ai_reply_count = ai_reply_count \+ 1/i)
  })

  it('release_ai_reply_quota compensa la reserva y respeta la tenencia', () => {
    const raw = stripLineComments(readMigration())
    const sql = norm(raw)
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.release_ai_reply_quota\( p_account_id uuid, p_conversation_id uuid, p_release_conversation boolean DEFAULT false \)/i,
    )
    expect(sql).toMatch(/RETURNS boolean/i)
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.release_ai_reply_quota\(uuid, uuid, boolean\) FROM PUBLIC, anon, authenticated;/i,
    )
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.release_ai_reply_quota\(uuid, uuid, boolean\) TO service_role;/i,
    )
    const body = functionBody(raw, 'release_ai_reply_quota')
    expect(body).toMatch(
      /WHERE id = p_conversation_id AND account_id = p_account_id AND ai_reply_count > 0/i,
    )
    expect(body).toMatch(/SET used = GREATEST\(used - 1, 0\)/i)
    expect(body).toMatch(/IF p_release_conversation THEN DELETE FROM ai_conversation_usage/i)
  })

  it('extiende notifications.type con ai_quota_exhausted preservando los tipos previos', () => {
    const sql = readMigration()
    expect(sql).toMatch(/DROP CONSTRAINT IF EXISTS notifications_type_check/i)
    expect(sql).toMatch(/ADD CONSTRAINT notifications_type_check\s+CHECK \(type IN \(/i)
    for (const type of [
      'conversation_assigned',
      'billing_trial_ended',
      'billing_payment_failed',
      'billing_renewal_paid',
      'payment_link_paid',
      'billing_trial_reminder',
      'ai_quota_exhausted',
    ]) {
      expect(sql).toContain(`'${type}'`)
    }
  })

  it('redeem_invitation suma ai_conversation_usage al data-guard', () => {
    const body = functionBody(readMigration(), 'redeem_invitation')
    expect(body).toMatch(
      /UNION ALL SELECT 1 FROM ai_conversation_usage WHERE account_id = v_old_account_id/i,
    )
    expect(body).toMatch(
      /UNION ALL SELECT 1 FROM billing_invoices WHERE account_id = v_old_account_id/i,
    )
  })

  it('es expand-only: no dropea tablas/columnas ni cambia tipos', () => {
    const sql = norm(stripLineComments(readMigration())).toLowerCase()
    expect(sql).not.toMatch(/drop table/)
    expect(sql).not.toMatch(/drop column/)
    expect(sql).not.toMatch(/alter column/)
  })
})

const PERIOD_MIGRATION_NAME = '091_ai_quota_monthly_per_conversation.sql'

function readPeriodMigration(): string {
  return readFileSync(join(migrationsDir, PERIOD_MIGRATION_NAME), 'utf8')
}

describe('migración 091 — cupo mensual por conversación y auto-limpieza de pausa por cuota', () => {
  it('existe y es la siguiente después de 090', () => {
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith('.sql'))
      .sort()
    expect(names).toContain(PERIOD_MIGRATION_NAME)
    const idx = names.indexOf(PERIOD_MIGRATION_NAME)
    expect(names[idx - 1]).toMatch(/^090_/)
  })

  it('agrega replies mensual y el período de pausa por cuota', () => {
    const sql = norm(stripLineComments(readPeriodMigration()))
    expect(sql).toMatch(
      /ALTER TABLE ai_conversation_usage ADD COLUMN IF NOT EXISTS replies integer NOT NULL DEFAULT 0;/i,
    )
    expect(sql).toMatch(
      /ADD CONSTRAINT ai_conversation_usage_replies_check CHECK \(replies >= 0\)/i,
    )
    expect(sql).toMatch(
      /ALTER TABLE conversations ADD COLUMN IF NOT EXISTS ai_quota_paused_period date;/i,
    )
  })

  it('claim_ai_reply_quota usa respuestas del período y auto-limpia pausas por cuota de períodos anteriores', () => {
    const raw = stripLineComments(readPeriodMigration())
    const sql = norm(raw)
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.claim_ai_reply_quota\( p_account_id uuid, p_conversation_id uuid \)/i,
    )
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.claim_ai_reply_quota\(uuid, uuid\) FROM PUBLIC, anon, authenticated;/i,
    )
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.claim_ai_reply_quota\(uuid, uuid\) TO service_role;/i,
    )
    const header = raw.slice(
      raw.indexOf('CREATE OR REPLACE FUNCTION public.claim_ai_reply_quota'),
      raw.indexOf('AS $$', raw.indexOf('CREATE OR REPLACE FUNCTION public.claim_ai_reply_quota')),
    )
    expect(norm(header)).toMatch(/SECURITY DEFINER/i)
    expect(norm(header)).toMatch(/SET search_path = public/i)

    const body = functionBody(raw, 'claim_ai_reply_quota')
    // Lee el estado de pausa y su período.
    expect(body).toMatch(
      /SELECT c\.assigned_agent_id, c\.ai_autoreply_disabled, c\.ai_disable_reason, c\.ai_quota_paused_period/i,
    )
    // Auto-clear solo si el motivo es quota y el período es anterior (o sin marca legado).
    expect(body).toMatch(
      /IF v_disabled AND v_disable_reason = 'quota' AND \(v_quota_paused_period IS NULL OR v_quota_paused_period < v_period\) THEN/i,
    )
    expect(body).toMatch(
      /UPDATE conversations SET ai_autoreply_disabled = false, ai_disable_reason = NULL, ai_quota_paused_period = NULL/i,
    )
    // Tope por conversación desde ai_conversation_usage del período actual.
    expect(body).toMatch(
      /SELECT COALESCE\(u\.replies, 0\) INTO v_replies FROM ai_conversation_usage u WHERE u\.account_id = p_account_id AND u\.conversation_id = p_conversation_id AND u\.period = v_period/i,
    )
    expect(body).toMatch(/v_replies >= v_limit_conversation/i)
    expect(body).not.toMatch(/SELECT c\.assigned_agent_id, c\.ai_autoreply_disabled, c\.ai_reply_count/i)
    // Toda denegación por cupo marca período actual.
    expect(body).toMatch(
      /SET ai_autoreply_disabled = true, ai_disable_reason = 'quota', ai_quota_paused_period = v_period/i,
    )
    // Reserva: replies +1 en la fila del período y ai_messages +1.
    expect(body).toMatch(
      /INSERT INTO ai_conversation_usage \(account_id, conversation_id, period, replies\) VALUES \(p_account_id, p_conversation_id, v_period, 1\)/i,
    )
    expect(body).toMatch(/SET replies = replies \+ 1/i)
    expect(body).toMatch(/SET used = used \+ 1/i)
    // ai_reply_count se conserva para legado/analítica.
    expect(body).toMatch(/SET ai_reply_count = ai_reply_count \+ 1/i)
  })

  it('release_ai_reply_quota compensa replies del período y borra la fila solo si vuelve a 0', () => {
    const raw = stripLineComments(readPeriodMigration())
    const sql = norm(raw)
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.release_ai_reply_quota\(uuid, uuid, boolean\) FROM PUBLIC, anon, authenticated;/i,
    )
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.release_ai_reply_quota\(uuid, uuid, boolean\) TO service_role;/i,
    )
    const body = functionBody(raw, 'release_ai_reply_quota')
    expect(body).toMatch(/SET replies = GREATEST\(replies - 1, 0\)/i)
    expect(body).toMatch(/AND period = v_period AND replies > 0/i)
    expect(body).toMatch(/IF p_release_conversation THEN DELETE FROM ai_conversation_usage/i)
    expect(body).toMatch(/AND period = v_period AND replies <= 0/i)
    expect(body).toMatch(/SET used = GREATEST\(used - 1, 0\)/i)
    expect(body).toMatch(/ai_reply_count = GREATEST\(ai_reply_count - 1, 0\)/i)
  })

  it('es expand-only: no dropea tablas/columnas ni cambia tipos', () => {
    const sql = norm(stripLineComments(readPeriodMigration())).toLowerCase()
    expect(sql).not.toMatch(/drop table/)
    expect(sql).not.toMatch(/drop column/)
    expect(sql).not.toMatch(/alter column/)
  })
})

const QUOTA_TIERS_MIGRATION_NAME = '092_ai_quota_tiers.sql'

function readQuotaTiersMigration(): string {
  return readFileSync(join(migrationsDir, QUOTA_TIERS_MIGRATION_NAME), 'utf8')
}

describe('migración 092 — límites IA por tier y override Business por cuenta', () => {
  it('existe y es la siguiente después de 091', () => {
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith('.sql'))
      .sort()
    expect(names).toContain(QUOTA_TIERS_MIGRATION_NAME)
    const idx = names.indexOf(QUOTA_TIERS_MIGRATION_NAME)
    expect(names[idx - 1]).toMatch(/^091_/)
  })

  it('re-siembra los planes con los límites comerciales aprobados', () => {
    const sql = norm(stripLineComments(readQuotaTiersMigration()))
    expect(sql).toMatch(
      /UPDATE plans SET ai_conversations_mo = 30, ai_messages_mo = NULL, ai_max_per_conversation = 10 WHERE id = 'starter';/i,
    )
    expect(sql).toMatch(
      /UPDATE plans SET ai_conversations_mo = 100, ai_messages_mo = NULL, ai_max_per_conversation = 10 WHERE id = 'pro';/i,
    )
    expect(sql).toMatch(
      /UPDATE plans SET ai_conversations_mo = NULL, ai_messages_mo = 10000, ai_max_per_conversation = 10 WHERE id = 'business';/i,
    )
  })

  it('agrega accounts.ai_max_per_conversation_override integer nullable con CHECK 1..50', () => {
    const sql = norm(stripLineComments(readQuotaTiersMigration()))
    expect(sql).toMatch(
      /ALTER TABLE accounts ADD COLUMN IF NOT EXISTS ai_max_per_conversation_override integer;/i,
    )
    expect(sql).toMatch(
      /DROP CONSTRAINT IF EXISTS accounts_ai_max_per_conversation_override_check;/i,
    )
    expect(sql).toMatch(
      /ADD CONSTRAINT accounts_ai_max_per_conversation_override_check CHECK \( ai_max_per_conversation_override IS NULL OR ai_max_per_conversation_override BETWEEN 1 AND 50 \);/i,
    )
  })

  it('claim_ai_reply_quota aplica el override solo a Business y conserva la semántica mensual de 091', () => {
    const raw = stripLineComments(readQuotaTiersMigration())
    const sql = norm(raw)
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.claim_ai_reply_quota\( p_account_id uuid, p_conversation_id uuid \)/i,
    )
    expect(sql).toMatch(
      /RETURNS TABLE \( allowed boolean, reason text, period date, messages_used integer, messages_limit integer, conversations_used integer, conversations_limit integer, conversation_replies integer, conversation_limit integer, conversation_counted boolean \)/i,
    )
    const header = raw.slice(
      raw.indexOf('CREATE OR REPLACE FUNCTION public.claim_ai_reply_quota'),
      raw.indexOf(
        'AS $$',
        raw.indexOf('CREATE OR REPLACE FUNCTION public.claim_ai_reply_quota'),
      ),
    )
    expect(norm(header)).toMatch(/SECURITY DEFINER/i)
    expect(norm(header)).toMatch(/SET search_path = public/i)
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.claim_ai_reply_quota\(uuid, uuid\) FROM PUBLIC, anon, authenticated;/i,
    )
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.claim_ai_reply_quota\(uuid, uuid\) TO service_role;/i,
    )
    expect(sql).not.toMatch(
      /GRANT EXECUTE ON FUNCTION public\.claim_ai_reply_quota\(uuid, uuid\) TO (authenticated|anon|PUBLIC)/i,
    )

    const body = functionBody(raw, 'claim_ai_reply_quota')
    // Resuelve plan vivo + override scoped por cuenta.
    expect(body).toMatch(
      /SELECT a\.ai_max_per_conversation_override FROM accounts a WHERE a\.id = p_account_id/i,
    )
    expect(body).toMatch(/COALESCE\(p\.ai_max_per_conversation, 10\)/i)
    // Override only applies to Business.
    expect(body).toMatch(
      /IF v_plan_id = 'business' AND v_override IS NOT NULL THEN v_limit_conversation := v_override; END IF;/i,
    )
    // Semántica 091 preservada.
    expect(body).toMatch(/v_quota_paused_period IS NULL OR v_quota_paused_period < v_period/i)
    expect(body).toMatch(/SELECT COALESCE\(u\.replies, 0\) INTO v_replies FROM ai_conversation_usage u/i)
    expect(body).toMatch(/v_limit_messages IS NOT NULL AND v_messages_used >= v_limit_messages/i)
    expect(body).toMatch(/v_replies >= v_limit_conversation/i)
    expect(body).toMatch(
      /SET ai_autoreply_disabled = true, ai_disable_reason = 'quota', ai_quota_paused_period = v_period/i,
    )
    expect(body).toMatch(/SET replies = replies \+ 1/i)
    expect(body).toMatch(/SET used = used \+ 1/i)
    // Tenencia: conversación de otra cuenta denegada.
    expect(body).toMatch(
      /WHERE c\.id = p_conversation_id AND c\.account_id = p_account_id FOR UPDATE/i,
    )
  })

  it('es expand-only: no dropea tablas/columnas ni cambia tipos', () => {
    const sql = norm(stripLineComments(readQuotaTiersMigration())).toLowerCase()
    expect(sql).not.toMatch(/drop table/)
    expect(sql).not.toMatch(/drop column/)
    expect(sql).not.toMatch(/alter column/)
  })
})
