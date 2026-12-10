-- ============================================================
-- 065_wompi_byoa
--
-- partrio Fase 1, Etapa 3B (M4 cobranza): BYOA — Bring Your Own
-- Account. The CLIENT connects their OWN Wompi merchant; partrio
-- orchestrates the cobro (payment links, webhook reconciliation)
-- and NEVER holds funds. Two tables:
--
--  1) `wompi_configs` — the account's gateway credentials. One row
--     per account (UNIQUE(account_id)), settings-class mirroring
--     `ai_configs` (029): BYO key material used server-side on
--     every Wompi call.
--
--     - `private_key_enc` (prv_test_/prv_prod_) and
--       `webhook_secret_enc` (…_events_…) are SECRETS: stored
--       AES-256-GCM-encrypted at rest with the same
--       encrypt()/decrypt() pair (src/lib/whatsapp/encryption.ts,
--       ENCRYPTION_KEY) as ai_configs.api_key and
--       whatsapp_config.access_token, and never returned to the
--       client after save.
--     - `public_key` (pub_test_/pub_prod_) is not a gateway secret
--       — the payer's browser carries it to tokenize — but it is
--       still masked in every settings view.
--     - `status` is app-managed ('disconnected' until credentials
--       are saved, 'connected' after) with no CHECK, mirroring
--       billing_invoices.status (061): the state machine lives in
--       the lib layer, not in the schema.
--
--     ⚠ RLS operates on rows, not columns: no policy can hide
--     `private_key_enc` from a member allowed to SELECT the row.
--     The "keys never come back" invariant is therefore enforced
--     by the API layer — getWompiConfig() in
--     src/lib/wompi/byoa-config.ts selects the *_enc columns only
--     to derive presence booleans and strips them before any
--     response (the pattern of src/app/api/ai/config/route.ts);
--     plaintext secrets exist exclusively inside
--     getWompiSecrets(), server-side only, under the service role.
--
--  2) `payment_links` — local ledger of the payment links created
--     on the client's Wompi merchant. `gateway_link_id` is Wompi's
--     link id and the webhook reconciliation key (indexed).
--     contact_id / deal_id optionally anchor the link to CRM
--     records with ON DELETE SET NULL — the lesson of 004: a bare
--     FK blocks contact deletion, and payment history must outlive
--     the contact. `amount_cents` is a positive integer (the
--     classic Wompi 422 is a malformed amount_in_cents);
--     `currency` defaults to COP, the only currency Wompi supports
--     in Colombia.
--
-- RLS (both tables): settings-class mirroring ai_configs — SELECT
--   for any member (viewer+), INSERT / UPDATE / DELETE for admin+.
--   Engine paths (webhook reconciliation, link creation) run under
--   the service-role client and bypass RLS, exactly like the
--   auto-reply bot (029).
--
-- redeem_invitation: both tables are account-scoped domain data,
-- so the 061 data guard is redeclared verbatim with the two added
-- UNION ALL checks (static test
-- src/lib/auth/redeem-invitation-migration.test.ts enforces this
-- invariant for every account-scoped table in the schema).
--
-- Idempotent — safe to re-run: tables use IF NOT EXISTS, policies
-- and the trigger are dropped before recreate, the function is
-- CREATE OR REPLACE.
-- ============================================================

-- ============================================================
-- WOMPI_CONFIGS (BYOA credentials, one row per account)
-- ============================================================
CREATE TABLE IF NOT EXISTS wompi_configs (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          UUID NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
  private_key_enc     TEXT NOT NULL,             -- AES-256-GCM at rest; NEVER returned to the client
  public_key          TEXT NOT NULL,             -- pub_test_/pub_prod_; masked in every view
  webhook_secret_enc  TEXT,                      -- AES-256-GCM at rest; optional until webhooks are enabled
  status              TEXT NOT NULL DEFAULT 'disconnected',  -- disconnected | connected (app-managed)
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS set_updated_at ON wompi_configs;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON wompi_configs
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- PAYMENT_LINKS (local ledger of gateway payment links)
-- ============================================================
CREATE TABLE IF NOT EXISTS payment_links (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id       UUID REFERENCES contacts(id) ON DELETE SET NULL,
  deal_id          UUID REFERENCES deals(id) ON DELETE SET NULL,
  gateway_link_id  TEXT NOT NULL,                -- Wompi payment-link id; webhook reconciliation key
  name             TEXT NOT NULL,
  amount_cents     INTEGER NOT NULL CHECK (amount_cents > 0),
  currency         TEXT NOT NULL DEFAULT 'COP',  -- Wompi Colombia: COP is the only supported currency
  status           TEXT NOT NULL DEFAULT 'open', -- open | paid | … (app-managed, like billing_invoices)
  paid_at          TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- "List my links" (dashboard) and "which local row is this webhook
-- about?" (reconciliation) are the two hot lookups.
CREATE INDEX IF NOT EXISTS idx_payment_links_account ON payment_links(account_id, status);
CREATE INDEX IF NOT EXISTS idx_payment_links_gateway_link ON payment_links(gateway_link_id);

-- ============================================================
-- ROW LEVEL SECURITY — member read, admin-only writes
-- ============================================================
ALTER TABLE wompi_configs ENABLE ROW LEVEL SECURITY;

-- SELECT: any member (viewer+) can see that Wompi is connected —
-- the encrypted columns are stripped by the API layer, never here.
DROP POLICY IF EXISTS wompi_configs_select ON wompi_configs;
CREATE POLICY wompi_configs_select ON wompi_configs FOR SELECT
  USING (is_account_member(account_id, 'viewer'));

-- INSERT / UPDATE / DELETE: admin+ only (settings-class, 029).
DROP POLICY IF EXISTS wompi_configs_insert ON wompi_configs;
CREATE POLICY wompi_configs_insert ON wompi_configs FOR INSERT
  WITH CHECK (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS wompi_configs_update ON wompi_configs;
CREATE POLICY wompi_configs_update ON wompi_configs FOR UPDATE
  USING (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS wompi_configs_delete ON wompi_configs;
CREATE POLICY wompi_configs_delete ON wompi_configs FOR DELETE
  USING (is_account_member(account_id, 'admin'));

ALTER TABLE payment_links ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS payment_links_select ON payment_links;
CREATE POLICY payment_links_select ON payment_links FOR SELECT
  USING (is_account_member(account_id, 'viewer'));

DROP POLICY IF EXISTS payment_links_insert ON payment_links;
CREATE POLICY payment_links_insert ON payment_links FOR INSERT
  WITH CHECK (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS payment_links_update ON payment_links;
CREATE POLICY payment_links_update ON payment_links FOR UPDATE
  USING (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS payment_links_delete ON payment_links;
CREATE POLICY payment_links_delete ON payment_links FOR DELETE
  USING (is_account_member(account_id, 'admin'));

-- ============================================================
-- REDEEM_INVITATION — extend the data guard (047 → 061 → 065)
--
-- Redeclared verbatim from 061 with the two added UNION ALL
-- checks: an old account holding BYOA credentials or payment
-- links is an account with domain data and must not be deleted
-- when its owner redeems an invitation elsewhere.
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
