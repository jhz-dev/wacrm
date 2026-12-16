-- ============================================================
-- 101_parser_core.sql — document parser module core (M3 / S1)
--
-- Expand-only / idempotent. Adds:
--   1. parser_documents, parser_document_lines, parser_exports
--      (account-scoped, RLS member SELECT only, writes service_role).
--   2. Same-account trigger for document lines and updated_at trigger.
--   3. Private storage bucket `parser-documents` (no client policies).
--   4. Queue RPCs parser_claim_document (FOR UPDATE SKIP LOCKED + lease)
--      and parser_reap_expired_leases (service_role only).
--   5. redeem_invitation redeclared from 099 adding the 3 parser tables
--      to the data-guard.
-- ============================================================

-- ============================================================
-- 1. Documents (one row = one document + one implicit queue job)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.parser_documents (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  source_channel     text NOT NULL
                     CHECK (source_channel IN ('web_upload', 'whatsapp_media')),
  input_kind         text NOT NULL
                     CHECK (input_kind IN ('xml', 'zip', 'pdf', 'image')),
  doc_type           text
                     CHECK (doc_type IS NULL OR doc_type IN ('invoice', 'credit_note', 'debit_note', 'attached_document', 'other')),
  status             text NOT NULL DEFAULT 'queued'
                     CHECK (status IN ('queued', 'processing', 'parsed', 'needs_review', 'approved', 'exported', 'failed')),
  contact_id         uuid REFERENCES contacts(id) ON DELETE SET NULL,
  conversation_id    uuid REFERENCES conversations(id) ON DELETE SET NULL,
  message_id         uuid REFERENCES messages(id) ON DELETE SET NULL,
  uploaded_by        uuid REFERENCES profiles(user_id) ON DELETE SET NULL,
  storage_bucket     text NOT NULL DEFAULT 'parser-documents'
                     CHECK (storage_bucket IN ('parser-documents', 'chat-media')),
  storage_path       text NOT NULL
                     CHECK (char_length(storage_path) BETWEEN 1 AND 500),
  original_filename  text
                     CHECK (original_filename IS NULL OR char_length(original_filename) <= 255),
  declared_mime      text
                     CHECK (declared_mime IS NULL OR char_length(declared_mime) <= 120),
  detected_mime      text
                     CHECK (detected_mime IS NULL OR char_length(detected_mime) <= 120),
  size_bytes         bigint NOT NULL DEFAULT 0
                     CHECK (size_bytes >= 0 AND size_bytes <= 20971520),
  sha256             text
                     CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
  extraction_method  text
                     CHECK (extraction_method IS NULL OR extraction_method IN ('xml', 'llm_text', 'llm_vision')),
  provider           text
                     CHECK (provider IS NULL OR char_length(provider) <= 64),
  model              text
                     CHECK (model IS NULL OR char_length(model) <= 160),
  prompt_tokens      integer
                     CHECK (prompt_tokens IS NULL OR prompt_tokens >= 0),
  completion_tokens  integer
                     CHECK (completion_tokens IS NULL OR completion_tokens >= 0),
  cost_usd           numeric(14,8)
                     CHECK (cost_usd IS NULL OR cost_usd >= 0),
  cost_cop           numeric(14,2)
                     CHECK (cost_cop IS NULL OR cost_cop >= 0),
  usd_cop_rate       numeric(12,4)
                     CHECK (usd_cop_rate IS NULL OR usd_cop_rate > 0),
  cufe               text
                     CHECK (cufe IS NULL OR (char_length(cufe) BETWEEN 1 AND 128 AND cufe ~ '^[0-9a-f]+$')),
  extracted          jsonb,
  validation         jsonb,
  review_note        text
                     CHECK (review_note IS NULL OR char_length(review_note) <= 1000),
  reviewed_by        uuid REFERENCES profiles(user_id) ON DELETE SET NULL,
  reviewed_at        timestamptz,
  attempts           integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  error_code         text
                     CHECK (error_code IS NULL OR char_length(error_code) <= 80),
  error_message      text
                     CHECK (error_message IS NULL OR char_length(error_message) <= 500),
  next_attempt_at    timestamptz NOT NULL DEFAULT now(),
  locked_at          timestamptz,
  locked_by          text
                     CHECK (locked_by IS NULL OR char_length(locked_by) <= 100),
  lease_until        timestamptz,
  retention_until    timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_parser_documents_account_created
  ON public.parser_documents (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_parser_documents_account_status
  ON public.parser_documents (account_id, status);
CREATE INDEX IF NOT EXISTS idx_parser_documents_queue
  ON public.parser_documents (next_attempt_at, created_at)
  WHERE status IN ('queued', 'processing');
CREATE UNIQUE INDEX IF NOT EXISTS uq_parser_documents_account_cufe
  ON public.parser_documents (account_id, cufe)
  WHERE cufe IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_parser_documents_account_message
  ON public.parser_documents (account_id, message_id)
  WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_parser_documents_account_sha256
  ON public.parser_documents (account_id, sha256)
  WHERE sha256 IS NOT NULL;

DROP TRIGGER IF EXISTS set_updated_at ON public.parser_documents;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.parser_documents
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- 2. Document lines
-- ============================================================
CREATE TABLE IF NOT EXISTS public.parser_document_lines (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  document_id        uuid NOT NULL REFERENCES parser_documents(id) ON DELETE CASCADE,
  line_number        integer NOT NULL CHECK (line_number BETWEEN 1 AND 5000),
  description        text NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000),
  item_code          text CHECK (item_code IS NULL OR char_length(item_code) <= 100),
  unit_code          text CHECK (unit_code IS NULL OR char_length(unit_code) <= 20),
  quantity           numeric(18,6) NOT NULL DEFAULT 1,
  unit_price         numeric(18,6) NOT NULL DEFAULT 0,
  discount_amount    numeric(18,2) NOT NULL DEFAULT 0,
  charge_amount      numeric(18,2) NOT NULL DEFAULT 0,
  tax_base           numeric(18,2) NOT NULL DEFAULT 0,
  tax_rate           numeric(7,4) NOT NULL DEFAULT 0,
  tax_amount         numeric(18,2) NOT NULL DEFAULT 0,
  withholding_amount numeric(18,2) NOT NULL DEFAULT 0,
  line_total         numeric(18,2) NOT NULL DEFAULT 0,
  tax_code           text CHECK (tax_code IS NULL OR char_length(tax_code) <= 10),
  taxes              jsonb,
  UNIQUE (document_id, line_number)
);

CREATE INDEX IF NOT EXISTS idx_parser_document_lines_account_doc
  ON public.parser_document_lines (account_id, document_id, line_number);

CREATE OR REPLACE FUNCTION public.parser_document_lines_same_account()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM parser_documents d
    WHERE d.id = NEW.document_id
      AND d.account_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'parser_document_lines.document_id must belong to the same account'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS parser_document_lines_same_account ON public.parser_document_lines;
CREATE TRIGGER parser_document_lines_same_account
  BEFORE INSERT OR UPDATE OF account_id, document_id ON public.parser_document_lines
  FOR EACH ROW EXECUTE FUNCTION public.parser_document_lines_same_account();

-- ============================================================
-- 3. Exports
-- ============================================================
CREATE TABLE IF NOT EXISTS public.parser_exports (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_by      uuid REFERENCES profiles(user_id) ON DELETE SET NULL,
  format          text NOT NULL CHECK (format IN ('csv', 'xlsx')),
  filters         jsonb NOT NULL DEFAULT '{}'::jsonb,
  status          text NOT NULL DEFAULT 'completed'
                  CHECK (status IN ('completed', 'failed')),
  file_name       text NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 255),
  storage_path    text NOT NULL CHECK (char_length(storage_path) BETWEEN 1 AND 500),
  size_bytes      bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  row_count       integer NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  document_count  integer NOT NULL DEFAULT 0 CHECK (document_count >= 0),
  expires_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_parser_exports_account_created
  ON public.parser_exports (account_id, created_at DESC);

-- ============================================================
-- 4. RLS, policies, grants (members read; writes service_role only)
-- ============================================================
ALTER TABLE public.parser_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.parser_document_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.parser_exports ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS parser_documents_select ON public.parser_documents;
CREATE POLICY parser_documents_select ON public.parser_documents
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS parser_document_lines_select ON public.parser_document_lines;
CREATE POLICY parser_document_lines_select ON public.parser_document_lines
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS parser_exports_select ON public.parser_exports;
CREATE POLICY parser_exports_select ON public.parser_exports
  FOR SELECT USING (is_account_member(account_id));

REVOKE ALL ON TABLE public.parser_documents FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.parser_documents TO authenticated;
GRANT ALL ON TABLE public.parser_documents TO service_role;

REVOKE ALL ON TABLE public.parser_document_lines FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.parser_document_lines TO authenticated;
GRANT ALL ON TABLE public.parser_document_lines TO service_role;

REVOKE ALL ON TABLE public.parser_exports FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.parser_exports TO authenticated;
GRANT ALL ON TABLE public.parser_exports TO service_role;

-- ============================================================
-- 5. Private storage bucket (no storage.objects policies)
-- ============================================================
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'parser-documents',
  'parser-documents',
  FALSE,
  20971520,
  ARRAY[
    'application/xml',
    'text/xml',
    'application/zip',
    'application/x-zip-compressed',
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/webp',
    'text/csv',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ]
)
ON CONFLICT (id) DO UPDATE SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- ============================================================
-- 6. Queue RPCs — service_role only
-- ============================================================
CREATE OR REPLACE FUNCTION public.parser_claim_document(
  p_worker text,
  p_lease_seconds integer DEFAULT 180
) RETURNS SETOF public.parser_documents
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := now();
BEGIN
  IF p_worker IS NULL OR char_length(btrim(p_worker)) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'p_worker must be between 1 and 100 characters'
      USING ERRCODE = '22023';
  END IF;
  IF p_lease_seconds IS NULL OR p_lease_seconds < 30 OR p_lease_seconds > 600 THEN
    RAISE EXCEPTION 'p_lease_seconds must be between 30 and 600'
      USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  UPDATE public.parser_documents d
  SET status = 'processing',
      locked_at = v_now,
      locked_by = btrim(p_worker),
      lease_until = v_now + make_interval(secs => p_lease_seconds),
      attempts = d.attempts + 1,
      updated_at = v_now
  WHERE d.id = (
    SELECT p.id
    FROM public.parser_documents p
    WHERE (p.status = 'queued' AND p.next_attempt_at <= v_now)
       OR (
         p.status = 'processing'
         AND p.lease_until IS NOT NULL
         AND p.lease_until < v_now
         AND p.attempts < 3
       )
    ORDER BY p.next_attempt_at NULLS FIRST, p.created_at
    FOR UPDATE SKIP LOCKED
    LIMIT 1
  )
  RETURNING d.*;
END;
$$;

CREATE OR REPLACE FUNCTION public.parser_reap_expired_leases(
  p_max_attempts integer DEFAULT 3
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer := 0;
BEGIN
  IF p_max_attempts IS NULL OR p_max_attempts < 1 OR p_max_attempts > 10 THEN
    RAISE EXCEPTION 'p_max_attempts must be between 1 and 10'
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.parser_documents
  SET status = 'failed',
      error_code = 'lease_expired',
      error_message = 'processing lease expired',
      locked_at = NULL,
      locked_by = NULL,
      lease_until = NULL,
      updated_at = now()
  WHERE status = 'processing'
    AND lease_until IS NOT NULL
    AND lease_until < now()
    AND attempts >= p_max_attempts;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.parser_claim_document(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.parser_claim_document(text, integer) TO service_role;
REVOKE ALL ON FUNCTION public.parser_reap_expired_leases(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.parser_reap_expired_leases(integer) TO service_role;

-- ============================================================
-- 7. redeem_invitation — data-guard includes the 3 parser tables
-- (redeclared verbatim from 099, adding parser_documents,
-- parser_document_lines and parser_exports).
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
