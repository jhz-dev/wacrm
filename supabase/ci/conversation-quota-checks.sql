-- Functional and cross-tenant checks for conversation quota / migration 109.
-- Runs inside a transaction and rolls back: no fixture persists.
-- Invoke with:
--   supabase db query --local --file supabase/ci/conversation-quota-checks.sql
BEGIN;

-- Temporary low limit for the check transaction only (rolled back).
UPDATE plans SET max_conversations_mo = 2 WHERE id = 'free';

INSERT INTO auth.users (id, email) VALUES
  ('a9000000-0000-4000-8000-000000000001', 'quota-a@ci.test'),
  ('b9000000-0000-4000-8000-000000000002', 'quota-b@ci.test');

DO $$
DECLARE
  v_a UUID;
  v_b UUID;
BEGIN
  SELECT account_id INTO v_a FROM profiles
  WHERE user_id = 'a9000000-0000-4000-8000-000000000001';
  SELECT account_id INTO v_b FROM profiles
  WHERE user_id = 'b9000000-0000-4000-8000-000000000002';
  IF v_a IS NULL OR v_b IS NULL THEN
    RAISE EXCEPTION 'signup trigger did not create the quota accounts';
  END IF;

  INSERT INTO subscriptions (
    account_id, plan_id, status, current_period_start, current_period_end
  ) VALUES
    (v_a, 'free', 'active', now(), now() + interval '1 month'),
    (v_b, 'free', 'active', now(), now() + interval '1 month');

  INSERT INTO contacts (id, user_id, account_id, phone) VALUES
    ('a9100000-0000-4000-8000-00000000000a', 'a9000000-0000-4000-8000-000000000001', v_a, '15559000001'),
    ('a9100000-0000-4000-8000-00000000000c', 'a9000000-0000-4000-8000-000000000001', v_a, '15559000003'),
    ('a9100000-0000-4000-8000-00000000000d', 'a9000000-0000-4000-8000-000000000001', v_a, '15559000004'),
    ('a9100000-0000-4000-8000-00000000000b', 'b9000000-0000-4000-8000-000000000002', v_b, '15559000002');

  INSERT INTO conversations (id, user_id, account_id, contact_id) VALUES
    ('a9200000-0000-4000-8000-00000000000a', 'a9000000-0000-4000-8000-000000000001', v_a, 'a9100000-0000-4000-8000-00000000000a'),
    ('a9200000-0000-4000-8000-00000000000b', 'a9000000-0000-4000-8000-000000000001', v_a, 'a9100000-0000-4000-8000-00000000000c'),
    ('a9200000-0000-4000-8000-00000000000c', 'a9000000-0000-4000-8000-000000000001', v_a, 'a9100000-0000-4000-8000-00000000000d'),
    ('a9200000-0000-4000-8000-00000000000d', 'b9000000-0000-4000-8000-000000000002', v_b, 'a9100000-0000-4000-8000-00000000000b');

  PERFORM set_config('ci.quota_a', v_a::text, true);
  PERFORM set_config('ci.quota_b', v_b::text, true);
END;
$$;

SET LOCAL ROLE service_role;

DO $$
DECLARE
  v_a UUID := current_setting('ci.quota_a')::uuid;
  v_b UUID := current_setting('ci.quota_b')::uuid;
  v_r RECORD;
  v_notifs INTEGER;
  v_body TEXT;
  v_title TEXT;
