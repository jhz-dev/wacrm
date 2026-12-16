-- ============================================================
-- 094_ai_addon_packs.sql — paquetes one-time de conversaciones IA
--
-- Expand-only / aditiva (idempotente):
--  - `ai_addon_packs`: catálogo configurable de packs one-time
--    (seed `ai_conv_10`: +10 conversaciones IA a $30.000 COP).
--    Precio/cantidad son datos de DB, nunca hardcodeados en la app.
--    RLS SELECT-only para activos; escritura solo service_role.
--  - `ai_addon_purchases`: ledger de compras one-time por cuenta.
--    Snapshot de cantidad/precio, período mensual UTC y vencimiento
--    al inicio del mes siguiente (`expires_at`). `gateway_reference`
--    `ADD-<id>` no colisiona con las referencias `SUB-` de la
--    suscripción. RLS SELECT member; escritura solo service_role.
--  - `ai_conversation_usage` suma `source` (`plan` | `pack`) y
--    `pack_purchase_id`. Las filas existentes quedan en `plan`.
--  - `claim_ai_reply_quota` (misma firma/returns/grants de 091/092):
--    consumo plan primero, luego packs pagados/vigentes del período
--    en orden FIFO (`expires_at`, `paid_at`, `id`), con lock de
--    serialización por cuenta/período. Una pausa por cuota del
--    período actual se re-evalúa para que un pack comprado pueda
--    desbloquear el hilo; manual/handoff siguen pegajosas.
--  - `release_ai_reply_quota` (misma firma): si la fila de uso del
--    período se creó desde un pack y se libera (replies <= 0), borra
--    la fila y devuelve +1 al `remaining` del pack si sigue paid y
--    vigente en el período actual. Nunca supera `quantity`.
--  - `grant_ai_addon_purchase`: RPC idempotente pending → paid para
--    el webhook (solo service_role).
--  - `redeem_invitation` amplía su data-guard con ai_addon_purchases.
--
-- Idempotente — safe to run multiple times.
-- ============================================================

-- ============================================================
-- 1. Catálogo de paquetes de IA
-- ============================================================
CREATE TABLE IF NOT EXISTS ai_addon_packs (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  description text,
  metric      text NOT NULL DEFAULT 'ai_conversations'
              CHECK (metric IN ('ai_conversations')),
  quantity    integer NOT NULL CHECK (quantity > 0),
  price_cop   integer NOT NULL CHECK (price_cop > 0),
  is_active   boolean NOT NULL DEFAULT true,
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS set_updated_at ON ai_addon_packs;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON ai_addon_packs
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

INSERT INTO ai_addon_packs (
  id,
  name,
  description,
  metric,
  quantity,
  price_cop,
  is_active,
  sort_order
)
VALUES (
  'ai_conv_10',
  'Paquete de 10 conversaciones IA',
  '10 conversaciones adicionales con IA, válidas hasta el final del mes calendario en curso.',
  'ai_conversations',
  10,
  30000,
  true,
  1
)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE ai_addon_packs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_addon_packs_read_active ON ai_addon_packs;
CREATE POLICY ai_addon_packs_read_active ON ai_addon_packs FOR SELECT
  USING (is_active);

REVOKE ALL ON TABLE ai_addon_packs FROM anon, authenticated;
GRANT SELECT ON TABLE ai_addon_packs TO authenticated;
GRANT ALL ON TABLE ai_addon_packs TO service_role;

-- ============================================================
-- 2. Ledger de compras de paquetes
-- ============================================================
CREATE TABLE IF NOT EXISTS ai_addon_purchases (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id            uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  pack_id               text NOT NULL REFERENCES ai_addon_packs(id),
  quantity              integer NOT NULL CHECK (quantity > 0),
  amount_cop            integer NOT NULL CHECK (amount_cop > 0),
  period                date NOT NULL DEFAULT date_trunc('month', now())::date,
  expires_at            timestamptz NOT NULL
                        DEFAULT (date_trunc('month', now()) + interval '1 month'),
  status                text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'paid', 'failed', 'void')),
  remaining             integer NOT NULL DEFAULT 0
                        CHECK (remaining >= 0 AND remaining <= quantity),
  payment_source_id     text,
  gateway_reference     text NOT NULL UNIQUE,
  gateway_transaction_id text,
  invoice_id            uuid REFERENCES billing_invoices(id) ON DELETE SET NULL,
  failure_code          text,
  attempts              integer NOT NULL DEFAULT 1 CHECK (attempts >= 0),
  session_expires_at    timestamptz DEFAULT (now() + interval '1 hour'),
  created_at            timestamptz NOT NULL DEFAULT now(),
  paid_at               timestamptz,
  updated_at            timestamptz NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS set_updated_at ON ai_addon_purchases;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON ai_addon_purchases
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE INDEX IF NOT EXISTS idx_ai_addon_purchases_account_period
  ON ai_addon_purchases (account_id, period, status);

