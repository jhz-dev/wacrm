-- ============================================================
-- 061_billing_saas
--
-- partrio Fase 1: the commercial layer wacrm never had. Until now
-- every account got everything for free — there were no plans, no
-- subscriptions, no usage quotas and no invoices. This migration
-- adds the four tables the SaaS runs on, plus the webhook
-- idempotency ledger for the payment gateway, and the SQL helpers
-- the application gates on.
--
-- Design (vault: "Schema - Billing SaaS" + "Plan - Build Fase 1",
-- Etapa 0 decisions confirmed by Jonathan 2026-12-10):
--
--  - D1: the plan seed follows the APPROVED tier structure
--    (2026-12-09), not the older schema draft: Starter already
--    bundles the "money loop" (crm_ai + collections); Pro adds
--    scheduling (M5, Fase 2 — the module id ships now so the array
--    never needs a rewrite); Business adds dian + parser.
--  - D2: yearly prices are ~10x monthly (900k / 1.5M / 2M COP),
--    held until Jonathan validates willingness-to-pay.
--  - D3: trial is per tier — 15 days Starter, 20 days Pro/Business,
--    each trialing its own module set. `start_trial()` is called
--    from signup with the chosen plan; a plain trigger on accounts
--    cannot know the tier, so the RPC lives here and the call in
--    the signup flow (Etapa 2).
--  - Multi-gateway from day one (payment-gateway decision doc,
--    architecture condition #1): `subscriptions.payment_provider`
--    defaults to 'wompi' but nothing else assumes it — D4 (which
--    gateway goes to production) is still under research.
--  - R4: `billing_metric` already carries 'appointments' so Fase 2
--    (M5) never needs an ALTER TYPE on a populated enum.
--
-- Write model: clients NEVER write these tables. All mutations
-- (webhook activations, the renewal cron, manual support fixes per
-- the runbook) run through the service role, which bypasses RLS.
-- Client policies are therefore SELECT-only. `wompi_events` has no
-- policy at all — RLS enabled with zero policies denies every
-- non-service-role access, which is exactly what an audit ledger
-- wants.
--
-- Currency note: new accounts default to COP (column exists since
-- 021 with DEFAULT 'USD'); existing accounts keep whatever they
-- already chose.
--
-- Idempotent — safe to re-run. Types are guarded via pg_type,
-- tables use IF NOT EXISTS, policies are dropped before recreate,
-- the seed uses ON CONFLICT DO NOTHING.
-- ============================================================

-- ============================================================
-- TYPES
-- ============================================================
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'subscription_status') THEN
    CREATE TYPE subscription_status AS ENUM ('trialing','active','past_due','canceled');
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'billing_metric') THEN
    CREATE TYPE billing_metric AS ENUM ('conversations','ai_messages','payment_links','invoices_dian','appointments');
  END IF;
END $$;

-- ============================================================
-- PLANS (catalog)
-- ============================================================
CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,                          -- starter | pro | business
  name TEXT NOT NULL,
  price_cop_monthly INTEGER NOT NULL,           -- pesos; Wompi amount_in_cents = price * 100
  price_cop_yearly INTEGER,
  modules TEXT[] NOT NULL,                      -- crm_ai | collections | scheduling | dian | parser
  max_agents INTEGER,                           -- NULL = unlimited
  max_conversations_mo INTEGER,                 -- NULL = unlimited
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO plans (id, name, price_cop_monthly, price_cop_yearly, modules, max_agents, max_conversations_mo, sort_order) VALUES
  ('starter', 'Starter', 90000, 900000, '{crm_ai,collections}', 2, 1000, 1),
  ('pro', 'Pro', 150000, 1500000, '{crm_ai,collections,scheduling}', NULL, NULL, 2),
  ('business', 'Business', 200000, 2000000, '{crm_ai,collections,scheduling,dian,parser}', NULL, NULL, 3)
ON CONFLICT (id) DO NOTHING;

