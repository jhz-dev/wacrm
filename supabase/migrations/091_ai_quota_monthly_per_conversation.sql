-- ============================================================
-- 091_ai_quota_monthly_per_conversation.sql — cupo mensual por conversación
-- + auto-limpieza de pausas por cuota entre períodos
--
-- Expand-only / aditiva:
--  - `ai_conversation_usage.replies` cuenta respuestas salientes del bot
--    por (cuenta, conversación, período mensual). Reemplaza a
--    `conversations.ai_reply_count` como autoridad del tope
--    `plans.ai_max_per_conversation` cuando `AI_QUOTA_ENFORCEMENT` está
--    encendido: el cupo vuelve a nacer solo el día 1 de cada mes. Las
--    filas existentes arrancan con `replies = 0` (se les renueva el
--    cupo mensual, comportamiento esperado de la nueva semántica).
--  - `conversations.ai_quota_paused_period` guarda el período en que el
--    bot se pausó por cuota. Una pausa `ai_disable_reason = 'quota'` de
--    un período anterior (o sin marca, legado) se auto-limpia en el
--    próximo `claim_ai_reply_quota`; las pausas `manual` / `handoff`
--    siguen siendo pegajosas.
--  - `claim_ai_reply_quota`:
--      * resuelve plan vivo (`crm_ai`) y bloquea la conversación
--        (scoped por cuenta);
--      * auto-limpia pausas por cuota de períodos anteriores;
--      * verifica asignación humana, pausa vigente, tope mensual por
--        conversación (`ai_conversation_usage.replies` del período),
--        cupo mensual de respuestas y de conversaciones nuevas;
--      * al denegar por cupo marca `ai_autoreply_disabled = true`,
--        `ai_disable_reason = 'quota'` y
--        `ai_quota_paused_period = período actual`;
--      * al permitir incrementa `ai_conversation_usage.replies`,
--        `usage_counters.ai_messages` y `conversations.ai_reply_count`
--        (este último se conserva para legado/analítica, pero ya no es
--        la autoridad bajo enforcement).
--  - `release_ai_reply_quota` compensa `ai_conversation_usage.replies`
--    del período actual (piso 0); si `p_release_conversation = true` y
--    las respuestas vuelven a 0, borra la fila del período para que la
--    conversación no quede consumida como "conversación con IA".
--
-- Mismos nombres/firmas/grants/SECURITY DEFINER/search_path que 089.
-- `claim_ai_reply_slot` y el camino legacy con el flag apagado quedan
-- intactos.
--
-- Idempotente — safe to run multiple times.
-- ============================================================

-- ============================================================
-- 1. Contador mensual de respuestas por conversación
-- ============================================================
ALTER TABLE ai_conversation_usage
  ADD COLUMN IF NOT EXISTS replies integer NOT NULL DEFAULT 0;

ALTER TABLE ai_conversation_usage
  DROP CONSTRAINT IF EXISTS ai_conversation_usage_replies_check;

ALTER TABLE ai_conversation_usage
  ADD CONSTRAINT ai_conversation_usage_replies_check
  CHECK (replies >= 0);

-- Nota: las filas ya existentes del período en curso conservan
-- `replies = 0` por el DEFAULT; no se backfillea desde
-- `conversations.ai_reply_count` a propósito (la nueva semántica es
-- cupo mensual renovado, no lifetime).

-- ============================================================
-- 2. Período de la pausa por cuota
-- ============================================================
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS ai_quota_paused_period date;

-- ============================================================
-- 3. Claim atómico de cuota de respuesta IA (mensual por conversación)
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
  v_disable_reason       text;
  v_quota_paused_period  date;
  v_replies              integer := 0;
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

-- ============================================================
-- 4. Release compensatorio de la reserva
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

  UPDATE ai_conversation_usage
  SET replies = GREATEST(replies - 1, 0)
  WHERE account_id = p_account_id
    AND conversation_id = p_conversation_id
    AND period = v_period
    AND replies > 0;

  -- Only drop the period row when the claim created it and no reply
  -- remains: if the conversation had replies from earlier claims in the
  -- same period, keeping a 0-reply row would still count it as used.
  IF p_release_conversation THEN
    DELETE FROM ai_conversation_usage
    WHERE account_id = p_account_id
      AND conversation_id = p_conversation_id
      AND period = v_period
      AND replies <= 0;
  END IF;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.release_ai_reply_quota(uuid, uuid, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_ai_reply_quota(uuid, uuid, boolean)
  TO service_role;
