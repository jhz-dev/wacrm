-- ============================================================
-- 089_ai_metering.sql — cuotas de IA por plan + enforcement atómico
--
-- Expand-only / aditiva:
--  - `plans` suma los límites de IA por tier:
--      * `ai_conversations_mo`      conversaciones con IA por mes
--                                   (NULL = ilimitado; Business)
--      * `ai_messages_mo`           respuestas del bot por mes
--                                   (Business = 10000, fair-use interno)
--      * `ai_max_per_conversation`  tope de respuestas por conversación
--                                   (Starter 100, Pro 150, Business 200)
--  - `ai_conversation_usage`: una fila por (cuenta, conversación,
--    período mensual) para contar conversaciones distintas con IA.
--    RLS SELECT para miembros (`is_account_member`); escritura solo
--    service_role (sin policies de INSERT/UPDATE/DELETE cliente).
--  - `claim_ai_reply_quota(p_account_id, p_conversation_id)`: ritual
--    atómico fail-closed ANTES de generar. Resuelve el plan vivo con
--    `crm_ai`, bloquea la conversación (verifica tenencia), verifica y
--    reserva: tope por conversación, cupo mensual de mensajes y cupo
--    mensual de conversaciones con IA. Al agotar cupo marca
--    `conversations.ai_autoreply_disabled = true` y
--    `ai_disable_reason = 'quota'`. Devuelve estado estructurado
--    (allowed + reason + uso/límites) para la UI/notificación.
--  - `release_ai_reply_quota(p_account_id, p_conversation_id,
--    p_release_conversation)`: compensación para turnos que no
--    terminan en una respuesta saliente del bot (handoff, fallo,
--    inbound más nuevo, envío fallido). Devuelve la reserva de
--    `ai_messages` y `ai_reply_count`; si `p_release_conversation`
--    es true, libera también la fila de `ai_conversation_usage` del
--    período (la conversación no llegó a tener respuesta del bot).
--  - `notifications.type` suma `ai_quota_exhausted` (aviso a admins
--    cuando se agota el cupo; dedupe por período en aplicación).
--  - `redeem_invitation` amplía su data-guard con la tabla nueva.
--
-- `claim_ai_reply_slot` (029/053) queda intacta y sin uso cuando
-- `AI_QUOTA_ENFORCEMENT` está encendido; las dos rutas conviven para
-- permitir rollback por flag.
--
-- Idempotente — safe to run multiple times.
-- ============================================================

-- ============================================================
-- 1. Límites de IA por plan
-- ============================================================
ALTER TABLE plans
  ADD COLUMN IF NOT EXISTS ai_conversations_mo integer;

ALTER TABLE plans
  ADD COLUMN IF NOT EXISTS ai_messages_mo integer;

ALTER TABLE plans
  ADD COLUMN IF NOT EXISTS ai_max_per_conversation integer;

-- Seed idempotente: los tres planes del catálogo de 073.
UPDATE plans
SET ai_conversations_mo = 5,
    ai_messages_mo = 500,
    ai_max_per_conversation = 100
WHERE id = 'starter';

UPDATE plans
SET ai_conversations_mo = 20,
    ai_messages_mo = 2500,
    ai_max_per_conversation = 150
WHERE id = 'pro';

UPDATE plans
SET ai_conversations_mo = NULL,
    ai_messages_mo = 10000,
    ai_max_per_conversation = 200
WHERE id = 'business';

-- ============================================================
-- 2. Notificación de cupo agotado
-- ============================================================
ALTER TABLE notifications
  DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_type_check
  CHECK (type IN (
    'conversation_assigned',
    'billing_trial_ended',
    'billing_payment_failed',
    'billing_renewal_paid',
    'payment_link_paid',
    'billing_trial_reminder',
    'ai_quota_exhausted'
  ));

-- ============================================================
-- 3. Conversaciones con IA por período
-- ============================================================
CREATE TABLE IF NOT EXISTS ai_conversation_usage (
  account_id      uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  period          date NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, conversation_id, period)
);

CREATE INDEX IF NOT EXISTS idx_ai_conversation_usage_account_period
  ON ai_conversation_usage (account_id, period);

ALTER TABLE ai_conversation_usage ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_conversation_usage_select ON ai_conversation_usage;
CREATE POLICY ai_conversation_usage_select ON ai_conversation_usage FOR SELECT
  USING (is_account_member(account_id));

REVOKE ALL ON TABLE ai_conversation_usage FROM anon, authenticated;
GRANT SELECT ON TABLE ai_conversation_usage TO authenticated;
GRANT ALL ON TABLE ai_conversation_usage TO service_role;

-- ============================================================
-- 4. Claim atómico de cuota de respuesta IA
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
  v_period               date := date_trunc('month', now())::date;
  v_plan_id              text;
  v_limit_messages       integer;
  v_limit_conversations  integer;
  v_limit_conversation   integer;
  v_assigned             uuid;
  v_disabled             boolean;
  v_replies              integer;
  v_messages_used        integer := 0;
  v_conversations_used   integer := 0;
  v_conversation_counted boolean := false;
BEGIN
  -- Live plan with the crm_ai module (same criteria as
  -- account_has_module: active or unexpired trial).
  SELECT p.id,
         p.ai_messages_mo,
         p.ai_conversations_mo,
         COALESCE(p.ai_max_per_conversation, 200)
    INTO v_plan_id,
         v_limit_messages,
         v_limit_conversations,
         v_limit_conversation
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

  -- Lock the conversation row and verify tenancy: a conversation from
  -- another account is simply not found (cross-tenant claim denied).
  SELECT c.assigned_agent_id, c.ai_autoreply_disabled, c.ai_reply_count
    INTO v_assigned, v_disabled, v_replies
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
        ai_disable_reason = 'quota'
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
  -- conversations cannot overshoot the monthly quotas.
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
        ai_disable_reason = 'quota'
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

  IF NOT v_conversation_counted
     AND v_limit_conversations IS NOT NULL
     AND v_conversations_used >= v_limit_conversations THEN
    UPDATE conversations
    SET ai_autoreply_disabled = true,
        ai_disable_reason = 'quota'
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

  -- Reserve: count the new conversation (if any), increment the
  -- monthly ai_messages counter, and bump ai_reply_count atomically.
  IF NOT v_conversation_counted THEN
    INSERT INTO ai_conversation_usage (account_id, conversation_id, period)
    VALUES (p_account_id, p_conversation_id, v_period)
    ON CONFLICT (account_id, conversation_id, period) DO NOTHING;
    v_conversation_counted := true;
    v_conversations_used := v_conversations_used + 1;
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
-- 5. Release compensatorio de la reserva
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
  v_period date := date_trunc('month', now())::date;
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

  IF p_release_conversation THEN
    DELETE FROM ai_conversation_usage
    WHERE account_id = p_account_id
      AND conversation_id = p_conversation_id
      AND period = v_period;
  END IF;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.release_ai_reply_quota(uuid, uuid, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_ai_reply_quota(uuid, uuid, boolean)
  TO service_role;

-- ============================================================
-- 6. redeem_invitation — data-guard amplía con la tabla nueva
--
-- Redeclared verbatim from 077 with the extra UNION ALL check for
-- ai_conversation_usage (usage rows are account domain data).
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
