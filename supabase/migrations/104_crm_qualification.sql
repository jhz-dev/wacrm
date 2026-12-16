-- ============================================================
-- 104_crm_qualification.sql — structured lead qualification upgrades
--
-- Expand-only / idempotent. Adds:
--   1. deals.lead_score / lead_temperature / ai_qualified_at with
--      CHECK constraints (0-100, temperature enum) + lookup index.
--   2. lead_qualifications history table (account-scoped, RLS member
--      SELECT only, writes service_role only), same-account trigger,
--      indexes and explicit grants.
--   3. seed_key columns + partial unique indexes on pipelines and
--      pipeline_stages so the server-side default pipeline/stage seed
--      is race-safe without constraining user-created rows.
--   4. redeem_invitation redeclared from 102 adding lead_qualifications
--      to the data-guard.
--
-- Test estático: src/lib/ai/crm-qualification-migration.test.ts
-- ============================================================

-- ============================================================
-- 1. Structured qualification fields on deals
-- ============================================================
ALTER TABLE public.deals
  ADD COLUMN IF NOT EXISTS lead_score integer,
  ADD COLUMN IF NOT EXISTS lead_temperature text,
  ADD COLUMN IF NOT EXISTS ai_qualified_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'deals_lead_score_range_check'
      AND conrelid = 'public.deals'::regclass
  ) THEN
    ALTER TABLE public.deals
      ADD CONSTRAINT deals_lead_score_range_check
      CHECK (lead_score IS NULL OR (lead_score >= 0 AND lead_score <= 100));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'deals_lead_temperature_check'
      AND conrelid = 'public.deals'::regclass
  ) THEN
    ALTER TABLE public.deals
      ADD CONSTRAINT deals_lead_temperature_check
      CHECK (
        lead_temperature IS NULL
        OR lead_temperature IN ('lead_caliente', 'lead_tibio', 'lead_frio')
      );
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_deals_account_lead_temperature
  ON public.deals (account_id, lead_temperature)
  WHERE lead_temperature IS NOT NULL;

-- ============================================================
-- 2. Qualification history
-- ============================================================
CREATE TABLE IF NOT EXISTS public.lead_qualifications (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id      uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  deal_id         uuid REFERENCES deals(id) ON DELETE SET NULL,
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  score           integer NOT NULL CHECK (score >= 0 AND score <= 100),
  temperature     text NOT NULL
                  CHECK (temperature IN ('lead_caliente', 'lead_tibio', 'lead_frio')),
  reasons         jsonb NOT NULL DEFAULT '[]'::jsonb
                  CHECK (jsonb_typeof(reasons) = 'array'),
  suggestion      text NOT NULL
                  CHECK (suggestion IN ('crear_deal', 'actualizar_deal', 'tag')),
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_lead_qualifications_account_contact_created
  ON public.lead_qualifications (account_id, contact_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_lead_qualifications_account_created
  ON public.lead_qualifications (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_lead_qualifications_deal
  ON public.lead_qualifications (deal_id)
  WHERE deal_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.lead_qualifications_enforce_same_account()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM contacts c
    WHERE c.id = NEW.contact_id
      AND c.account_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'lead_qualifications.contact_id must belong to the same account'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.deal_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM deals d
    WHERE d.id = NEW.deal_id
      AND d.account_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'lead_qualifications.deal_id must belong to the same account'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.conversation_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM conversations cv
    WHERE cv.id = NEW.conversation_id
      AND cv.account_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'lead_qualifications.conversation_id must belong to the same account'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.lead_qualifications_enforce_same_account() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.lead_qualifications_enforce_same_account() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS lead_qualifications_same_account ON public.lead_qualifications;
CREATE TRIGGER lead_qualifications_same_account
  BEFORE INSERT OR UPDATE OF account_id, contact_id, deal_id, conversation_id
  ON public.lead_qualifications
  FOR EACH ROW EXECUTE FUNCTION public.lead_qualifications_enforce_same_account();

ALTER TABLE public.lead_qualifications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS lead_qualifications_select ON public.lead_qualifications;
CREATE POLICY lead_qualifications_select ON public.lead_qualifications
  FOR SELECT USING (is_account_member(account_id));

REVOKE ALL ON TABLE public.lead_qualifications FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.lead_qualifications TO authenticated;
GRANT ALL ON TABLE public.lead_qualifications TO service_role;

-- ============================================================
-- 3. Race-safe server seed markers for default pipeline/stages
-- ============================================================
ALTER TABLE public.pipelines
  ADD COLUMN IF NOT EXISTS seed_key text;
ALTER TABLE public.pipeline_stages
  ADD COLUMN IF NOT EXISTS seed_key text;

CREATE UNIQUE INDEX IF NOT EXISTS uq_pipelines_account_seed_key
  ON public.pipelines (account_id, seed_key)
  WHERE seed_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_pipeline_stages_seed_key
  ON public.pipeline_stages (pipeline_id, seed_key)
  WHERE seed_key IS NOT NULL;

-- ============================================================
-- 4. redeem_invitation — data-guard includes lead_qualifications
-- (redeclared verbatim from 102, adding the new table).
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
    UNION ALL SELECT 1 FROM wompi_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM payment_links WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_conversation_usage WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversation_quota_usage WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_addon_purchases WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_settings WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_services WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_staff WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_service_staff WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_availability_rules WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_time_off WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM appointments WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM appointment_events WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM appointment_reminders WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM calendar_integrations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM calendar_busy_blocks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM parser_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM parser_document_lines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM parser_exports WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM dian_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM dian_contact_profiles WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM dian_invoices WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM dian_invoice_items WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM dian_events WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM dian_outbox WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM lead_qualifications WHERE account_id = v_old_account_id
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
