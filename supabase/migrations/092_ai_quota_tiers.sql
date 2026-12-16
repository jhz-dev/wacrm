-- ============================================================
-- 092_ai_quota_tiers.sql — límites de IA por tier + override por
-- cuenta de respuestas por conversación (solo Business)
--
-- Expand-only / aditiva (idempotente):
--  - Re-seed de `plans` con los valores comerciales aprobados:
--      * Starter:  30 conv IA/mes, sin tope mensual separado de
--                  respuestas (NULL), 10 respuestas por conversación.
--      * Pro:      100 conv IA/mes, sin tope mensual separado (NULL),
--                  10 respuestas por conversación.
--      * Business: conversaciones ilimitadas (NULL), 10.000 respuestas
--                  fair-use interno, 10 respuestas por conversación.
--  - `accounts.ai_max_per_conversation_override` (integer NULL, CHECK
--    1..50): configuración por cuenta del tope por conversación. Vive
--    en `accounts` para sobrevivir a DELETE /api/ai/config y no
--    depender de que exista fila en `ai_configs`.
--  - `claim_ai_reply_quota` (misma firma/returns/grants/SECURITY
--    DEFINER/search_path que 091): resuelve el plan vivo y, solo
--    cuando el plan es Business, aplica el override de la cuenta si
--    existe. Starter/Pro ignoran el override defensivamente aunque
--    haya un valor viejo en DB. El resto de la semántica mensual de
--    091 queda intacta.
--
-- Idempotente — safe to run multiple times.
-- ============================================================

-- ============================================================
-- 1. Seed comercial de límites de IA por plan
-- ============================================================
UPDATE plans
SET ai_conversations_mo = 30,
    ai_messages_mo = NULL,
    ai_max_per_conversation = 10
WHERE id = 'starter';

UPDATE plans
SET ai_conversations_mo = 100,
    ai_messages_mo = NULL,
    ai_max_per_conversation = 10
WHERE id = 'pro';

UPDATE plans
SET ai_conversations_mo = NULL,
    ai_messages_mo = 10000,
    ai_max_per_conversation = 10
WHERE id = 'business';

-- ============================================================
-- 2. Override por cuenta de respuestas por conversación
-- ============================================================
ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS ai_max_per_conversation_override integer;

ALTER TABLE accounts
  DROP CONSTRAINT IF EXISTS accounts_ai_max_per_conversation_override_check;

ALTER TABLE accounts
  ADD CONSTRAINT accounts_ai_max_per_conversation_override_check
  CHECK (
    ai_max_per_conversation_override IS NULL
    OR ai_max_per_conversation_override BETWEEN 1 AND 50
  );

-- ============================================================
-- 3. Claim atómico de cuota de respuesta IA (override Business)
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
  v_override             integer;
  v_assigned             uuid;
  v_disabled             boolean;
  v_disable_reason       text;
  v_quota_paused_period  date;
  v_replies              integer := 0;
  v_messages_used        integer := 0;
  v_conversations_used   integer := 0;
  v_conversation_counted boolean := false;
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

  -- Quota pauses last only for the period that exhausted the quota.
  -- When the calendar month changes, clear the pause and re-check the
  -- fresh monthly counters below. A human assignment is NOT cleared
  -- here (the `assigned` check still denies).
  IF v_disabled
     AND v_disable_reason = 'quota'
     AND (v_quota_paused_period IS NULL OR v_quota_paused_period < v_period) THEN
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

  IF NOT v_conversation_counted
     AND v_limit_conversations IS NOT NULL
     AND v_conversations_used >= v_limit_conversations THEN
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

  -- Reserve: count the new conversation (if any) and its monthly bot
  -- reply, increment the monthly ai_messages counter, and bump the
  -- lifetime ai_reply_count for legacy/analytics.
  IF NOT v_conversation_counted THEN
    INSERT INTO ai_conversation_usage (account_id, conversation_id, period, replies)
    VALUES (p_account_id, p_conversation_id, v_period, 1)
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
