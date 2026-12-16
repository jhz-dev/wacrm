-- ============================================================
-- 093_conversation_quota_metric.sql — métrica mensual de
-- conversaciones (inbound de cliente no-reacción) + cuota por plan
--
-- Expand-only / aditiva (idempotente):
--  - `conversation_quota_usage`: una fila por (cuenta, conversación,
--    período mensual UTC) que registra si la conversación quedó dentro
--    de la cuota del plan (`within_quota`). RLS SELECT-only para
--    miembros de la cuenta; escritura solo service_role.
--  - Backfill del mes UTC en curso desde `messages` (conversaciones
--    distintas con al menos un mensaje entrante de cliente no-reacción)
--    y recálculo de `usage_counters.conversations` solo para el período
--    actual. Los históricos de otros períodos no se tocan.
--  - `record_inbound_conversation_usage(p_account_id, p_conversation_id)`:
--    RPC atómica e idempotente por período. Lock de la conversación
--    (verifica tenencia) y del contador de cuenta/período; cuenta la
--    conversación la primera vez en el mes; promueve conversaciones
--    bloqueadas si un upgrade del plan deja cupo; devuelve estado
--    estructurado para que el webhook decida si la IA puede responder.
--    Al agotarse el cupo notifica una vez por cuenta/período a
--    owner/admins (fallback `accounts.owner_user_id`) con el tipo
--    `conversation_quota_exhausted`.
--  - `notifications.type` suma `conversation_quota_exhausted`
--    preservando todos los tipos previos.
--  - `redeem_invitation` amplía su data-guard con la tabla nueva.
--
-- Deploy order: aplicar esta migración ANTES del código que llama la
-- RPC (si falta, el mensaje se guarda y la IA falla cerrada por ese
-- inbound).
--
-- Idempotente — safe to run multiple times.
-- ============================================================

-- ============================================================
-- 1. Notificación de cuota de conversaciones agotada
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
    'ai_quota_exhausted',
    'conversation_quota_exhausted'
  ));

-- ============================================================
-- 2. Conversaciones contadas por período mensual UTC
-- ============================================================
CREATE TABLE IF NOT EXISTS conversation_quota_usage (
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  period           date NOT NULL,
  first_inbound_at timestamptz NOT NULL DEFAULT now(),
  within_quota     boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, conversation_id, period)
);

CREATE INDEX IF NOT EXISTS idx_conversation_quota_usage_account_period
  ON conversation_quota_usage (account_id, period);

ALTER TABLE conversation_quota_usage ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS conversation_quota_usage_select ON conversation_quota_usage;
CREATE POLICY conversation_quota_usage_select ON conversation_quota_usage FOR SELECT
  USING (is_account_member(account_id));

REVOKE ALL ON TABLE conversation_quota_usage FROM anon, authenticated;
GRANT SELECT ON TABLE conversation_quota_usage TO authenticated;
GRANT ALL ON TABLE conversation_quota_usage TO service_role;

-- ============================================================
-- 3. Backfill del mes UTC en curso
-- ============================================================
WITH current_month AS (
  SELECT date_trunc('month', now())::date AS period
),
inbound AS (
  SELECT
    c.account_id,
    m.conversation_id,
    min(m.created_at) AS first_inbound_at
  FROM messages m
  JOIN conversations c
    ON c.id = m.conversation_id
  WHERE m.sender_type = 'customer'
    AND COALESCE(m.content_type, '') <> 'reaction'
    AND m.created_at >= date_trunc('month', now())
    AND m.created_at < date_trunc('month', now()) + interval '1 month'
  GROUP BY c.account_id, m.conversation_id
),
with_plan AS (
  SELECT
    i.account_id,
    i.conversation_id,
    i.first_inbound_at,
    (
      SELECT p.max_conversations_mo
      FROM subscriptions s
      JOIN plans p ON p.id = s.plan_id
      WHERE s.account_id = i.account_id
        AND s.status IN ('trialing', 'active', 'past_due')
      ORDER BY (s.status = 'active') DESC, s.current_period_end DESC
      LIMIT 1
    ) AS plan_limit
  FROM inbound i
),
ranked AS (
  SELECT
    w.account_id,
    w.conversation_id,
    w.first_inbound_at,
    w.plan_limit,
    row_number() OVER (
      PARTITION BY w.account_id
      ORDER BY w.first_inbound_at, w.conversation_id
    ) AS rn
  FROM with_plan w
)
INSERT INTO conversation_quota_usage (
  account_id,
  conversation_id,
  period,
  first_inbound_at,
  within_quota
)
SELECT
  r.account_id,
  r.conversation_id,
  cm.period,
  r.first_inbound_at,
  (r.plan_limit IS NULL OR r.rn <= r.plan_limit)
FROM ranked r
CROSS JOIN current_month cm
ON CONFLICT (account_id, conversation_id, period) DO NOTHING;

-- Recalcular SOLO el contador de conversaciones del período actual.
DELETE FROM usage_counters
WHERE period = date_trunc('month', now())::date
  AND metric = 'conversations';

INSERT INTO usage_counters (account_id, period, metric, used)
SELECT
  u.account_id,
  date_trunc('month', now())::date,
  'conversations',
  count(*)::integer
FROM conversation_quota_usage u
WHERE u.period = date_trunc('month', now())::date
GROUP BY u.account_id;

-- ============================================================
-- 4. RPC atómica: registrar inbound de cliente del período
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
          'Conversation quota reached',
          'Your plan''s monthly conversation limit was reached. New conversations will not receive AI auto-replies until next month; your inbox keeps working.'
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
              'Conversation quota reached',
              'Your plan''s monthly conversation limit was reached. New conversations will not receive AI auto-replies until next month; your inbox keeps working.'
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

-- ============================================================
-- 5. redeem_invitation — data-guard amplía con la tabla nueva
--
-- Redeclared verbatim from 089, adding the extra UNION ALL check for
-- conversation_quota_usage (usage rows are account domain data).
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
