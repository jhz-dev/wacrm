-- Functional checks for migrations 094 + 110 (AI add-on packs, 1-month term).
-- Runs inside a transaction and rolls back: no fixture persists.
-- Invoke with:
--   docker exec -i "$(docker ps --filter name=supabase_db_ --format '{{.Names}}' | head -n1)" \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/ci/ai-addon-packs-checks.sql
BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-0000000000a1', 'addon-a@ci.test'),
  ('b0000000-0000-4000-8000-0000000000b1', 'addon-b@ci.test');

DO $$
DECLARE
  v_a UUID;
  v_b UUID;
BEGIN
  SELECT account_id INTO v_a FROM profiles
  WHERE user_id = 'a0000000-0000-4000-8000-0000000000a1';
  SELECT account_id INTO v_b FROM profiles
  WHERE user_id = 'b0000000-0000-4000-8000-0000000000b1';
  IF v_a IS NULL OR v_b IS NULL THEN
    RAISE EXCEPTION 'signup trigger did not create the two accounts';
  END IF;
  PERFORM set_config('ci.addon_a', v_a::text, true);
  PERFORM set_config('ci.addon_b', v_b::text, true);
END;
$$;

DO $$
DECLARE
  v_a UUID := current_setting('ci.addon_a')::uuid;
  v_b UUID := current_setting('ci.addon_b')::uuid;
  v_period DATE := date_trunc('month', now())::date;
  v_prev DATE := (date_trunc('month', now()) - interval '1 month')::date;
  v_next TIMESTAMPTZ := date_trunc('month', now()) + interval '1 month';
  v_paid TIMESTAMPTZ;
  v_exp TIMESTAMPTZ;
  c_user_a UUID := 'a0000000-0000-4000-8000-0000000000a1';
  c_user_b UUID := 'b0000000-0000-4000-8000-0000000000b1';
  c_pur1 UUID := 'e0000000-0000-4000-8000-0000000000a1';
  c_pur2 UUID := 'e0000000-0000-4000-8000-0000000000a2';
  c_pur_expired UUID := 'e0000000-0000-4000-8000-0000000000a3';
  c_pur_b UUID := 'e0000000-0000-4000-8000-0000000000b1';
  v_result RECORD;
  v_ok BOOLEAN;
