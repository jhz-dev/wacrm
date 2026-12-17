-- ============================================================
-- 113_manual_payments.sql — manual bank transfer / Bre-B payments
-- (manual-payments Slice 1: schemas + core requests; receipt pipeline
-- lands in Slice 2 intact on top of these tables/columns).
--
-- Expand-only / idempotent. Adds:
--   1. account_bank_accounts — per-account bank accounts for transfer
--      instructions (members read, service_role writes).
--   2. manual_payment_requests — auditable payment instructions with
--      bank snapshot, idempotent by (account_id, request_id) and
--      lifecycle pending|confirmed|rejected|expired|cancelled.
--   3. manual_payment_receipts — receipt rows linked to requests and
--      parser documents (receipt ingestion/review is Slice 2).
--   4. parser_documents.purpose ('parser' | 'payment_receipt') and
--      payment_request_id FK, leaving existing rows as 'parser'.
--   5. feature_flags seed: payments_bank_transfer_enabled and
--      payments_receipt_review_enabled, both default false (fail-safe).
--   6. redeem_invitation redeclared from 112 keeping all prior guards
--      and seats, adding the three new account-scoped tables.
-- ============================================================

-- ============================================================
-- 1. Bank accounts
-- ============================================================
CREATE TABLE IF NOT EXISTS public.account_bank_accounts (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  label              text NOT NULL
                     CHECK (char_length(btrim(label)) BETWEEN 1 AND 100),
  bank_name          text NOT NULL
                     CHECK (char_length(btrim(bank_name)) BETWEEN 1 AND 100),
  account_type       text NOT NULL
                     CHECK (account_type IN ('savings', 'checking')),
  account_number     text NOT NULL
                     CHECK (account_number ~ '^[0-9]{4,40}$'),
  id_type            text NOT NULL
                     CHECK (id_type IN ('cc', 'nit')),
  id_number          text NOT NULL
                     CHECK (id_number ~ '^[0-9]{5,20}$'),
  holder_name        text NOT NULL
                     CHECK (char_length(btrim(holder_name)) BETWEEN 2 AND 150),
  bre_b_key          text
                     CHECK (
                       bre_b_key IS NULL
                       OR char_length(btrim(bre_b_key)) BETWEEN 3 AND 100
                     ),
  is_default         boolean NOT NULL DEFAULT false,
  created_by_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- At most one default account per account.
CREATE UNIQUE INDEX IF NOT EXISTS uq_account_bank_accounts_default
  ON public.account_bank_accounts (account_id)
  WHERE is_default;
CREATE INDEX IF NOT EXISTS idx_account_bank_accounts_account
  ON public.account_bank_accounts (account_id);

DROP TRIGGER IF EXISTS set_updated_at ON public.account_bank_accounts;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.account_bank_accounts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- 2. Manual payment requests
-- ============================================================
CREATE TABLE IF NOT EXISTS public.manual_payment_requests (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id           uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id           uuid REFERENCES public.contacts(id) ON DELETE SET NULL,
  conversation_id      uuid REFERENCES public.conversations(id) ON DELETE SET NULL,
  deal_id              uuid REFERENCES public.deals(id) ON DELETE SET NULL,
  bank_account_id      uuid REFERENCES public.account_bank_accounts(id) ON DELETE SET NULL,
  bank_account_snapshot jsonb NOT NULL
                       CHECK (jsonb_typeof(bank_account_snapshot) = 'object'),
  amount_cents         integer NOT NULL CHECK (amount_cents > 0),
  currency             text NOT NULL DEFAULT 'COP' CHECK (currency = 'COP'),
  concept              text NOT NULL
                       CHECK (char_length(btrim(concept)) BETWEEN 1 AND 100),
  status               text NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'confirmed', 'rejected', 'expired', 'cancelled')),
  request_id           uuid,
  created_by_user_id   uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  sent_at              timestamptz,
  expires_at           timestamptz NOT NULL DEFAULT (now() + interval '30 days'),
  confirmed_at         timestamptz,
  confirmed_by_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  rejected_at          timestamptz,
  rejection_reason     text
                       CHECK (rejection_reason IS NULL OR char_length(rejection_reason) <= 500),
  cancelled_at         timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_manual_payment_requests_account_request
  ON public.manual_payment_requests (account_id, request_id)
  WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_manual_payment_requests_account_status
  ON public.manual_payment_requests (account_id, status);
CREATE INDEX IF NOT EXISTS idx_manual_payment_requests_contact
  ON public.manual_payment_requests (account_id, contact_id);
CREATE INDEX IF NOT EXISTS idx_manual_payment_requests_conversation
  ON public.manual_payment_requests (account_id, conversation_id);
CREATE INDEX IF NOT EXISTS idx_manual_payment_requests_expires
  ON public.manual_payment_requests (account_id, status, expires_at);

DROP TRIGGER IF EXISTS set_updated_at ON public.manual_payment_requests;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.manual_payment_requests
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- 3. parser_documents: purpose + request linkage
-- ============================================================
ALTER TABLE public.parser_documents
  ADD COLUMN IF NOT EXISTS purpose text NOT NULL DEFAULT 'parser';
