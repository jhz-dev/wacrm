-- ============================================================
-- 102_dian_core.sql — DIAN electronic invoicing module core (M2 / D1)
--
-- Expand-only / idempotent. Adds:
--   1. dian_configs, dian_contact_profiles, dian_invoices,
--      dian_invoice_items, dian_events, dian_outbox
--      (account-scoped, RLS member SELECT only, writes service_role).
--   2. Same-account triggers + updated_at triggers + accepted-invoice
--      metering trigger (invoices_dian, invoices only).
--   3. Private storage bucket `dian-documents` (no client policies).
--   4. Queue/confirm RPCs (service_role only):
--      dian_claim_outbox_job, dian_reap_expired_outbox,
--      dian_confirm_invoice.
--   5. redeem_invitation redeclared from 101 adding the 6 dian tables
--      to the data-guard.
--
-- Monetary columns are integer cents (bigint); rates are basis points.
-- ============================================================

-- ============================================================
-- 1. Per-account DIAN configuration (secrets encrypted at rest)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.dian_configs (
  id                             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id                     uuid NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
  provider                       text NOT NULL DEFAULT 'matias'
                                 CHECK (provider IN ('matias', 'gravamenex', 'alanube')),
  environment                    text NOT NULL DEFAULT 'test'
                                 CHECK (environment IN ('test', 'prod')),
  status                         text NOT NULL DEFAULT 'draft'
                                 CHECK (status IN ('draft', 'validated', 'ready', 'suspended')),

  -- Issuer fiscal data
  legal_name                     text CHECK (legal_name IS NULL OR char_length(legal_name) <= 300),
  trade_name                     text CHECK (trade_name IS NULL OR char_length(trade_name) <= 300),
  organization_type              text CHECK (organization_type IS NULL OR char_length(organization_type) <= 20),
  document_type_issuer           text NOT NULL DEFAULT '31'
                                 CHECK (document_type_issuer IN ('13', '22', '31', '41', '42', '47', '48', '50', '91')),
  nit                            text CHECK (nit IS NULL OR nit ~ '^[0-9]{5,15}$'),
  dv                             text CHECK (dv IS NULL OR dv ~ '^[0-9]$'),
  tax_level_code                 text CHECK (tax_level_code IS NULL OR char_length(tax_level_code) <= 10),
  tax_responsibilities           text[] NOT NULL DEFAULT '{}'::text[]
                                 CHECK (cardinality(tax_responsibilities) <= 10),
  municipality_code              text CHECK (municipality_code IS NULL OR municipality_code ~ '^[0-9]{5}$'),
  municipality_name              text CHECK (municipality_name IS NULL OR char_length(municipality_name) <= 120),
  department_name                text CHECK (department_name IS NULL OR char_length(department_name) <= 120),
  address                        text CHECK (address IS NULL OR char_length(address) <= 300),
  email                          text CHECK (email IS NULL OR char_length(email) <= 254),
  phone                          text CHECK (phone IS NULL OR char_length(phone) <= 40),

  -- Numbering (provider assigns consecutive numbers; local range is
  -- the DIAN-authorized resolution range, not a local sequence).
  prefix                         text CHECK (prefix IS NULL OR prefix ~ '^[A-Za-z0-9]{1,10}$'),
  range_from                     bigint CHECK (range_from IS NULL OR range_from > 0),
  range_to                       bigint CHECK (range_to IS NULL OR range_to > 0),
  resolution_number              text CHECK (resolution_number IS NULL OR char_length(resolution_number) <= 80),
  resolution_date                date,
  CONSTRAINT dian_configs_range_check
    CHECK (range_from IS NULL OR range_to IS NULL OR range_to >= range_from),

  -- Provider / software-own configuration
  provider_account_ref           text CHECK (provider_account_ref IS NULL OR char_length(provider_account_ref) <= 120),
  software_id                    text CHECK (software_id IS NULL OR char_length(software_id) <= 80),

  -- Encrypted secrets (AES-256-GCM app-level, iv:ct:tag)
  provider_token_enc             text,
  provider_webhook_secret_enc    text,
  software_pin_enc               text,
  certificate_enc                text,
  certificate_password_enc       text,
  certificate_subject            text CHECK (certificate_subject IS NULL OR char_length(certificate_subject) <= 300),
  certificate_expires_at         date,

  -- Validation / lifecycle state
  validated_at                   timestamptz,
  provider_verified_at           timestamptz,
  test_set_completed_at          timestamptz,
  ready_at                       timestamptz,
  suspended_at                   timestamptz,
  suspended_reason               text CHECK (suspended_reason IS NULL OR char_length(suspended_reason) <= 300),
  last_error_code                text CHECK (last_error_code IS NULL OR char_length(last_error_code) <= 80),
  last_error_at                  timestamptz,

  created_by                     uuid REFERENCES profiles(user_id) ON DELETE SET NULL,
  created_at                     timestamptz NOT NULL DEFAULT now(),
  updated_at                     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_dian_configs_provider_ref
  ON public.dian_configs (provider, provider_account_ref)
  WHERE provider_account_ref IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_dian_configs_provider_ref
  ON public.dian_configs (provider, environment, provider_account_ref)
  WHERE provider_account_ref IS NOT NULL;

DROP TRIGGER IF EXISTS set_updated_at ON public.dian_configs;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.dian_configs
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- 2. Contact fiscal profiles (one per contact)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.dian_contact_profiles (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id               uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id               uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  doc_type                 text NOT NULL DEFAULT '31'
                           CHECK (doc_type IN ('13', '22', '31', '41', '42', '47', '48', '50', '91')),
  doc_number               text NOT NULL CHECK (doc_number ~ '^[0-9A-Za-z]{3,20}$'),
  dv                       text CHECK (dv IS NULL OR dv ~ '^[0-9]$'),
  organization_type        text CHECK (organization_type IS NULL OR char_length(organization_type) <= 20),
  tax_level_code           text CHECK (tax_level_code IS NULL OR char_length(tax_level_code) <= 10),
  tax_responsibilities     text[] NOT NULL DEFAULT '{}'::text[]
                           CHECK (cardinality(tax_responsibilities) <= 10),
  municipality_code        text CHECK (municipality_code IS NULL OR municipality_code ~ '^[0-9]{5}$'),
  municipality_name        text CHECK (municipality_name IS NULL OR char_length(municipality_name) <= 120),
  department_name          text CHECK (department_name IS NULL OR char_length(department_name) <= 120),
  address                  text CHECK (address IS NULL OR char_length(address) <= 300),
  email                    text CHECK (email IS NULL OR char_length(email) <= 254),
  phone                    text CHECK (phone IS NULL OR char_length(phone) <= 40),
  country_code             text NOT NULL DEFAULT 'CO' CHECK (country_code ~ '^[A-Z]{2}$'),
  created_by               uuid REFERENCES profiles(user_id) ON DELETE SET NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT dian_contact_profiles_contact_key UNIQUE (contact_id),
  CONSTRAINT dian_contact_profiles_account_contact_key UNIQUE (account_id, contact_id)
);

CREATE INDEX IF NOT EXISTS idx_dian_contact_profiles_account
  ON public.dian_contact_profiles (account_id);

DROP TRIGGER IF EXISTS set_updated_at ON public.dian_contact_profiles;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.dian_contact_profiles
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE FUNCTION public.dian_contact_profiles_same_account()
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
    RAISE EXCEPTION 'dian_contact_profiles.contact_id must belong to the same account'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS dian_contact_profiles_same_account ON public.dian_contact_profiles;
CREATE TRIGGER dian_contact_profiles_same_account
  BEFORE INSERT OR UPDATE OF account_id, contact_id ON public.dian_contact_profiles
  FOR EACH ROW EXECUTE FUNCTION public.dian_contact_profiles_same_account();

-- ============================================================
-- 3. Invoices and credit notes
-- ============================================================
CREATE TABLE IF NOT EXISTS public.dian_invoices (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id                 uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  document_type              text NOT NULL DEFAULT 'invoice'
                             CHECK (document_type IN ('invoice', 'credit_note')),
  status                     text NOT NULL DEFAULT 'draft'
                             CHECK (status IN ('draft', 'queued', 'submitted', 'accepted', 'rejected', 'cancelled', 'failed')),
  contact_id                 uuid REFERENCES contacts(id) ON DELETE SET NULL,
  deal_id                    uuid REFERENCES deals(id) ON DELETE SET NULL,
  conversation_id            uuid REFERENCES conversations(id) ON DELETE SET NULL,
  payment_link_id            uuid REFERENCES payment_links(id) ON DELETE SET NULL,
  referred_invoice_id        uuid REFERENCES dian_invoices(id) ON DELETE RESTRICT,
  referred_cufe              text CHECK (referred_cufe IS NULL OR referred_cufe ~ '^[0-9a-f]{96}$'),
  credit_note_reason         text CHECK (credit_note_reason IS NULL OR char_length(credit_note_reason) <= 500),
  prefix                     text CHECK (prefix IS NULL OR prefix ~ '^[A-Za-z0-9]{1,10}$'),
  number                     bigint CHECK (number IS NULL OR number > 0),
  issue_date                 date NOT NULL DEFAULT (now() AT TIME ZONE 'America/Bogota')::date,
  currency                   text NOT NULL DEFAULT 'COP' CHECK (currency = 'COP'),

  -- Integer cents (COP)
  subtotal_cents             bigint NOT NULL DEFAULT 0 CHECK (subtotal_cents >= 0),
  discounts_cents            bigint NOT NULL DEFAULT 0 CHECK (discounts_cents >= 0),
  iva_cents                  bigint NOT NULL DEFAULT 0 CHECK (iva_cents >= 0),
  inc_cents                  bigint NOT NULL DEFAULT 0 CHECK (inc_cents >= 0),
  ica_cents                  bigint NOT NULL DEFAULT 0 CHECK (ica_cents >= 0),
  tax_total_cents            bigint NOT NULL DEFAULT 0 CHECK (tax_total_cents >= 0),
  withholding_income_cents   bigint NOT NULL DEFAULT 0 CHECK (withholding_income_cents >= 0),
  withholding_iva_cents      bigint NOT NULL DEFAULT 0 CHECK (withholding_iva_cents >= 0),
  withholding_ica_cents      bigint NOT NULL DEFAULT 0 CHECK (withholding_ica_cents >= 0),
  withholding_total_cents    bigint NOT NULL DEFAULT 0 CHECK (withholding_total_cents >= 0),
  total_cents                bigint NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  withholding_rates          jsonb NOT NULL DEFAULT '{}'::jsonb,

  notes                      text CHECK (notes IS NULL OR char_length(notes) <= 1000),
  source                     text NOT NULL DEFAULT 'manual'
                             CHECK (source IN ('manual', 'deal', 'contact', 'ai_draft', 'api')),
  idempotency_key            text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 120),

  created_by                 uuid REFERENCES profiles(user_id) ON DELETE SET NULL,
  confirmed_by               uuid REFERENCES profiles(user_id) ON DELETE SET NULL,
  confirmed_at               timestamptz,

  provider                   text CHECK (provider IS NULL OR provider IN ('matias', 'gravamenex', 'alanube')),
  provider_environment       text CHECK (provider_environment IS NULL OR provider_environment IN ('test', 'prod')),
  provider_document_id       text CHECK (provider_document_id IS NULL OR char_length(provider_document_id) <= 120),
  cufe                       text CHECK (cufe IS NULL OR cufe ~ '^[0-9a-f]{96}$'),
  qr_url                     text CHECK (qr_url IS NULL OR char_length(qr_url) <= 2000),
  provider_response          jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_code                 text CHECK (error_code IS NULL OR char_length(error_code) <= 80),
  error_message              text CHECK (error_message IS NULL OR char_length(error_message) <= 500),
  attempts                   integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),

  submitted_at               timestamptz,
  accepted_at                timestamptz,
  rejected_at                timestamptz,
  cancelled_at               timestamptz,
  next_attempt_at            timestamptz,

  xml_path                   text CHECK (xml_path IS NULL OR char_length(xml_path) <= 500),
  pdf_path                   text CHECK (pdf_path IS NULL OR char_length(pdf_path) <= 500),
  xml_sha256                 text CHECK (xml_sha256 IS NULL OR xml_sha256 ~ '^[0-9a-f]{64}$'),
  pdf_sha256                 text CHECK (pdf_sha256 IS NULL OR pdf_sha256 ~ '^[0-9a-f]{64}$'),
  documents_stored_at        timestamptz,

  retention_until            timestamptz NOT NULL DEFAULT (now() + interval '5 years'),
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT dian_invoices_credit_note_reference_check
    CHECK (document_type <> 'credit_note' OR (referred_invoice_id IS NOT NULL AND referred_cufe IS NOT NULL)),
  CONSTRAINT dian_invoices_not_self_referred_check
    CHECK (referred_invoice_id IS NULL OR referred_invoice_id <> id),
  CONSTRAINT dian_invoices_tax_total_check
    CHECK (tax_total_cents = iva_cents + inc_cents + ica_cents),
  CONSTRAINT dian_invoices_withholding_total_check
    CHECK (withholding_total_cents = withholding_income_cents + withholding_iva_cents + withholding_ica_cents),
  CONSTRAINT dian_invoices_total_check
    CHECK (total_cents = subtotal_cents + tax_total_cents - withholding_total_cents),
  CONSTRAINT dian_invoices_accepted_cufe_check
    CHECK (status <> 'accepted' OR cufe IS NOT NULL),
  CONSTRAINT dian_invoices_accepted_at_check
    CHECK (status <> 'accepted' OR accepted_at IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_dian_invoices_account_idempotency
  ON public.dian_invoices (account_id, idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS uq_dian_invoices_account_number
  ON public.dian_invoices (account_id, document_type, prefix, number)
  WHERE number IS NOT NULL AND prefix IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_dian_invoices_provider_doc
  ON public.dian_invoices (provider, provider_document_id)
  WHERE provider_document_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_dian_invoices_account_created
  ON public.dian_invoices (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dian_invoices_account_status
  ON public.dian_invoices (account_id, status);
CREATE INDEX IF NOT EXISTS idx_dian_invoices_account_contact
  ON public.dian_invoices (account_id, contact_id);
CREATE INDEX IF NOT EXISTS idx_dian_invoices_referred
  ON public.dian_invoices (referred_invoice_id)
  WHERE referred_invoice_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_dian_invoices_pending
  ON public.dian_invoices (status, updated_at)
  WHERE status IN ('queued', 'submitted');

DROP TRIGGER IF EXISTS set_updated_at ON public.dian_invoices;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.dian_invoices
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- 4. Invoice items
-- ============================================================
CREATE TABLE IF NOT EXISTS public.dian_invoice_items (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  invoice_id         uuid NOT NULL REFERENCES dian_invoices(id) ON DELETE CASCADE,
  line_number        integer NOT NULL CHECK (line_number BETWEEN 1 AND 500),
  description        text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 1000),
  item_code          text CHECK (item_code IS NULL OR char_length(item_code) <= 100),
  unit_code          text NOT NULL DEFAULT '94' CHECK (char_length(unit_code) <= 20),
  quantity_micros    bigint NOT NULL CHECK (quantity_micros > 0),
  unit_price_cents   bigint NOT NULL CHECK (unit_price_cents >= 0),
  gross_cents        bigint NOT NULL CHECK (gross_cents >= 0),
  discount_cents     bigint NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  tax_base_cents     bigint NOT NULL CHECK (tax_base_cents >= 0),
  tax_type           text NOT NULL DEFAULT 'iva'
                     CHECK (tax_type IN ('iva', 'inc', 'ica', 'exempt', 'excluded')),
  tax_rate_bp        integer NOT NULL DEFAULT 1900 CHECK (tax_rate_bp BETWEEN 0 AND 10000),
  tax_cents          bigint NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
  line_total_cents   bigint NOT NULL CHECK (line_total_cents >= 0),
  CONSTRAINT dian_invoice_items_discount_check
    CHECK (discount_cents <= gross_cents),
  CONSTRAINT dian_invoice_items_tax_base_check
    CHECK (tax_base_cents = gross_cents - discount_cents),
  CONSTRAINT dian_invoice_items_line_total_check
    CHECK (line_total_cents = tax_base_cents + tax_cents),
  CONSTRAINT dian_invoice_items_exempt_rate_check
    CHECK (tax_type NOT IN ('exempt', 'excluded') OR (tax_rate_bp = 0 AND tax_cents = 0)),
  CONSTRAINT dian_invoice_items_invoice_line_key UNIQUE (invoice_id, line_number)
);

CREATE INDEX IF NOT EXISTS idx_dian_invoice_items_account_invoice
  ON public.dian_invoice_items (account_id, invoice_id, line_number);

CREATE OR REPLACE FUNCTION public.dian_invoice_items_same_account()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM dian_invoices i
    WHERE i.id = NEW.invoice_id
      AND i.account_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'dian_invoice_items.invoice_id must belong to the same account'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS dian_invoice_items_same_account ON public.dian_invoice_items;
CREATE TRIGGER dian_invoice_items_same_account
  BEFORE INSERT OR UPDATE OF account_id, invoice_id ON public.dian_invoice_items
  FOR EACH ROW EXECUTE FUNCTION public.dian_invoice_items_same_account();

-- ============================================================
-- 5. Audit / provider event inbox
-- ============================================================
CREATE TABLE IF NOT EXISTS public.dian_events (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  invoice_id          uuid REFERENCES dian_invoices(id) ON DELETE SET NULL,
  event_type          text NOT NULL CHECK (char_length(event_type) BETWEEN 1 AND 80),
  provider_event_id   text CHECK (provider_event_id IS NULL OR char_length(provider_event_id) BETWEEN 1 AND 160),
  payload             jsonb NOT NULL DEFAULT '{}'::jsonb,
  signature_verified  boolean NOT NULL DEFAULT false,
  processed_at        timestamptz,
  processing_error    text CHECK (processing_error IS NULL OR char_length(processing_error) <= 300),
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_dian_events_provider_event
  ON public.dian_events (account_id, provider_event_id)
  WHERE provider_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_dian_events_invoice
  ON public.dian_events (account_id, invoice_id, created_at);
CREATE INDEX IF NOT EXISTS idx_dian_events_unprocessed
  ON public.dian_events (created_at)
  WHERE processed_at IS NULL AND provider_event_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.dian_events_same_account()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.invoice_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM dian_invoices i
    WHERE i.id = NEW.invoice_id
      AND i.account_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'dian_events.invoice_id must belong to the same account'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS dian_events_same_account ON public.dian_events;
CREATE TRIGGER dian_events_same_account
  BEFORE INSERT OR UPDATE OF account_id, invoice_id ON public.dian_events
  FOR EACH ROW EXECUTE FUNCTION public.dian_events_same_account();

-- ============================================================
-- 6. Outbox (internal; no authenticated access)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.dian_outbox (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id           uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  invoice_id           uuid REFERENCES dian_invoices(id) ON DELETE CASCADE,
  job_type             text NOT NULL
                       CHECK (job_type IN (
                         'issue_invoice', 'issue_credit_note', 'fetch_documents',
                         'refresh_status', 'reconcile_uncertain', 'send_whatsapp', 'send_email'
                       )),
  dedupe_key           text CHECK (dedupe_key IS NULL OR char_length(dedupe_key) BETWEEN 1 AND 160),
  payload              jsonb NOT NULL DEFAULT '{}'::jsonb,
  status               text NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'processing', 'done', 'failed', 'cancelled')),
  attempts             integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts         integer NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  next_attempt_at      timestamptz NOT NULL DEFAULT now(),
  locked_at            timestamptz,
  locked_by            text CHECK (locked_by IS NULL OR char_length(locked_by) <= 100),
  lease_until          timestamptz,
  last_error_code      text CHECK (last_error_code IS NULL OR char_length(last_error_code) <= 80),
  last_error_message   text CHECK (last_error_message IS NULL OR char_length(last_error_message) <= 500),
  completed_at         timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_dian_outbox_dedupe
  ON public.dian_outbox (account_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_dian_outbox_queue
  ON public.dian_outbox (next_attempt_at, created_at)
  WHERE status IN ('pending', 'processing');
CREATE INDEX IF NOT EXISTS idx_dian_outbox_account_invoice_status
  ON public.dian_outbox (account_id, invoice_id, status);

DROP TRIGGER IF EXISTS set_updated_at ON public.dian_outbox;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.dian_outbox
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE FUNCTION public.dian_outbox_same_account()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.invoice_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM dian_invoices i
    WHERE i.id = NEW.invoice_id
      AND i.account_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'dian_outbox.invoice_id must belong to the same account'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS dian_outbox_same_account ON public.dian_outbox;
CREATE TRIGGER dian_outbox_same_account
  BEFORE INSERT OR UPDATE OF account_id, invoice_id ON public.dian_outbox
  FOR EACH ROW EXECUTE FUNCTION public.dian_outbox_same_account();

-- ============================================================
-- 7. RLS, policies, grants (member read; writes service_role only)
-- ============================================================
ALTER TABLE public.dian_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dian_contact_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dian_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dian_invoice_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dian_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dian_outbox ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS dian_configs_select ON public.dian_configs;
CREATE POLICY dian_configs_select ON public.dian_configs
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS dian_contact_profiles_select ON public.dian_contact_profiles;
CREATE POLICY dian_contact_profiles_select ON public.dian_contact_profiles
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS dian_invoices_select ON public.dian_invoices;
CREATE POLICY dian_invoices_select ON public.dian_invoices
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS dian_invoice_items_select ON public.dian_invoice_items;
CREATE POLICY dian_invoice_items_select ON public.dian_invoice_items
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS dian_events_select ON public.dian_events;
CREATE POLICY dian_events_select ON public.dian_events
  FOR SELECT USING (is_account_member(account_id));

-- dian_configs: column-level SELECT excluding every secret ciphertext.
REVOKE ALL ON TABLE public.dian_configs FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id, account_id, provider, environment, status,
  legal_name, trade_name, organization_type, document_type_issuer,
  nit, dv, tax_level_code, tax_responsibilities,
  municipality_code, municipality_name, department_name,
  address, email, phone,
  prefix, range_from, range_to, resolution_number, resolution_date,
  provider_account_ref, software_id,
  certificate_subject, certificate_expires_at,
  validated_at, provider_verified_at, test_set_completed_at,
  ready_at, suspended_at, suspended_reason,
  last_error_code, last_error_at,
  created_by, created_at, updated_at
) ON TABLE public.dian_configs TO authenticated;
GRANT ALL ON TABLE public.dian_configs TO service_role;

REVOKE ALL ON TABLE public.dian_contact_profiles FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.dian_contact_profiles TO authenticated;
GRANT ALL ON TABLE public.dian_contact_profiles TO service_role;

REVOKE ALL ON TABLE public.dian_invoices FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.dian_invoices TO authenticated;
GRANT ALL ON TABLE public.dian_invoices TO service_role;

REVOKE ALL ON TABLE public.dian_invoice_items FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.dian_invoice_items TO authenticated;
GRANT ALL ON TABLE public.dian_invoice_items TO service_role;

REVOKE ALL ON TABLE public.dian_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.dian_events TO authenticated;
GRANT ALL ON TABLE public.dian_events TO service_role;

-- Internal outbox: service_role only, no authenticated/anon grants or policy.
REVOKE ALL ON TABLE public.dian_outbox FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.dian_outbox TO service_role;

-- ============================================================
-- 8. Private storage bucket (no storage.objects policies)
-- ============================================================
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'dian-documents',
  'dian-documents',
  FALSE,
  10485760,
  ARRAY['application/xml', 'text/xml', 'application/pdf']
)
ON CONFLICT (id) DO UPDATE SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- ============================================================
-- 9. Queue / confirm RPCs — service_role only
-- ============================================================
CREATE OR REPLACE FUNCTION public.dian_claim_outbox_job(
  p_worker text,
  p_lease_seconds integer DEFAULT 120
) RETURNS SETOF public.dian_outbox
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
  UPDATE public.dian_outbox o
  SET status = 'processing',
      locked_at = v_now,
      locked_by = btrim(p_worker),
      lease_until = v_now + make_interval(secs => p_lease_seconds),
      attempts = o.attempts + 1,
      updated_at = v_now
  WHERE o.id = (
    SELECT p.id
    FROM public.dian_outbox p
    WHERE (p.status = 'pending' AND p.next_attempt_at <= v_now)
       OR (
         p.status = 'processing'
         AND p.lease_until IS NOT NULL
         AND p.lease_until < v_now
         AND p.attempts < p.max_attempts
       )
    ORDER BY p.next_attempt_at NULLS FIRST, p.created_at
    FOR UPDATE SKIP LOCKED
    LIMIT 1
  )
  RETURNING o.*;
END;
$$;

CREATE OR REPLACE FUNCTION public.dian_reap_expired_outbox(
  p_max_attempts integer DEFAULT 5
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

  UPDATE public.dian_outbox
  SET status = 'failed',
      last_error_code = 'lease_expired',
      last_error_message = 'processing lease expired',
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

CREATE OR REPLACE FUNCTION public.dian_confirm_invoice(
  p_account_id uuid,
  p_invoice_id uuid,
  p_actor_id uuid,
  p_idempotency_key text,
  p_job_type text
) RETURNS TABLE(ok boolean, error_code text, status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_invoice public.dian_invoices%ROWTYPE;
  v_expected_job text;
BEGIN
  IF p_account_id IS NULL OR p_invoice_id IS NULL THEN
    RETURN QUERY SELECT false, 'not_found'::text, NULL::text;
    RETURN;
  END IF;

  IF p_idempotency_key IS NULL OR char_length(btrim(p_idempotency_key)) NOT BETWEEN 1 AND 120 THEN
    RETURN QUERY SELECT false, 'invalid_request'::text, NULL::text;
    RETURN;
  END IF;

  IF p_job_type IS NULL OR p_job_type NOT IN ('issue_invoice', 'issue_credit_note') THEN
    RETURN QUERY SELECT false, 'invalid_job_type'::text, NULL::text;
    RETURN;
  END IF;

  SELECT * INTO v_invoice
  FROM public.dian_invoices i
  WHERE i.id = p_invoice_id
    AND i.account_id = p_account_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'not_found'::text, NULL::text;
    RETURN;
  END IF;

  v_expected_job := CASE WHEN v_invoice.document_type = 'credit_note'
    THEN 'issue_credit_note' ELSE 'issue_invoice' END;

  IF p_job_type <> v_expected_job THEN
    RETURN QUERY SELECT false, 'invalid_job_type'::text, v_invoice.status;
    RETURN;
  END IF;

  IF v_invoice.status IN ('queued', 'submitted', 'accepted') THEN
    RETURN QUERY SELECT true, NULL::text, v_invoice.status;
    RETURN;
  END IF;

  IF v_invoice.status <> 'draft' THEN
    RETURN QUERY SELECT false, 'invalid_status'::text, v_invoice.status;
    RETURN;
  END IF;

  UPDATE public.dian_invoices i
  SET status = 'queued',
      confirmed_by = p_actor_id,
      confirmed_at = now(),
      attempts = 0,
      error_code = NULL,
      error_message = NULL,
      next_attempt_at = NULL,
      updated_at = now()
  WHERE i.id = p_invoice_id
    AND i.account_id = p_account_id;

  INSERT INTO public.dian_outbox (
    account_id, invoice_id, job_type, dedupe_key, status, next_attempt_at
  )
  VALUES (
    p_account_id, p_invoice_id, p_job_type,
    'issue:' || p_invoice_id::text, 'pending', now()
  )
  ON CONFLICT (account_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING;

  RETURN QUERY SELECT true, NULL::text, 'queued'::text;
END;
$$;

REVOKE ALL ON FUNCTION public.dian_claim_outbox_job(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dian_claim_outbox_job(text, integer) TO service_role;
REVOKE ALL ON FUNCTION public.dian_reap_expired_outbox(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dian_reap_expired_outbox(integer) TO service_role;
REVOKE ALL ON FUNCTION public.dian_confirm_invoice(uuid, uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dian_confirm_invoice(uuid, uuid, uuid, text, text) TO service_role;

-- ============================================================
-- 10. Metering: accepted invoices only (never credit notes), once
-- ============================================================
CREATE OR REPLACE FUNCTION public.dian_meter_accepted_invoice()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.document_type = 'invoice'
     AND NEW.status = 'accepted'
     AND OLD.status IS DISTINCT FROM 'accepted' THEN
    BEGIN
      PERFORM public.increment_usage(NEW.account_id, 'invoices_dian'::public.billing_metric, 1);
    EXCEPTION WHEN OTHERS THEN
      -- Best-effort metering: never block the fiscal acceptance transition.
      NULL;
    END;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS dian_invoices_meter_accepted ON public.dian_invoices;
CREATE TRIGGER dian_invoices_meter_accepted
  AFTER UPDATE OF status ON public.dian_invoices
  FOR EACH ROW
  WHEN (NEW.status = 'accepted' AND OLD.status IS DISTINCT FROM 'accepted' AND NEW.document_type = 'invoice')
  EXECUTE FUNCTION public.dian_meter_accepted_invoice();

-- ============================================================
-- 11. redeem_invitation — data-guard includes the 6 dian tables
-- (redeclared verbatim from 101, adding the dian tables).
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
