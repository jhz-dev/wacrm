-- ============================================================
-- 099_scheduling_google_calendar.sql — scheduling S5 (Google Calendar sync)
--
-- Expand-only / idempotent. Adds:
--   1. calendar_integrations — one OAuth connection per (account, staff,
--      provider). Tokens live encrypted (AES-256-GCM, app-level) and are
--      never selectable by authenticated clients (column-level grants).
--   2. calendar_busy_blocks — only external busy time ranges (no titles,
--      descriptions or attendee data) used for availability + RPC
--      fail-closed slot checks (097 dynamic checks pick these tables up).
--   3. RLS/grants: members read safe columns only; all writes service_role.
--   4. redeem_invitation redeclared to guard the two new account-scoped
--      tables (latest version was 097).
--
-- Status values:
--   connected     — tokens valid, calendar readable/writable
--   needs_reauth  — refresh/access rejected (invalid_grant/401); fail-closed
--   error         — integration error; fail-closed until fixed
--   revoked       — disconnected by admin; tokens cleared, busy cleared
--   disconnected  — reserved/legacy alias for a disconnected integration
--
-- 097's scheduling_staff_calendar_blocked() treats needs_reauth/error or a
-- connected integration whose last_synced_at is NULL/stale (>15m) as
-- blocked (calendar_unavailable), so availability/RPC fail closed.
-- ============================================================

-- ============================================================
-- 1. Calendar integrations (OAuth tokens encrypted)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.calendar_integrations (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id             uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  staff_id               uuid NOT NULL REFERENCES scheduling_staff(id) ON DELETE CASCADE,
  provider               text NOT NULL DEFAULT 'google'
                         CHECK (provider IN ('google')),
  provider_account_email text
                         CHECK (provider_account_email IS NULL OR char_length(provider_account_email) <= 320),
  calendar_id            text NOT NULL DEFAULT 'primary'
                         CHECK (char_length(btrim(calendar_id)) BETWEEN 1 AND 256),
  access_token_enc       text,
  refresh_token_enc      text,
  token_expires_at       timestamptz,
  scopes                 text[] NOT NULL DEFAULT '{}'::text[],
  status                 text NOT NULL DEFAULT 'connected'
                         CHECK (status IN ('connected', 'needs_reauth', 'error', 'revoked', 'disconnected')),
  watch_channel_id       text CHECK (watch_channel_id IS NULL OR char_length(watch_channel_id) <= 256),
  watch_resource_id      text CHECK (watch_resource_id IS NULL OR char_length(watch_resource_id) <= 256),
  watch_token_hash       text CHECK (watch_token_hash IS NULL OR char_length(watch_token_hash) <= 128),
  watch_expires_at       timestamptz,
  sync_token             text,
  sync_requested_at      timestamptz,
  last_synced_at         timestamptz,
  last_error             text CHECK (last_error IS NULL OR char_length(last_error) <= 200),
  connected_by           uuid,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT calendar_integrations_account_staff_provider_key
    UNIQUE (account_id, staff_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_calendar_integrations_account_staff
  ON public.calendar_integrations (account_id, staff_id);
CREATE INDEX IF NOT EXISTS idx_calendar_integrations_watch_expiry
  ON public.calendar_integrations (watch_expires_at)
  WHERE status = 'connected' AND watch_expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_calendar_integrations_connected_sync
  ON public.calendar_integrations (last_synced_at)
  WHERE status = 'connected';

DROP TRIGGER IF EXISTS set_updated_at ON public.calendar_integrations;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.calendar_integrations
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- An integration row must point at a staff member of the same account.
CREATE OR REPLACE FUNCTION public.calendar_integrations_enforce_same_account()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM scheduling_staff st
    WHERE st.id = NEW.staff_id AND st.account_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'calendar_integrations.staff_id must belong to the same account'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS calendar_integrations_same_account ON public.calendar_integrations;
CREATE TRIGGER calendar_integrations_same_account
  BEFORE INSERT OR UPDATE OF account_id, staff_id ON public.calendar_integrations
  FOR EACH ROW EXECUTE FUNCTION public.calendar_integrations_enforce_same_account();

-- ============================================================
-- 2. External busy blocks (ranges only — never titles/descriptions)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.calendar_busy_blocks (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  integration_id    uuid NOT NULL REFERENCES calendar_integrations(id) ON DELETE CASCADE,
  external_event_id text NOT NULL
                    CHECK (char_length(btrim(external_event_id)) BETWEEN 1 AND 512),
  starts_at         timestamptz NOT NULL,
  ends_at           timestamptz NOT NULL,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT calendar_busy_blocks_ends_after_starts CHECK (ends_at > starts_at),
  CONSTRAINT calendar_busy_blocks_integration_event_key
    UNIQUE (integration_id, external_event_id)
);

CREATE INDEX IF NOT EXISTS idx_calendar_busy_blocks_account_starts
  ON public.calendar_busy_blocks (account_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_calendar_busy_blocks_integration_starts
  ON public.calendar_busy_blocks (integration_id, starts_at);

DROP TRIGGER IF EXISTS set_updated_at ON public.calendar_busy_blocks;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.calendar_busy_blocks
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE FUNCTION public.calendar_busy_blocks_enforce_same_account()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM calendar_integrations ci
    WHERE ci.id = NEW.integration_id AND ci.account_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'calendar_busy_blocks.integration_id must belong to the same account'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS calendar_busy_blocks_same_account ON public.calendar_busy_blocks;
CREATE TRIGGER calendar_busy_blocks_same_account
  BEFORE INSERT OR UPDATE OF account_id, integration_id ON public.calendar_busy_blocks
  FOR EACH ROW EXECUTE FUNCTION public.calendar_busy_blocks_enforce_same_account();

-- ============================================================
-- 3. RLS + grants
-- ============================================================
-- Integrations: members read safe columns only. Token columns,
-- sync_token and watch_token_hash are never granted to authenticated;
-- writes happen exclusively through service-role route handlers/cron.
ALTER TABLE public.calendar_integrations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS calendar_integrations_select ON public.calendar_integrations;
CREATE POLICY calendar_integrations_select ON public.calendar_integrations
  FOR SELECT USING (is_account_member(account_id));
REVOKE ALL ON TABLE public.calendar_integrations FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id, account_id, staff_id, provider, provider_account_email,
  calendar_id, token_expires_at, scopes, status,
  watch_expires_at, last_synced_at, last_error,
  connected_by, created_at, updated_at
) ON TABLE public.calendar_integrations TO authenticated;
GRANT ALL ON TABLE public.calendar_integrations TO service_role;

-- Busy blocks: members read ranges only; writes exclusively service_role.
ALTER TABLE public.calendar_busy_blocks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS calendar_busy_blocks_select ON public.calendar_busy_blocks;
CREATE POLICY calendar_busy_blocks_select ON public.calendar_busy_blocks
  FOR SELECT USING (is_account_member(account_id));
REVOKE ALL ON TABLE public.calendar_busy_blocks FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.calendar_busy_blocks TO authenticated;
GRANT ALL ON TABLE public.calendar_busy_blocks TO service_role;

-- ============================================================
-- 4. redeem_invitation — data-guard includes the 2 new tables
-- (redeclared verbatim from 097, adding calendar_integrations and
-- calendar_busy_blocks).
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