BEGIN
  -- 1) First inbound: conv A1 counts (#1, within quota).
  SELECT * INTO v_r FROM public.record_inbound_conversation_usage(
    v_a, 'a9200000-0000-4000-8000-00000000000a'
  );
  IF NOT v_r.conversation_found OR NOT v_r.recorded OR v_r.used <> 1
     OR NOT v_r.within_quota OR v_r.quota_exhausted THEN
    RAISE EXCEPTION 'unexpected first inbound result: %', row_to_json(v_r);
  END IF;

  -- 2) Replay same conversation: no double count, no new notification.
  SELECT * INTO v_r FROM public.record_inbound_conversation_usage(
    v_a, 'a9200000-0000-4000-8000-00000000000a'
  );
  IF v_r.recorded OR v_r.used <> 1 OR NOT v_r.within_quota THEN
    RAISE EXCEPTION 'replay changed counters: %', row_to_json(v_r);
  END IF;

  -- 3) Second distinct conversation: reaches the limit (still within).
  SELECT * INTO v_r FROM public.record_inbound_conversation_usage(
    v_a, 'a9200000-0000-4000-8000-00000000000b'
  );
  IF NOT v_r.recorded OR v_r.used <> 2 OR NOT v_r.within_quota
     OR NOT v_r.quota_exhausted OR NOT v_r.newly_exhausted THEN
    RAISE EXCEPTION 'unexpected second inbound result: %', row_to_json(v_r);
  END IF;

  -- 4) Third distinct conversation: blocked (within_quota=false), stored,
  --    first blocked conversation emits the notification once; replaying
  --    it in the same period does not duplicate the notification.
  SELECT * INTO v_r FROM public.record_inbound_conversation_usage(
    v_a, 'a9200000-0000-4000-8000-00000000000c'
  );
  IF NOT v_r.recorded OR v_r.used <> 3 OR v_r.within_quota
     OR NOT v_r.quota_exhausted OR NOT v_r.notified THEN
    RAISE EXCEPTION 'unexpected third inbound result: %', row_to_json(v_r);
  END IF;

  SELECT * INTO v_r FROM public.record_inbound_conversation_usage(
    v_a, 'a9200000-0000-4000-8000-00000000000c'
  );
  IF v_r.recorded OR v_r.used <> 3 OR v_r.within_quota OR v_r.notified THEN
    RAISE EXCEPTION 'unexpected blocked replay result: %', row_to_json(v_r);
  END IF;

  SELECT count(*) INTO v_notifs FROM notifications n
  WHERE n.account_id = v_a AND n.type = 'conversation_quota_exhausted';
  IF v_notifs <> 1 THEN
    RAISE EXCEPTION 'expected exactly one quota notification, got %', v_notifs;
  END IF;

  SELECT title, body INTO v_title, v_body FROM notifications n
  WHERE n.account_id = v_a AND n.type = 'conversation_quota_exhausted';
  IF v_title <> 'Conversation limit reached' THEN
    RAISE EXCEPTION 'unexpected notification title: %', v_title;
  END IF;
  IF v_body NOT LIKE '%You can still receive messages%'
     OR v_body NOT LIKE '%Conversations already counted this month keep working.%' THEN
    RAISE EXCEPTION 'notification body still old copy: %', v_body;
  END IF;

  -- 5) Cross-tenant call: B cannot touch A's conversation and writes nothing.
  SELECT * INTO v_r FROM public.record_inbound_conversation_usage(
    v_b, 'a9200000-0000-4000-8000-00000000000a'
  );
  IF v_r.conversation_found OR v_r.recorded OR v_r.used <> 0 THEN
    RAISE EXCEPTION 'cross-tenant call was not rejected: %', row_to_json(v_r);
  END IF;

  SELECT count(*) INTO v_notifs FROM conversation_quota_usage u
  WHERE u.account_id = v_b;
  IF v_notifs <> 0 THEN
    RAISE EXCEPTION 'cross-tenant call wrote quota rows for B: %', v_notifs;
  END IF;
END;
$$;

RESET ROLE;

-- 6) Upgrade mid-period: blocked conversation promotes on the next RPC
--    without incrementing the counter.
UPDATE subscriptions SET plan_id = 'business' WHERE account_id = current_setting('ci.quota_a')::uuid;

SET LOCAL ROLE service_role;

DO $$
DECLARE
  v_a UUID := current_setting('ci.quota_a')::uuid;
  v_r RECORD;
BEGIN
  SELECT * INTO v_r FROM public.record_inbound_conversation_usage(
    v_a, 'a9200000-0000-4000-8000-00000000000c'
  );
  IF v_r.recorded OR v_r.used <> 3 OR NOT v_r.within_quota
     OR v_r.quota_exhausted OR v_r.quota_limit IS NOT NULL THEN
    RAISE EXCEPTION 'upgrade did not promote blocked row: %', row_to_json(v_r);
  END IF;

  IF has_function_privilege('anon', 'public.record_inbound_conversation_usage(uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.record_inbound_conversation_usage(uuid,uuid)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.record_inbound_conversation_usage(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'record_inbound_conversation_usage grants are wrong';
  END IF;
END;
$$;

RESET ROLE;

ROLLBACK;