ALTER TABLE public.parser_documents
  ADD COLUMN IF NOT EXISTS payment_request_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'parser_documents_purpose_check'
      AND conrelid = 'public.parser_documents'::regclass
  ) THEN
    ALTER TABLE public.parser_documents
      ADD CONSTRAINT parser_documents_purpose_check
      CHECK (purpose IN ('parser', 'payment_receipt'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'parser_documents_payment_request_id_fkey'
      AND conrelid = 'public.parser_documents'::regclass
  ) THEN
    ALTER TABLE public.parser_documents
      ADD CONSTRAINT parser_documents_payment_request_id_fkey
      FOREIGN KEY (payment_request_id)
      REFERENCES public.manual_payment_requests(id)
      ON DELETE SET NULL;
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_parser_documents_account_purpose_status
  ON public.parser_documents (account_id, purpose, status);

-- ============================================================
-- 4. Manual payment receipts (schema only in Slice 1)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.manual_payment_receipts (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  payment_request_id uuid NOT NULL REFERENCES public.manual_payment_requests(id) ON DELETE CASCADE,
  parser_document_id uuid REFERENCES public.parser_documents(id) ON DELETE SET NULL,
  contact_id         uuid REFERENCES public.contacts(id) ON DELETE SET NULL,
  conversation_id    uuid REFERENCES public.conversations(id) ON DELETE SET NULL,
  message_id         uuid REFERENCES public.messages(id) ON DELETE SET NULL,
  status             text NOT NULL DEFAULT 'processing'
                     CHECK (status IN ('processing', 'needs_review', 'failed', 'confirmed', 'rejected')),
  extracted          jsonb,
  match              jsonb,
  reviewed_by_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  reviewed_at        timestamptz,
  review_note        text
                     CHECK (review_note IS NULL OR char_length(review_note) <= 1000),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_manual_payment_receipts_parser_document
  ON public.manual_payment_receipts (parser_document_id)
  WHERE parser_document_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_manual_payment_receipts_account_status
  ON public.manual_payment_receipts (account_id, status);
CREATE INDEX IF NOT EXISTS idx_manual_payment_receipts_request
  ON public.manual_payment_receipts (payment_request_id);

DROP TRIGGER IF EXISTS set_updated_at ON public.manual_payment_receipts;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.manual_payment_receipts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- 5. RLS, policies, grants (members read; writes service_role only)
-- ============================================================
ALTER TABLE public.account_bank_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.manual_payment_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.manual_payment_receipts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS account_bank_accounts_select ON public.account_bank_accounts;
CREATE POLICY account_bank_accounts_select ON public.account_bank_accounts
  FOR SELECT TO authenticated
  USING (is_account_member(account_id));

DROP POLICY IF EXISTS manual_payment_requests_select ON public.manual_payment_requests;
CREATE POLICY manual_payment_requests_select ON public.manual_payment_requests
  FOR SELECT TO authenticated
  USING (is_account_member(account_id));

DROP POLICY IF EXISTS manual_payment_receipts_select ON public.manual_payment_receipts;
CREATE POLICY manual_payment_receipts_select ON public.manual_payment_receipts
  FOR SELECT TO authenticated
  USING (is_account_member(account_id));

REVOKE ALL ON TABLE public.account_bank_accounts FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.manual_payment_requests FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.manual_payment_receipts FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE public.account_bank_accounts TO authenticated;
GRANT SELECT ON TABLE public.manual_payment_requests TO authenticated;
GRANT SELECT ON TABLE public.manual_payment_receipts TO authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.account_bank_accounts TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.manual_payment_requests TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.manual_payment_receipts TO service_role;

-- ============================================================
-- 6. Feature flag seeds (default OFF; fail-safe until explicit rollout)
-- ============================================================
INSERT INTO public.feature_flags (key, name, description, default_enabled) VALUES
  ('payments_bank_transfer_enabled', 'Bank transfer payments enabled',
   'Enables manual bank transfer / Bre-B payment instructions and requests.',
   false),
  ('payments_receipt_review_enabled', 'Payment receipt review enabled',
   'Enables payment receipt capture and human review for manual transfers.',
   false)
ON CONFLICT (key) DO NOTHING;

-- ============================================================
-- 7. redeem_invitation — base 112 (full data-guard + seats +
--    account_feature_overrides) + manual payments tables.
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
  v_seat_limit INTEGER;
  v_seat_used INTEGER;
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
    UNION ALL SELECT 1 FROM account_feature_overrides WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM account_bank_accounts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM manual_payment_requests WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM manual_payment_receipts WHERE account_id = v_old_account_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  PERFORM 1 FROM public.accounts a WHERE a.id = v_inv.account_id FOR UPDATE;

  v_seat_limit := public.account_seat_limit(v_inv.account_id);
  IF v_seat_limit IS NOT NULL THEN
    SELECT (
      (SELECT COUNT(*)::integer FROM public.profiles pr WHERE pr.account_id = v_inv.account_id)
      + (SELECT COUNT(*)::integer FROM public.account_invitations ai
          WHERE ai.account_id = v_inv.account_id
            AND ai.accepted_at IS NULL
            AND ai.expires_at > now()
            AND ai.id <> v_inv.id)
    ) INTO v_seat_used;

    IF v_seat_used >= v_seat_limit THEN
      RAISE EXCEPTION 'seat_limit_reached'
        USING ERRCODE = 'P0001',
              DETAIL = json_build_object(
                'limit', v_seat_limit,
                'used', v_seat_used,
                'required', v_seat_used + 1
              )::text;
    END IF;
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