BEGIN
  -- Plan de prueba: 2 conversaciones IA/mes, sin tope de mensajes, 10/conversación.
  UPDATE plans
  SET ai_conversations_mo = 2,
      ai_messages_mo = NULL,
      ai_max_per_conversation = 10
  WHERE id = 'starter';

  INSERT INTO subscriptions (account_id, plan_id, status, trial_ends_at, current_period_end)
  SELECT v_a, 'starter', 'active', NULL, now() + interval '20 days'
  WHERE NOT EXISTS (SELECT 1 FROM subscriptions WHERE account_id = v_a);
  INSERT INTO subscriptions (account_id, plan_id, status, trial_ends_at, current_period_end)
  SELECT v_b, 'starter', 'active', NULL, now() + interval '20 days'
  WHERE NOT EXISTS (SELECT 1 FROM subscriptions WHERE account_id = v_b);
  UPDATE subscriptions
  SET plan_id = 'starter', status = 'active', trial_ends_at = NULL,
      current_period_end = now() + interval '20 days'
  WHERE account_id IN (v_a, v_b);

  -- Catálogo inactivo adicional para probar la policy SELECT (solo activos).
  INSERT INTO ai_addon_packs (id, name, metric, quantity, price_cop, is_active, sort_order)
  VALUES ('ai_conv_old', 'Pack viejo', 'ai_conversations', 5, 10000, false, 99);

  INSERT INTO contacts (id, user_id, account_id, phone) VALUES
    ('c0000000-0000-4000-8000-0000000000a1', c_user_a, v_a, '15550001001'),
    ('c0000000-0000-4000-8000-0000000000a2', c_user_a, v_a, '15550001002'),
    ('c0000000-0000-4000-8000-0000000000a3', c_user_a, v_a, '15550001003'),
    ('c0000000-0000-4000-8000-0000000000a4', c_user_a, v_a, '15550001004'),
    ('c0000000-0000-4000-8000-0000000000a5', c_user_a, v_a, '15550001005'),
    ('c0000000-0000-4000-8000-0000000000a6', c_user_a, v_a, '15550001006'),
    ('c0000000-0000-4000-8000-0000000000b1', c_user_b, v_b, '15550002001'),
    ('c0000000-0000-4000-8000-0000000000b2', c_user_b, v_b, '15550002002'),
    ('c0000000-0000-4000-8000-0000000000b3', c_user_b, v_b, '15550002003');
  INSERT INTO conversations (id, user_id, account_id, contact_id) VALUES
    ('d0000000-0000-4000-8000-0000000000a1', c_user_a, v_a, 'c0000000-0000-4000-8000-0000000000a1'),
    ('d0000000-0000-4000-8000-0000000000a2', c_user_a, v_a, 'c0000000-0000-4000-8000-0000000000a2'),
    ('d0000000-0000-4000-8000-0000000000a3', c_user_a, v_a, 'c0000000-0000-4000-8000-0000000000a3'),
    ('d0000000-0000-4000-8000-0000000000a4', c_user_a, v_a, 'c0000000-0000-4000-8000-0000000000a4'),
    ('d0000000-0000-4000-8000-0000000000a5', c_user_a, v_a, 'c0000000-0000-4000-8000-0000000000a5'),
    ('d0000000-0000-4000-8000-0000000000a6', c_user_a, v_a, 'c0000000-0000-4000-8000-0000000000a6'),
    ('d0000000-0000-4000-8000-0000000000b1', c_user_b, v_b, 'c0000000-0000-4000-8000-0000000000b1'),
    ('d0000000-0000-4000-8000-0000000000b2', c_user_b, v_b, 'c0000000-0000-4000-8000-0000000000b2'),
    ('d0000000-0000-4000-8000-0000000000b3', c_user_b, v_b, 'c0000000-0000-4000-8000-0000000000b3');

  -- 1) grant idempotente pending → paid: starts 1-month term from
  --    payment time, ignoring a stale/expired pending placeholder
  --    (simulates delayed 3DS/PSE across a month boundary). Purchased in
  --    the previous month to verify claim next month consumes it.
  INSERT INTO ai_addon_purchases (
    id, account_id, pack_id, quantity, amount_cop, period, expires_at,
    status, remaining, gateway_reference, session_expires_at
  ) VALUES (
    c_pur1, v_a, 'ai_conv_10', 10, 30000, v_prev, now() - interval '1 day',
    'pending', 0, 'ADD-' || c_pur1::text, now() + interval '1 hour'
  );
  IF public.grant_ai_addon_purchase(c_pur1, v_a, 'txn-p1') IS NOT TRUE THEN
    RAISE EXCEPTION 'grant_ai_addon_purchase did not grant pending purchase';
  END IF;
  SELECT paid_at, expires_at INTO v_paid, v_exp
  FROM ai_addon_purchases WHERE id = c_pur1;
  IF v_paid IS NULL OR v_exp <> v_paid + interval '1 month' THEN
    RAISE EXCEPTION 'grant expiry must be paid_at + 1 month (paid %, exp %)', v_paid, v_exp;
  END IF;
  IF v_exp <= now() THEN
    RAISE EXCEPTION 'grant expiry must be in the future: %', v_exp;
  END IF;
  IF public.grant_ai_addon_purchase(c_pur1, v_a, 'txn-p1') IS NOT FALSE THEN
    RAISE EXCEPTION 'grant_ai_addon_purchase was not idempotent on replay';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ai_addon_purchases
    WHERE id = c_pur1 AND status = 'paid' AND remaining = 10
      AND paid_at = v_paid AND expires_at = v_exp
      AND gateway_transaction_id = 'txn-p1'
  ) THEN
    RAISE EXCEPTION 'grant did not persist paid/remaining/paid_at/expires_at or replay changed them';
  END IF;

  -- Cross-tenant grant: cuenta ajena no puede grantear; el dueño sí.
  INSERT INTO ai_addon_purchases (
    id, account_id, pack_id, quantity, amount_cop, period, expires_at,
    status, remaining, gateway_reference, session_expires_at
  ) VALUES (
    c_pur_b, v_b, 'ai_conv_10', 10, 30000, v_period, v_next,
    'pending', 0, 'ADD-' || c_pur_b::text, now() + interval '1 hour'
  );
  IF public.grant_ai_addon_purchase(c_pur_b, v_a, 'txn-x') IS NOT FALSE THEN
    RAISE EXCEPTION 'grant with a foreign account_id must return false';
  END IF;
  IF public.grant_ai_addon_purchase(c_pur_b, v_b, 'txn-pb') IS NOT TRUE THEN
    RAISE EXCEPTION 'grant by owner account failed';
  END IF;

  -- 2) Consumo plan primero (2) y pausa por cuota al agotarse sin packs.
  UPDATE ai_addon_purchases SET remaining = 0 WHERE id = c_pur1;
  SELECT * INTO v_result FROM public.claim_ai_reply_quota(v_a, 'd0000000-0000-4000-8000-0000000000a1');
  IF NOT v_result.allowed OR v_result.reason <> 'allowed' THEN
    RAISE EXCEPTION 'first plan claim should be allowed: %', row_to_json(v_result);
  END IF;
  IF (SELECT source FROM ai_conversation_usage
      WHERE account_id = v_a AND conversation_id = 'd0000000-0000-4000-8000-0000000000a1'
        AND period = v_period) <> 'plan' THEN
    RAISE EXCEPTION 'first conversation should be source=plan';
  END IF;

  SELECT * INTO v_result FROM public.claim_ai_reply_quota(v_a, 'd0000000-0000-4000-8000-0000000000a2');
  IF NOT v_result.allowed OR v_result.conversations_used <> 2 THEN
    RAISE EXCEPTION 'second plan claim should be allowed with used=2: %', row_to_json(v_result);
  END IF;

  SELECT * INTO v_result FROM public.claim_ai_reply_quota(v_a, 'd0000000-0000-4000-8000-0000000000a3');
  IF v_result.allowed OR v_result.reason <> 'conversations_limit' THEN
    RAISE EXCEPTION 'third claim without pack balance should deny conversations_limit: %', row_to_json(v_result);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM conversations
    WHERE id = 'd0000000-0000-4000-8000-0000000000a3'
      AND ai_autoreply_disabled = true
      AND ai_disable_reason = 'quota'
      AND ai_quota_paused_period = v_period
  ) THEN
    RAISE EXCEPTION 'quota denial should mark conversation paused for current period';
  END IF;

  -- 3) Pausa quota del período actual se re-evalúa y un pack la desbloquea.
  UPDATE ai_addon_purchases SET remaining = 1 WHERE id = c_pur1;
  SELECT * INTO v_result FROM public.claim_ai_reply_quota(v_a, 'd0000000-0000-4000-8000-0000000000a3');
  IF NOT v_result.allowed THEN
    RAISE EXCEPTION 'paused conversation should recover with pack available: %', row_to_json(v_result);
  END IF;
  IF (SELECT source FROM ai_conversation_usage
      WHERE account_id = v_a AND conversation_id = 'd0000000-0000-4000-8000-0000000000a3'
        AND period = v_period) <> 'pack' THEN
    RAISE EXCEPTION 'pack consumption should set source=pack';
  END IF;
  IF (SELECT pack_purchase_id FROM ai_conversation_usage
      WHERE account_id = v_a AND conversation_id = 'd0000000-0000-4000-8000-0000000000a3'
        AND period = v_period) <> c_pur1 THEN
    RAISE EXCEPTION 'pack consumption should reference pack_purchase_id';
  END IF;
  IF (SELECT remaining FROM ai_addon_purchases WHERE id = c_pur1) <> 0 THEN
    RAISE EXCEPTION 'pack remaining should decrement to 0';
  END IF;
  IF EXISTS (
    SELECT 1 FROM conversations
    WHERE id = 'd0000000-0000-4000-8000-0000000000a3'
      AND (ai_autoreply_disabled OR ai_disable_reason IS NOT NULL OR ai_quota_paused_period IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'quota pause should be cleared when claim succeeds';
  END IF;

  -- 4) Release de conversación consumida por pack: borra fila y devuelve +1.
  IF public.release_ai_reply_quota(v_a, 'd0000000-0000-4000-8000-0000000000a3', true) IS NOT TRUE THEN
    RAISE EXCEPTION 'release of pack conversation should return true';
  END IF;
  IF EXISTS (
    SELECT 1 FROM ai_conversation_usage
    WHERE account_id = v_a AND conversation_id = 'd0000000-0000-4000-8000-0000000000a3'
  ) THEN
    RAISE EXCEPTION 'release should delete the period usage row';
  END IF;
  IF (SELECT remaining FROM ai_addon_purchases WHERE id = c_pur1) <> 1 THEN
    RAISE EXCEPTION 'release should refund +1 to pack remaining';
  END IF;
  IF public.release_ai_reply_quota(v_a, 'd0000000-0000-4000-8000-0000000000a3', true) IS NOT FALSE THEN
    RAISE EXCEPTION 'double release should be a no-op (false)';
  END IF;
  IF (SELECT remaining FROM ai_addon_purchases WHERE id = c_pur1) <> 1 THEN
    RAISE EXCEPTION 'double release must not refund twice';
  END IF;

  -- 5) FEFO/FIFO: expired pack is skipped; among valid packs (including
  --    one bought in a previous calendar period) the earliest expires_at
  --    wins, tie-broken by paid_at then id.
  INSERT INTO ai_addon_purchases (
    id, account_id, pack_id, quantity, amount_cop, period, expires_at,
    status, remaining, gateway_reference, paid_at
  ) VALUES (
    c_pur_expired, v_a, 'ai_conv_10', 10, 30000, v_period, now() - interval '1 hour',
    'paid', 5, 'ADD-' || c_pur_expired::text, now() - interval '3 hours'
  );
  INSERT INTO ai_addon_purchases (
    id, account_id, pack_id, quantity, amount_cop, period, expires_at,
    status, remaining, gateway_reference, paid_at
  ) VALUES (
    c_pur2, v_a, 'ai_conv_10', 10, 30000, v_period, now() + interval '30 days',
    'paid', 5, 'ADD-' || c_pur2::text, now() - interval '1 hour'
  );
  UPDATE ai_addon_purchases
  SET expires_at = now() + interval '25 days', paid_at = now() - interval '2 hours'
  WHERE id = c_pur1;

  SELECT * INTO v_result FROM public.claim_ai_reply_quota(v_a, 'd0000000-0000-4000-8000-0000000000a4');
  IF NOT v_result.allowed THEN
    RAISE EXCEPTION 'claim a4 should consume the oldest valid pack: %', row_to_json(v_result);
  END IF;
  IF (SELECT pack_purchase_id FROM ai_conversation_usage
      WHERE account_id = v_a AND conversation_id = 'd0000000-0000-4000-8000-0000000000a4'
        AND period = v_period) <> c_pur1 THEN
    RAISE EXCEPTION 'FIFO should consume pur1 (oldest valid, not expired)';
  END IF;
  IF (SELECT remaining FROM ai_addon_purchases WHERE id = c_pur_expired) <> 5 THEN
    RAISE EXCEPTION 'expired pack must not be consumed';
  END IF;
  IF (SELECT remaining FROM ai_addon_purchases WHERE id = c_pur1) <> 0 THEN
    RAISE EXCEPTION 'previous-period valid pack should be consumed first (FEFO)';
  END IF;

  SELECT * INTO v_result FROM public.claim_ai_reply_quota(v_a, 'd0000000-0000-4000-8000-0000000000a5');
  IF NOT v_result.allowed OR (SELECT pack_purchase_id FROM ai_conversation_usage
      WHERE account_id = v_a AND conversation_id = 'd0000000-0000-4000-8000-0000000000a5'
        AND period = v_period) <> c_pur2 THEN
    RAISE EXCEPTION 'second pack claim should consume pur2: %', row_to_json(v_result);
  END IF;
  IF (SELECT remaining FROM ai_addon_purchases WHERE id = c_pur2) <> 4 THEN
    RAISE EXCEPTION 'pur2 remaining should decrement 5→4';
  END IF;

  -- 6) Packs no bypassan conversation_limit ni messages_limit.
  UPDATE plans SET ai_max_per_conversation = 1 WHERE id = 'starter';
  SELECT * INTO v_result FROM public.claim_ai_reply_quota(v_a, 'd0000000-0000-4000-8000-0000000000a5');
  IF v_result.allowed OR v_result.reason <> 'conversation_limit' THEN
    RAISE EXCEPTION 'conversation_limit must not be bypassed by packs: %', row_to_json(v_result);
  END IF;
  IF (SELECT remaining FROM ai_addon_purchases WHERE id = c_pur2) <> 4 THEN
    RAISE EXCEPTION 'denied conversation_limit must not consume pack';
  END IF;

  UPDATE plans SET ai_max_per_conversation = 10, ai_messages_mo = 1 WHERE id = 'starter';
  SELECT * INTO v_result FROM public.claim_ai_reply_quota(v_a, 'd0000000-0000-4000-8000-0000000000a6');
  IF v_result.allowed OR v_result.reason <> 'messages_limit' THEN
    RAISE EXCEPTION 'messages_limit must not be bypassed by packs: %', row_to_json(v_result);
  END IF;
  IF (SELECT remaining FROM ai_addon_purchases WHERE id = c_pur2) <> 4 THEN
    RAISE EXCEPTION 'denied messages_limit must not consume pack';
  END IF;
  UPDATE plans SET ai_max_per_conversation = 10, ai_messages_mo = NULL WHERE id = 'starter';

  -- 7) Expiración: pack pagado pero vencido no se consume (cuenta B).
  UPDATE ai_addon_purchases
  SET expires_at = now() - interval '1 hour'
  WHERE id = c_pur_b;
  SELECT * INTO v_result FROM public.claim_ai_reply_quota(v_b, 'd0000000-0000-4000-8000-0000000000b1');
  IF NOT v_result.allowed THEN
    RAISE EXCEPTION 'B first plan claim should be allowed';
  END IF;
  SELECT * INTO v_result FROM public.claim_ai_reply_quota(v_b, 'd0000000-0000-4000-8000-0000000000b2');
  IF NOT v_result.allowed THEN
    RAISE EXCEPTION 'B second plan claim should be allowed';
  END IF;
  SELECT * INTO v_result FROM public.claim_ai_reply_quota(v_b, 'd0000000-0000-4000-8000-0000000000b3');
  IF v_result.allowed OR v_result.reason <> 'conversations_limit' THEN
    RAISE EXCEPTION 'expired pack must not allow a third B claim: %', row_to_json(v_result);
  END IF;
  IF (SELECT remaining FROM ai_addon_purchases WHERE id = c_pur_b) <> 10 THEN
    RAISE EXCEPTION 'expired pack remaining must stay 10';
  END IF;

  -- 8) Cross-tenant: claim/release de conversación ajena no muta nada.
  SELECT * INTO v_result FROM public.claim_ai_reply_quota(v_a, 'd0000000-0000-4000-8000-0000000000b1');
  IF v_result.allowed OR v_result.reason <> 'conversation_not_found' THEN
    RAISE EXCEPTION 'cross-tenant claim must return conversation_not_found: %', row_to_json(v_result);
  END IF;
  IF public.release_ai_reply_quota(v_a, 'd0000000-0000-4000-8000-0000000000b1', true) IS NOT FALSE THEN
    RAISE EXCEPTION 'cross-tenant release must return false';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ai_conversation_usage
    WHERE account_id = v_b AND conversation_id = 'd0000000-0000-4000-8000-0000000000b1'
      AND period = v_period
  ) THEN
    RAISE EXCEPTION 'cross-tenant release must not delete B usage row';
  END IF;

  -- Expired pack release: row is deleted but no refund is granted.
  SELECT * INTO v_result FROM public.claim_ai_reply_quota(v_a, 'd0000000-0000-4000-8000-0000000000a6');
  IF NOT v_result.allowed THEN
    RAISE EXCEPTION 'claim a6 should consume c_pur2 before expiry test: %', row_to_json(v_result);
  END IF;
  IF (SELECT remaining FROM ai_addon_purchases WHERE id = c_pur2) <> 3 THEN
    RAISE EXCEPTION 'c_pur2 should decrement 4 -> 3 on a6 claim';
  END IF;
  UPDATE ai_addon_purchases
  SET expires_at = now() - interval '1 hour'
  WHERE id = c_pur2;
  IF public.release_ai_reply_quota(v_a, 'd0000000-0000-4000-8000-0000000000a6', true) IS NOT TRUE THEN
    RAISE EXCEPTION 'release of expired-pack conversation should still return true';
  END IF;
  IF EXISTS (
    SELECT 1 FROM ai_conversation_usage
    WHERE account_id = v_a AND conversation_id = 'd0000000-0000-4000-8000-0000000000a6'
  ) THEN
    RAISE EXCEPTION 'release should delete a6 period usage row';
  END IF;
  IF (SELECT remaining FROM ai_addon_purchases WHERE id = c_pur2) <> 3 THEN
    RAISE EXCEPTION 'expired pack must not be refunded on release';
  END IF;
  IF public.release_ai_reply_quota(v_a, 'd0000000-0000-4000-8000-0000000000a6', true) IS NOT FALSE THEN
    RAISE EXCEPTION 'double release of a6 should be a no-op (false)';
  END IF;
  IF (SELECT remaining FROM ai_addon_purchases WHERE id = c_pur2) <> 3 THEN
    RAISE EXCEPTION 'double release must not refund expired pack';
  END IF;

  -- Release de conversación plan no toca el remaining de packs.
  IF public.release_ai_reply_quota(v_a, 'd0000000-0000-4000-8000-0000000000a1', true) IS NOT TRUE THEN
    RAISE EXCEPTION 'release of plan conversation should return true';
  END IF;
  IF (SELECT remaining FROM ai_addon_purchases WHERE id = c_pur2) <> 3 THEN
    RAISE EXCEPTION 'plan release must not refund any pack';
  END IF;
  -- RLS de ai_addon_purchases: A ve sus 3 compras y jamás la de B.
  IF (SELECT count(*) FROM ai_addon_purchases WHERE account_id = v_a) <> 3 THEN
    RAISE EXCEPTION 'expected 3 purchases for A';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ai_addon_purchases WHERE account_id = v_b) THEN
    RAISE EXCEPTION 'expected B purchase row for RLS test';
  END IF;