-- Un solo pending vigente por cuenta+pack: evita doble click / doble
-- checkout. Tras failed/void se permite reintentar con una fila nueva.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_addon_purchases_pending
  ON ai_addon_purchases (account_id, pack_id)
  WHERE status = 'pending';

ALTER TABLE ai_addon_purchases ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_addon_purchases_select ON ai_addon_purchases;
CREATE POLICY ai_addon_purchases_select ON ai_addon_purchases FOR SELECT
  USING (is_account_member(account_id, 'viewer'));

REVOKE ALL ON TABLE ai_addon_purchases FROM anon, authenticated;
GRANT SELECT ON TABLE ai_addon_purchases TO authenticated;
GRANT ALL ON TABLE ai_addon_purchases TO service_role;

-- ============================================================
-- 3. Extensión de ai_conversation_usage (origen del consumo)
-- ============================================================
ALTER TABLE ai_conversation_usage
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'plan';

ALTER TABLE ai_conversation_usage
  DROP CONSTRAINT IF EXISTS ai_conversation_usage_source_check;
ALTER TABLE ai_conversation_usage
  ADD CONSTRAINT ai_conversation_usage_source_check
  CHECK (source IN ('plan', 'pack'));

ALTER TABLE ai_conversation_usage
  ADD COLUMN IF NOT EXISTS pack_purchase_id uuid
  REFERENCES ai_addon_purchases(id) ON DELETE SET NULL;