-- ============================================================
-- SUBSCRIPTIONS
-- ============================================================
CREATE TABLE IF NOT EXISTS subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES plans(id),
  status subscription_status NOT NULL DEFAULT 'trialing',
  trial_ends_at TIMESTAMPTZ,
  current_period_start TIMESTAMPTZ NOT NULL DEFAULT now(),
  current_period_end TIMESTAMPTZ NOT NULL,
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
  payment_provider TEXT NOT NULL DEFAULT 'wompi',
  gateway_customer_id TEXT,                     -- e.g. Wompi customer_email used for payment_sources
  gateway_source_token TEXT,                    -- tokenized card / wallet source, server-side only
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One live subscription per account. 'canceled' rows stay for history,
-- so the uniqueness is partial.
CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_one_active_per_account
  ON subscriptions (account_id) WHERE status IN ('trialing','active','past_due');

DROP TRIGGER IF EXISTS set_updated_at ON subscriptions;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON subscriptions
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- USAGE COUNTERS (monthly quotas)
-- ============================================================
CREATE TABLE IF NOT EXISTS usage_counters (
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  period DATE NOT NULL,                         -- date_trunc('month', now())
  metric billing_metric NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, period, metric)
);

-- ============================================================
-- BILLING INVOICES (our SaaS invoices to the subscriber)
--
-- NOT the customer's DIAN e-invoice (module M2, Fase 2).
-- ============================================================
CREATE TABLE IF NOT EXISTS billing_invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  subscription_id UUID REFERENCES subscriptions(id),
  number TEXT UNIQUE,                           -- SUB-2026-000123
  amount_cop INTEGER NOT NULL,                  -- pesos
  status TEXT NOT NULL DEFAULT 'open',          -- open | paid | void | failed
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  due_date DATE NOT NULL,
  gateway_payment_link_id TEXT,                 -- reconcile via webhook
  gateway_transaction_id TEXT,                  -- last charge attempt
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_billing_invoices_account ON billing_invoices(account_id, status);
CREATE INDEX IF NOT EXISTS idx_usage_counters_account ON usage_counters(account_id, period);

-- ============================================================
-- GATEWAY EVENT LEDGER (webhook idempotency + support audit)
-- ============================================================
CREATE TABLE IF NOT EXISTS wompi_events (
  event_id TEXT PRIMARY KEY,                    -- gateway transaction/event id
  event TEXT NOT NULL,                          -- e.g. transaction.updated
  environment TEXT,                             -- test | prod
  payload JSONB,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ
);

-- ============================================================
-- ROW LEVEL SECURITY — SELECT-only for clients
-- ============================================================
ALTER TABLE plans ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS plans_read_active ON plans;
CREATE POLICY plans_read_active ON plans FOR SELECT USING (is_active);

ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS subscriptions_member_read ON subscriptions;
CREATE POLICY subscriptions_member_read ON subscriptions FOR SELECT
  USING (is_account_member(account_id, 'viewer'));

ALTER TABLE usage_counters ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS usage_member_read ON usage_counters;
CREATE POLICY usage_member_read ON usage_counters FOR SELECT
  USING (is_account_member(account_id, 'viewer'));

ALTER TABLE billing_invoices ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS invoices_member_read ON billing_invoices;
CREATE POLICY invoices_member_read ON billing_invoices FOR SELECT
  USING (is_account_member(account_id, 'viewer'));

-- Service-only ledger: RLS on, zero policies => denied to every client.
ALTER TABLE wompi_events ENABLE ROW LEVEL SECURITY;

-- ============================================================
-- HELPERS
-- ============================================================

-- Does this account currently have the given module contracted?
-- A trial only counts while it has not expired. Called from the
-- require-module gate (server) and available to RLS later if needed.
CREATE OR REPLACE FUNCTION account_has_module(target_account_id UUID, target_module TEXT)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM subscriptions s JOIN plans p ON p.id = s.plan_id
    WHERE s.account_id = target_account_id
      AND s.status IN ('trialing','active')
      AND (s.status <> 'trialing' OR s.trial_ends_at > now())
      AND p.modules @> ARRAY[target_module]
  );
$$;

