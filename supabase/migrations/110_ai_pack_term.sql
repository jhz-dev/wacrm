-- ============================================================
-- 110_ai_pack_term.sql — AI conversation packs expire 1 month after payment
--
-- Expand-only / idempotent:
--  - Backfill existing paid purchases:
--    expires_at = COALESCE(paid_at, created_at) + interval '1 month'.
--  - Pending default expiry moves to now() + interval '1 month' (still a
--    placeholder; grant overwrites at payment time).
--  - Update the ai_conv_10 seed description to the new 1-month term copy.
--  - grant_ai_addon_purchase: pending -> paid sets paid_at = now() and
--    expires_at = now() + interval '1 month'; drops the old expires_at
--    guard so delayed 3DS/PSE payments across a month boundary still
--    grant. Replays stay idempotent (paid rows are untouched).
--  - claim_ai_reply_quota: pack eligibility is status = 'paid' AND
--    expires_at > now() AND remaining > 0 (no longer tied to period =
--    v_period). FIFO order by expires_at, paid_at, id. Plan quota still
--    consumed first; usage rows remain per UTC period.
--  - release_ai_reply_quota: refunds +1 only if the pack is still paid
--    and unexpired (regardless of purchase period); expired packs are
--    never refunded and double release remains a no-op.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

-- ============================================================
-- 1. Catalog copy + default expiry placeholder
-- ============================================================
UPDATE ai_addon_packs
SET description = '10 conversaciones adicionales con IA, válidas por 1 mes desde la fecha de compra.'
WHERE id = 'ai_conv_10'
  AND description = '10 conversaciones adicionales con IA, válidas hasta el final del mes calendario en curso.';

ALTER TABLE ai_addon_purchases
  ALTER COLUMN expires_at SET DEFAULT (now() + interval '1 month');

-- ============================================================
-- 2. Backfill existing paid packs to paid_at/created_at + 1 month
-- ============================================================
UPDATE ai_addon_purchases
SET expires_at = COALESCE(paid_at, created_at) + interval '1 month'
WHERE status = 'paid'
  AND expires_at IS DISTINCT FROM (COALESCE(paid_at, created_at) + interval '1 month');

-- ============================================================
-- 3. Claim atómico de cuota IA (plan primero, luego packs FIFO)
--
-- Eligibility is based on status/expiry/remaining, not on the purchase
-- calendar period (migration 110).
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
      -- Plan quota exhausted: consume the oldest eligible paid pack.
      -- Eligibility is independent of the purchase calendar period: a
      -- pack bought late in a month stays valid into the next month
      -- until expires_at (paid_at + 1 month) passes. Double belt:
      -- status paid + expires_at > now() + remaining > 0.
      SELECT p.id INTO v_pack_id
      FROM ai_addon_purchases p
      WHERE p.account_id = p_account_id
        AND p.status = 'paid'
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
-- 4. Release compensatorio con reembolso de pack (no expired refunds)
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
  -- still-paid, still-unexpired pack (once per deleted row). Expired
  -- packs are never refunded.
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
-- 5. Grant idempotente de compra (webhook / checkout aprobado)
-- Starts the 1-month term at payment time (paid_at = now()).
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
      expires_at = now() + interval '1 month',
      gateway_transaction_id = p_gateway_transaction_id,
      failure_code = NULL
  WHERE id = p_purchase_id
    AND account_id = p_account_id
    AND status = 'pending';

  -- Idempotent: replay / already-paid returns false without duplicating
  -- remaining. Delayed payments (3DS/PSE across a month boundary) still
  -- grant even if the pending placeholder expiry passed; the 1-month
  -- term starts at payment time (paid_at = now()).
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.grant_ai_addon_purchase(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.grant_ai_addon_purchase(uuid, uuid, text)
  TO service_role;