END;
$$;

-- RLS: miembro autenticado solo ve compras propias y packs activos; sin escritura.
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"a0000000-0000-4000-8000-0000000000a1","role":"authenticated"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_a UUID := current_setting('ci.addon_a')::uuid;
  v_b UUID := current_setting('ci.addon_b')::uuid;
  v_count INTEGER;
BEGIN
  SELECT count(*) INTO v_count FROM ai_addon_purchases;
  IF v_count <> 3 THEN
    RAISE EXCEPTION 'RLS: A should see 3 own purchases, saw %', v_count;
  END IF;
  IF EXISTS (SELECT 1 FROM ai_addon_purchases WHERE account_id = v_b) THEN
    RAISE EXCEPTION 'RLS: A can see B purchases';
  END IF;
  SELECT count(*) INTO v_count FROM ai_addon_packs;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'RLS: authenticated should only see 1 active pack, saw %', v_count;
  END IF;

  BEGIN
    UPDATE ai_addon_purchases SET remaining = 0 WHERE account_id = v_a;
    RAISE EXCEPTION 'RLS: authenticated updated ai_addon_purchases';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO ai_addon_purchases (
      account_id, pack_id, quantity, amount_cop, gateway_reference
    ) VALUES (v_a, 'ai_conv_10', 10, 30000, 'ADD-rls-test');
    RAISE EXCEPTION 'RLS: authenticated inserted ai_addon_purchases';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    DELETE FROM ai_addon_purchases WHERE account_id = v_a;
    RAISE EXCEPTION 'RLS: authenticated deleted ai_addon_purchases';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE ai_addon_packs SET price_cop = 1 WHERE id = 'ai_conv_10';
    RAISE EXCEPTION 'RLS: authenticated updated ai_addon_packs';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

RESET ROLE;

SELECT set_config(
  'request.jwt.claims',
  '{"sub":"b0000000-0000-4000-8000-0000000000b1","role":"authenticated"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_a UUID := current_setting('ci.addon_a')::uuid;
  v_count INTEGER;
BEGIN
  SELECT count(*) INTO v_count FROM ai_addon_purchases;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'RLS: B should see 1 own purchase, saw %', v_count;
  END IF;
  IF EXISTS (SELECT 1 FROM ai_addon_purchases WHERE account_id = v_a) THEN
    RAISE EXCEPTION 'RLS: B can see A purchases';
  END IF;
END;
$$;

RESET ROLE;

ROLLBACK;
