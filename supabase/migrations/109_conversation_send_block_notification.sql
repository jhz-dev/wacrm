-- ============================================================
-- 109_conversation_send_block_notification.sql — updated stored copy
-- for the conversation_quota_exhausted notification (over-limit send
-- block, change conversation-overlimit-block)
--
-- Expand-only / idempotent: ONLY CREATE OR REPLACE of
-- record_inbound_conversation_usage. Preserves SECURITY DEFINER,
-- search_path=public, tenancy/counter locks, within_quota logic,
-- upgrade promotion, per-account/per-period notification dedupe,
-- owner fallback and service_role-only grants. No table, column, RLS
-- or backfill changes.
--
-- Stored notification copy is the English fallback; the UI localizes
-- by type (notificationText) in es/en/pt/ko.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

CREATE OR REPLACE FUNCTION public.record_inbound_conversation_usage(
  p_account_id      uuid,
  p_conversation_id uuid
)
RETURNS TABLE (
  conversation_found boolean,
  recorded           boolean,
  period             date,
  used               integer,
  quota_limit        integer,
  within_quota       boolean,
  quota_exhausted    boolean,
  newly_exhausted    boolean,
  notified           boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_period         date := date_trunc('month', now())::date;
  v_limit          integer;
  v_used           integer := 0;
  v_new_used       integer := 0;
  v_within         boolean := false;
  v_existing       boolean := false;
  v_existing_within boolean;
  v_within_count   integer := 0;
  v_quota_exhausted boolean := false;
  v_newly_exhausted boolean := false;
  v_notified       boolean := false;
  v_recipients     integer := 0;
  v_owner          uuid;
BEGIN
  -- Lock the conversation row and verify tenancy: a conversation from
  -- another account is simply not found and nothing is written
  -- (cross-tenant fail-closed).
  PERFORM 1
  FROM conversations c
  WHERE c.id = p_conversation_id
    AND c.account_id = p_account_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT
      false, false, v_period,
      0, NULL::integer, false,
      false, false, false;
    RETURN;
  END IF;

  -- Live plan's conversation limit (same criteria as
  -- getCurrentSubscription). No live subscription → NULL = unlimited.
  SELECT p.max_conversations_mo
    INTO v_limit
  FROM subscriptions s
  JOIN plans p ON p.id = s.plan_id
  WHERE s.account_id = p_account_id
    AND s.status IN ('trialing', 'active', 'past_due')
  ORDER BY (s.status = 'active') DESC, s.current_period_end DESC
  LIMIT 1;

  -- Serialize every inbound for this account/period on the
  -- conversations counter row (upsert-then-lock). Lock order is
  -- conversation → counter, so concurrent calls on different
  -- conversations cannot overshoot the limit or deadlock.
  INSERT INTO usage_counters (account_id, period, metric, used)
  VALUES (p_account_id, v_period, 'conversations', 0)
  ON CONFLICT (account_id, period, metric) DO NOTHING;

  SELECT uc.used INTO v_used
  FROM usage_counters uc
  WHERE uc.account_id = p_account_id
    AND uc.period = v_period
    AND uc.metric = 'conversations'
  FOR UPDATE;

  -- Check the conversation's row for this period.
  SELECT u.within_quota INTO v_existing_within
  FROM conversation_quota_usage u
  WHERE u.account_id = p_account_id
    AND u.conversation_id = p_conversation_id
    AND u.period = v_period
  FOR UPDATE;

  v_existing := FOUND;

  IF v_existing THEN
    -- Already counted this period: never increment the counter. A
    -- blocked row is promoted when an upgrade leaves unlimited/free
    -- slots (mid-period upgrade), otherwise it stays blocked.
    v_new_used := v_used;
    v_within := COALESCE(v_existing_within, false);

    IF NOT v_within THEN
      SELECT count(*)::integer INTO v_within_count
      FROM conversation_quota_usage u
      WHERE u.account_id = p_account_id
        AND u.period = v_period
        AND u.within_quota;

      IF v_limit IS NULL OR v_within_count < v_limit THEN
        UPDATE conversation_quota_usage
        SET within_quota = true
        WHERE account_id = p_account_id
          AND conversation_id = p_conversation_id
          AND period = v_period;

        v_within := true;
      END IF;
    END IF;
  ELSE
    -- First inbound of this conversation in the period.
    v_within := (v_limit IS NULL OR v_used < v_limit);

    INSERT INTO conversation_quota_usage (
      account_id,
      conversation_id,
      period,
      within_quota
    )
    VALUES (
      p_account_id,
      p_conversation_id,
      v_period,
      v_within
    );

    UPDATE usage_counters
    SET used = used + 1
    WHERE account_id = p_account_id
      AND period = v_period
      AND metric = 'conversations';

    v_new_used := v_used + 1;
  END IF;

  v_quota_exhausted := (v_limit IS NOT NULL AND v_new_used >= v_limit);
  v_newly_exhausted := (
    NOT v_existing
    AND v_limit IS NOT NULL
    AND v_used < v_limit
    AND v_new_used >= v_limit
  );

  -- Notify owners/admins once per account/period at the first blocked
  -- over-limit conversation. The counter lock above serializes
  -- concurrent webhooks, so only one call can insert the notification.
  -- Notification failure must not break the RPC return.
  IF v_limit IS NOT NULL AND NOT v_within THEN
    IF NOT EXISTS (
      SELECT 1 FROM notifications n
      WHERE n.account_id = p_account_id
        AND n.type = 'conversation_quota_exhausted'
        AND n.created_at >= date_trunc('month', now())
        AND n.created_at < date_trunc('month', now()) + interval '1 month'
    ) THEN
      BEGIN
        INSERT INTO notifications (account_id, user_id, type, title, body)
        SELECT
          p_account_id,
          pr.user_id,
          'conversation_quota_exhausted',
          'Conversation limit reached',
          'Your plan''s monthly WhatsApp conversation limit was reached. You can still receive messages, but you can''t reply from Chatteo to new conversations until you upgrade or the next monthly reset. Conversations already counted this month keep working.'
        FROM profiles pr
        WHERE pr.account_id = p_account_id
          AND pr.account_role IN ('owner', 'admin');

        GET DIAGNOSTICS v_recipients = ROW_COUNT;

        IF v_recipients = 0 THEN
          SELECT a.owner_user_id INTO v_owner
          FROM accounts a
          WHERE a.id = p_account_id;

          IF v_owner IS NOT NULL THEN
            INSERT INTO notifications (account_id, user_id, type, title, body)
            VALUES (
              p_account_id,
              v_owner,
              'conversation_quota_exhausted',
              'Conversation limit reached',
              'Your plan''s monthly WhatsApp conversation limit was reached. You can still receive messages, but you can''t reply from Chatteo to new conversations until you upgrade or the next monthly reset. Conversations already counted this month keep working.'
            );
            GET DIAGNOSTICS v_recipients = ROW_COUNT;
          END IF;
        END IF;

        v_notified := v_recipients > 0;
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'record_inbound_conversation_usage notification failed for account %: %',
          p_account_id, SQLERRM;
        v_notified := false;
      END;
    END IF;
  END IF;

  RETURN QUERY SELECT
    true,
    NOT v_existing,
    v_period,
    v_new_used,
    v_limit,
    v_within,
    v_quota_exhausted,
    v_newly_exhausted,
    v_notified;
END;
$$;

REVOKE ALL ON FUNCTION public.record_inbound_conversation_usage(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_inbound_conversation_usage(uuid, uuid)
  TO service_role;