-- ============================================================
-- 4. Claim atómico de cuota IA (plan primero, luego packs FIFO)
-- ============================================================
CREATE OR REPLACE FUNCTION public.claim_ai_reply_quota(
  p_account_id      uuid,
  p_conversation_id uuid
)
RETURNS TABLE (
  allowed              boolean,
  reason               text,
  period               date,
  messages_used        integer,
  messages_limit       integer,
  conversations_used   integer,
  conversations_limit  integer,
  conversation_replies integer,
  conversation_limit   integer,
  conversation_counted boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_period                   date := date_trunc('month', now())::date;
  v_plan_id                  text;
  v_limit_messages           integer;
  v_limit_conversations      integer;
  v_limit_conversation       integer;
  v_override                 integer;
  v_assigned                 uuid;
  v_disabled                 boolean;
  v_disable_reason           text;
  v_quota_paused_period      date;
  v_replies                  integer := 0;
  v_messages_used            integer := 0;
  v_conversations_used       integer := 0;
  v_plan_conversations_used  integer := 0;
  v_conversation_counted     boolean := false;
  v_new_source               text := 'plan';
  v_new_pack_purchase_id     uuid := NULL;
  v_pack_id                  uuid;
BEGIN
  -- Live plan with the crm_ai module (same criteria as
  -- account_has_module: active or unexpired trial), plus the
  -- per-account Business override (scoped to p_account_id).
  SELECT p.id,
         p.ai_messages_mo,
         p.ai_conversations_mo,
         COALESCE(p.ai_max_per_conversation, 10),
         (SELECT a.ai_max_per_conversation_override
          FROM accounts a
          WHERE a.id = p_account_id)
    INTO v_plan_id,
         v_limit_messages,
         v_limit_conversations,
         v_limit_conversation,
         v_override
  FROM subscriptions s
  JOIN plans p ON p.id = s.plan_id
  WHERE s.account_id = p_account_id
    AND s.status IN ('trialing', 'active')
    AND (s.status <> 'trialing' OR s.trial_ends_at > now())
    AND p.modules @> ARRAY['crm_ai']
  ORDER BY (s.status = 'active') DESC, s.current_period_end DESC
  LIMIT 1;

  IF v_plan_id IS NULL THEN
    RETURN QUERY SELECT
      false, 'no_plan'::text, v_period,
      0, NULL::integer,
      0, NULL::integer,
      0, NULL::integer,
      false;
    RETURN;
  END IF;

  -- Only Business may override the per-conversation cap. Starter/Pro
  -- always use the plan value even if a stale override is in DB.
  IF v_plan_id = 'business' AND v_override IS NOT NULL THEN
    v_limit_conversation := v_override;
  END IF;

  -- Lock the conversation row and verify tenancy: a conversation from
  -- another account is simply not found (cross-tenant claim denied).
  SELECT c.assigned_agent_id,
         c.ai_autoreply_disabled,
         c.ai_disable_reason,
         c.ai_quota_paused_period
    INTO v_assigned,
         v_disabled,
         v_disable_reason,
         v_quota_paused_period
  FROM conversations c
  WHERE c.id = p_conversation_id
    AND c.account_id = p_account_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT
      false, 'conversation_not_found'::text, v_period,
      0, v_limit_messages,
      0, v_limit_conversations,
      0, v_limit_conversation,
      false;
    RETURN;
  END IF;

  -- Quota pauses are re-evaluated even in the current period so a
  -- newly purchased pack can unlock the thread (migration 094). If the
  -- quota is still exhausted the denial below re-marks the pause for
  -- v_period. Manual/handoff pauses stay sticky and are NOT cleared.
  IF v_disabled
     AND v_disable_reason = 'quota'
     AND (v_quota_paused_period IS NULL OR v_quota_paused_period <= v_period) THEN
    UPDATE conversations
    SET ai_autoreply_disabled = false,
        ai_disable_reason = NULL,
        ai_quota_paused_period = NULL
    WHERE id = p_conversation_id
      AND account_id = p_account_id;

    v_disabled := false;
    v_disable_reason := NULL;
    v_quota_paused_period := NULL;
  END IF;

  -- Snapshot current usage for structured responses on the gated-out
  -- paths below (the allowed path re-reads under lock).
  SELECT COALESCE((
    SELECT uc.used FROM usage_counters uc
    WHERE uc.account_id = p_account_id
      AND uc.period = v_period
      AND uc.metric = 'ai_messages'
  ), 0) INTO v_messages_used;

  SELECT count(*)::integer INTO v_conversations_used
  FROM ai_conversation_usage u
  WHERE u.account_id = p_account_id
    AND u.period = v_period;

  -- Per-conversation replies come from the current period row, NOT from
  -- the lifetime conversations.ai_reply_count.
  SELECT COALESCE(u.replies, 0)
    INTO v_replies
  FROM ai_conversation_usage u
  WHERE u.account_id = p_account_id
    AND u.conversation_id = p_conversation_id
    AND u.period = v_period;
  v_replies := COALESCE(v_replies, 0);

  IF v_assigned IS NOT NULL THEN
    RETURN QUERY SELECT
      false, 'assigned'::text, v_period,
      v_messages_used, v_limit_messages,
      v_conversations_used, v_limit_conversations,
      v_replies, v_limit_conversation,
      false;
    RETURN;
  END IF;

  IF v_disabled THEN
    RETURN QUERY SELECT
      false, 'disabled'::text, v_period,
      v_messages_used, v_limit_messages,
      v_conversations_used, v_limit_conversations,
      v_replies, v_limit_conversation,
      false;
    RETURN;
  END IF;

  IF v_replies >= v_limit_conversation THEN
    UPDATE conversations
    SET ai_autoreply_disabled = true,
        ai_disable_reason = 'quota',
        ai_quota_paused_period = v_period
    WHERE id = p_conversation_id
      AND account_id = p_account_id;
    RETURN QUERY SELECT
      false, 'conversation_limit'::text, v_period,
      v_messages_used, v_limit_messages,
      v_conversations_used, v_limit_conversations,
      v_replies, v_limit_conversation,
      false;
    RETURN;
  END IF;

  -- Serialize every claim for this account/period on the ai_messages
  -- counter row (upsert-then-lock), so concurrent inbounds on different
  -- conversations cannot overshoot the monthly quotas nor consume the
  -- same pack unit twice.
  INSERT INTO usage_counters (account_id, period, metric, used)
  VALUES (p_account_id, v_period, 'ai_messages', 0)
  ON CONFLICT (account_id, period, metric) DO NOTHING;

  SELECT uc.used INTO v_messages_used
  FROM usage_counters uc
  WHERE uc.account_id = p_account_id
    AND uc.period = v_period
    AND uc.metric = 'ai_messages'
  FOR UPDATE;

  SELECT count(*)::integer INTO v_conversations_used
  FROM ai_conversation_usage u
  WHERE u.account_id = p_account_id
    AND u.period = v_period;

  IF v_limit_messages IS NOT NULL AND v_messages_used >= v_limit_messages THEN
    UPDATE conversations
    SET ai_autoreply_disabled = true,
        ai_disable_reason = 'quota',
        ai_quota_paused_period = v_period
    WHERE id = p_conversation_id
      AND account_id = p_account_id;
    RETURN QUERY SELECT
      false, 'messages_limit'::text, v_period,
      v_messages_used, v_limit_messages,
      v_conversations_used, v_limit_conversations,
      v_replies, v_limit_conversation,
      false;
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM ai_conversation_usage u
    WHERE u.account_id = p_account_id
      AND u.conversation_id = p_conversation_id
      AND u.period = v_period
  ) INTO v_conversation_counted;

  IF NOT v_conversation_counted THEN
    IF v_limit_conversations IS NOT NULL THEN
      SELECT count(*)::integer INTO v_plan_conversations_used
      FROM ai_conversation_usage u
      WHERE u.account_id = p_account_id
        AND u.period = v_period
        AND u.source = 'plan';
    END IF;

    IF v_limit_conversations IS NULL
       OR v_plan_conversations_used < v_limit_conversations THEN
      v_new_source := 'plan';
      v_new_pack_purchase_id := NULL;
    ELSE
      -- Plan quota exhausted: consume the oldest eligible paid pack for
      -- this period. Double belt: period + expires_at > now() + remaining.
      SELECT p.id INTO v_pack_id
      FROM ai_addon_purchases p
      WHERE p.account_id = p_account_id
        AND p.status = 'paid'
        AND p.period = v_period
        AND p.expires_at > now()
        AND p.remaining > 0
      ORDER BY p.expires_at ASC, p.paid_at ASC NULLS LAST, p.id ASC
      LIMIT 1
      FOR UPDATE;

      IF FOUND THEN
        UPDATE ai_addon_purchases
        SET remaining = remaining - 1
        WHERE id = v_pack_id;

        v_new_source := 'pack';
        v_new_pack_purchase_id := v_pack_id;
      ELSE
        UPDATE conversations
        SET ai_autoreply_disabled = true,
            ai_disable_reason = 'quota',
            ai_quota_paused_period = v_period
        WHERE id = p_conversation_id
          AND account_id = p_account_id;
        RETURN QUERY SELECT
          false, 'conversations_limit'::text, v_period,
          v_messages_used, v_limit_messages,
          v_conversations_used, v_limit_conversations,
          v_replies, v_limit_conversation,
          false;
        RETURN;
      END IF;
    END IF;
  END IF;

  -- Reserve: count the new conversation (if any) and its monthly bot
  -- reply, increment the monthly ai_messages counter, and bump the
  -- lifetime ai_reply_count for legacy/analytics.
  IF NOT v_conversation_counted THEN
    INSERT INTO ai_conversation_usage (
      account_id,
      conversation_id,
      period,
      replies,
      source,
      pack_purchase_id
    )
    VALUES (
      p_account_id,
      p_conversation_id,
      v_period,
      1,
      v_new_source,
      v_new_pack_purchase_id
    )
    ON CONFLICT (account_id, conversation_id, period)
    DO UPDATE SET replies = ai_conversation_usage.replies + 1;
    v_conversation_counted := true;
    v_conversations_used := v_conversations_used + 1;
  ELSE
    UPDATE ai_conversation_usage
    SET replies = replies + 1
    WHERE account_id = p_account_id
      AND conversation_id = p_conversation_id
      AND period = v_period;
  END IF;

  UPDATE usage_counters
  SET used = used + 1
  WHERE account_id = p_account_id
    AND period = v_period
    AND metric = 'ai_messages';

  UPDATE conversations
  SET ai_reply_count = ai_reply_count + 1
  WHERE id = p_conversation_id
    AND account_id = p_account_id;

  RETURN QUERY SELECT
    true, 'allowed'::text, v_period,
    v_messages_used + 1, v_limit_messages,
    v_conversations_used, v_limit_conversations,
    v_replies + 1, v_limit_conversation,
    v_conversation_counted;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_ai_reply_quota(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ai_reply_quota(uuid, uuid)
  TO service_role;

-- ============================================================
-- 5. Release compensatorio con reembolso de pack
-- ============================================================
CREATE OR REPLACE FUNCTION public.release_ai_reply_quota(
  p_account_id            uuid,
  p_conversation_id       uuid,
  p_release_conversation  boolean DEFAULT false
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_period              date := date_trunc('month', now())::date;
  v_released_source     text;
  v_released_pack_id    uuid;
BEGIN
  -- Only a reservation that actually exists on a conversation owned by
  -- the account can be released (cross-tenant calls are a no-op).
  UPDATE conversations
  SET ai_reply_count = GREATEST(ai_reply_count - 1, 0)
  WHERE id = p_conversation_id
    AND account_id = p_account_id
    AND ai_reply_count > 0;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE usage_counters
  SET used = GREATEST(used - 1, 0)
  WHERE account_id = p_account_id
    AND period = v_period
    AND metric = 'ai_messages'
    AND used > 0;

  UPDATE ai_conversation_usage
  SET replies = GREATEST(replies - 1, 0)
  WHERE account_id = p_account_id
    AND conversation_id = p_conversation_id
    AND period = v_period
    AND replies > 0;

  -- Only drop the period row when the claim created it and no reply
  -- remains: if the conversation had replies from earlier claims in the
  -- same period, keeping a 0-reply row would still count it as used.
  -- Read the source/pack before deleting so a pack-consumed new
  -- conversation that never produced a bot reply refunds +1 to the
  -- still-paid, current-period pack (once per deleted row).
  IF p_release_conversation THEN
    DELETE FROM ai_conversation_usage
    WHERE account_id = p_account_id
      AND conversation_id = p_conversation_id
      AND period = v_period
      AND replies <= 0
    RETURNING source, pack_purchase_id
      INTO v_released_source, v_released_pack_id;

    IF FOUND
       AND v_released_source = 'pack'
       AND v_released_pack_id IS NOT NULL THEN
      UPDATE ai_addon_purchases
      SET remaining = LEAST(quantity, remaining + 1)
      WHERE id = v_released_pack_id
        AND account_id = p_account_id
        AND status = 'paid'
        AND period = v_period
        AND expires_at > now()
        AND remaining < quantity;
    END IF;
  END IF;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.release_ai_reply_quota(uuid, uuid, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_ai_reply_quota(uuid, uuid, boolean)
  TO service_role;

-- ============================================================
-- 6. Grant idempotente de compra (webhook / checkout aprobado)
-- ============================================================
CREATE OR REPLACE FUNCTION public.grant_ai_addon_purchase(
  p_purchase_id            uuid,
  p_account_id             uuid,
  p_gateway_transaction_id text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE ai_addon_purchases
  SET status = 'paid',
      remaining = quantity,
      paid_at = now(),
      gateway_transaction_id = p_gateway_transaction_id,
      failure_code = NULL
  WHERE id = p_purchase_id
    AND account_id = p_account_id
    AND status = 'pending'
    AND expires_at > now();

  -- Idempotent: replay / already-paid returns false without duplicating
  -- remaining. A purchase paid after expires_at (next calendar month
  -- edge) also returns false and requires manual refund handling.
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.grant_ai_addon_purchase(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.grant_ai_addon_purchase(uuid, uuid, text)
  TO service_role;

-- ============================================================
-- 7. redeem_invitation — data-guard amplía con ai_addon_purchases
--
-- Redeclared verbatim from 093, adding the extra UNION ALL check for
-- ai_addon_purchases (purchase rows are account commercial data).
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