-- Atomic monthly counter bump; the server calls it after each
-- billable event (AI reply, conversation, payment link, ...).
CREATE OR REPLACE FUNCTION increment_usage(target_account_id UUID, target_metric billing_metric, amount INTEGER DEFAULT 1)
RETURNS VOID LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO usage_counters (account_id, period, metric, used)
  VALUES (target_account_id, date_trunc('month', now())::date, target_metric, amount)
  ON CONFLICT (account_id, period, metric)
  DO UPDATE SET used = usage_counters.used + excluded.used;
$$;

-- Open the per-tier trial (D3: 15 days Starter, 20 days the rest).
-- Signup calls this RPC once the account exists and the tier is
-- known; the partial unique index rejects double trials.
CREATE OR REPLACE FUNCTION start_trial(target_account_id UUID, target_plan TEXT DEFAULT 'starter')
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  trial_days INTEGER;
  sub_id UUID;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM plans WHERE id = target_plan AND is_active) THEN
    RAISE EXCEPTION 'plan desconocido: %', target_plan;
  END IF;

  trial_days := CASE WHEN target_plan = 'starter' THEN 15 ELSE 20 END;

  INSERT INTO subscriptions
    (account_id, plan_id, status, trial_ends_at, current_period_start, current_period_end)
  VALUES
    (target_account_id, target_plan, 'trialing',
     now() + make_interval(days => trial_days),
     now(),
     now() + make_interval(days => trial_days))
  RETURNING id INTO sub_id;

  RETURN sub_id;
END
$$;

-- ============================================================
-- COP DEFAULT (021 created the column with DEFAULT 'USD')
-- ============================================================
ALTER TABLE accounts ALTER COLUMN default_currency SET DEFAULT 'COP';

-- ============================================================
-- REDEEM_INVITATION — extend the data guard (047)
--
-- redeem_invitation refuses to delete the caller's old account
-- when it holds domain data. Billing rows ARE domain data (a
-- subscription or an invoice is commercial history), so the three
-- new account-scoped tables join the guard. Redeclared verbatim
-- from 047 with the three added UNION ALL checks; the static test
-- redeem-invitation-migration.test.ts enforces this invariant for
-- every account-scoped table in the schema.
-- ============================================================
CREATE OR REPLACE FUNCTION public.redeem_invitation(
  p_token_hash TEXT
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_inv account_invitations%ROWTYPE;
  v_old_account_id UUID;
  v_old_account_owner UUID;
  v_has_other_members BOOLEAN;
  v_has_data BOOLEAN;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv
  FROM account_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = '22023';
  END IF;
  IF v_inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invitation has already been redeemed'
      USING ERRCODE = '22023';
  END IF;
  IF v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = '22023';
  END IF;

  SELECT p.account_id, a.owner_user_id
  INTO v_old_account_id, v_old_account_owner
  FROM profiles p
  JOIN accounts a ON a.id = p.account_id
  WHERE p.user_id = v_caller_id
  FOR UPDATE OF p, a;

  IF v_old_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no profile' USING ERRCODE = '42501';
  END IF;

  IF v_old_account_id = v_inv.account_id THEN
    RAISE EXCEPTION 'You are already a member of this account'
      USING ERRCODE = '23505';
  END IF;

  IF v_old_account_owner <> v_caller_id THEN
    RAISE EXCEPTION 'You are already in a shared account; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE account_id = v_old_account_id
      AND user_id <> v_caller_id
  ) INTO v_has_other_members;

  IF v_has_other_members THEN
    RAISE EXCEPTION 'Your account has other members; remove them or transfer ownership before joining another account'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM contacts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM broadcasts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_logs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_pending_executions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flows WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flow_runs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM pipelines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM deals WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM message_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM tags WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM custom_fields WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_notes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM api_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM webhook_endpoints WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quick_replies WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM notifications WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_chunks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_usage_log WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM subscriptions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM usage_counters WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM billing_invoices WHERE account_id = v_old_account_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  UPDATE profiles
  SET account_id = v_inv.account_id,
      account_role = v_inv.role
  WHERE user_id = v_caller_id;

  UPDATE account_invitations
  SET accepted_at = NOW(),
      accepted_by_user_id = v_caller_id
  WHERE id = v_inv.id;

  DELETE FROM accounts WHERE id = v_old_account_id;

  RETURN v_inv.account_id;
END;
$$;

ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_invitation(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT) TO authenticated;
