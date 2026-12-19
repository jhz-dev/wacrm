-- Functional checks for migration 116 (broadcasts paid module + quota).
-- Runs inside a transaction and rolls back: no fixture persists.
-- Invoke with psql, for example:
--   docker exec -i "$(docker ps --filter name=supabase_db_ --format '{{.Names}}' | head -n1)" \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/ci/broadcasts-module-checks.sql
BEGIN;

INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
  ('b4000000-0000-4000-8000-000000000001', 'br-free@ci.test', '{"plan":"free"}'::jsonb),
  ('b4000000-0000-4000-8000-000000000002', 'br-starter@ci.test', '{"plan":"starter"}'::jsonb),
  ('b4000000-0000-4000-8000-000000000003', 'br-pro@ci.test', '{"plan":"pro"}'::jsonb),
  ('b4000000-0000-4000-8000-000000000004', 'br-business@ci.test', '{"plan":"business"}'::jsonb),
  ('b4000000-0000-4000-8000-000000000005', 'br-expired@ci.test', '{"plan":"pro"}'::jsonb);

DO $$
DECLARE
  v_free UUID;
  v_starter UUID;
  v_pro UUID;
  v_business UUID;
  v_expired UUID;
BEGIN
  SELECT account_id INTO v_free FROM public.profiles WHERE user_id = 'b4000000-0000-4000-8000-000000000001';
  SELECT account_id INTO v_starter FROM public.profiles WHERE user_id = 'b4000000-0000-4000-8000-000000000002';
  SELECT account_id INTO v_pro FROM public.profiles WHERE user_id = 'b4000000-0000-4000-8000-000000000003';
  SELECT account_id INTO v_business FROM public.profiles WHERE user_id = 'b4000000-0000-4000-8000-000000000004';
  SELECT account_id INTO v_expired FROM public.profiles WHERE user_id = 'b4000000-0000-4000-8000-000000000005';
  IF v_free IS NULL OR v_starter IS NULL OR v_pro IS NULL
     OR v_business IS NULL OR v_expired IS NULL THEN
    RAISE EXCEPTION 'broadcasts module fixtures did not create accounts';
  END IF;

  -- Expired Pro trial loses module (same semantics as account_has_feature).
  UPDATE public.subscriptions
  SET trial_ends_at = now() - interval '1 hour'
  WHERE account_id = v_expired;

  PERFORM set_config('ci.br_free', v_free::text, true);
  PERFORM set_config('ci.br_starter', v_starter::text, true);
  PERFORM set_config('ci.br_pro', v_pro::text, true);
  PERFORM set_config('ci.br_business', v_business::text, true);
  PERFORM set_config('ci.br_expired', v_expired::text, true);
END;
$$;

SET LOCAL ROLE service_role;

DO $$
DECLARE
  v_free UUID := current_setting('ci.br_free')::uuid;
  v_starter UUID := current_setting('ci.br_starter')::uuid;
  v_pro UUID := current_setting('ci.br_pro')::uuid;
  v_business UUID := current_setting('ci.br_business')::uuid;
  v_expired UUID := current_setting('ci.br_expired')::uuid;
  v_status RECORD;
  v_broadcast_id UUID;
  v_count INTEGER;
  v_i INTEGER;
  v_failed BOOLEAN;
BEGIN
  -- 1. Entitlements and quota status per plan.
  SELECT * INTO v_status FROM public.broadcast_quota_status(v_pro);
  IF NOT v_status.has_module OR v_status.limit_value IS DISTINCT FROM 20 OR v_status.used <> 0 THEN
    RAISE EXCEPTION 'pro quota status is wrong: %', row_to_json(v_status);
  END IF;

  SELECT * INTO v_status FROM public.broadcast_quota_status(v_business);
  IF NOT v_status.has_module OR v_status.limit_value IS NOT NULL THEN
    RAISE EXCEPTION 'business quota status should be unlimited: %', row_to_json(v_status);
  END IF;

  SELECT * INTO v_status FROM public.broadcast_quota_status(v_free);
  IF v_status.has_module THEN
    RAISE EXCEPTION 'free account has broadcasts module';
  END IF;

  SELECT * INTO v_status FROM public.broadcast_quota_status(v_starter);
  IF v_status.has_module THEN
    RAISE EXCEPTION 'starter account has broadcasts module';
  END IF;

  SELECT * INTO v_status FROM public.broadcast_quota_status(v_expired);
  IF v_status.has_module THEN
    RAISE EXCEPTION 'expired trial still has broadcasts module';
  END IF;

  -- 2. Non-entitled plans cannot insert broadcasts (even drafts).
  v_failed := false;
  BEGIN
    INSERT INTO public.broadcasts (user_id, account_id, name, template_name, status)
    VALUES ('b4000000-0000-4000-8000-000000000001', v_free, 'ci free', 'order_ready', 'draft');
  EXCEPTION WHEN OTHERS THEN
    v_failed := SQLERRM = 'broadcasts_not_available';
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'free account insert was not rejected by trigger';
  END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.broadcasts (user_id, account_id, name, template_name, status)
    VALUES ('b4000000-0000-4000-8000-000000000002', v_starter, 'ci starter', 'order_ready', 'sending');
  EXCEPTION WHEN OTHERS THEN
    v_failed := SQLERRM = 'broadcasts_not_available';
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'starter account insert was not rejected by trigger';
  END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.broadcasts (user_id, account_id, name, template_name, status)
    VALUES ('b4000000-0000-4000-8000-000000000005', v_expired, 'ci expired', 'order_ready', 'sending');
  EXCEPTION WHEN OTHERS THEN
    v_failed := SQLERRM = 'broadcasts_not_available';
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'expired trial insert was not rejected by trigger';
  END IF;

  -- 3. Drafts do not consume quota.
  INSERT INTO public.broadcasts (user_id, account_id, name, template_name, status)
  VALUES ('b4000000-0000-4000-8000-000000000003', v_pro, 'ci draft', 'order_ready', 'draft')
  RETURNING id INTO v_broadcast_id;

  SELECT * INTO v_status FROM public.broadcast_quota_status(v_pro);
  IF v_status.used <> 0 THEN
    RAISE EXCEPTION 'draft consumed broadcasts quota (used=%)', v_status.used;
  END IF;

  -- 4. Pro: exactly 20 launches succeed; the 21st is rejected.
  FOR v_i IN 1..20 LOOP
    INSERT INTO public.broadcasts (user_id, account_id, name, template_name, status)
    VALUES ('b4000000-0000-4000-8000-000000000003', v_pro, 'ci pro ' || v_i, 'order_ready', 'sending');
  END LOOP;

  SELECT * INTO v_status FROM public.broadcast_quota_status(v_pro);
  IF v_status.used <> 20 OR v_status.limit_value <> 20 THEN
    RAISE EXCEPTION 'pro quota should be 20/20, got %', row_to_json(v_status);
  END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.broadcasts (user_id, account_id, name, template_name, status)
    VALUES ('b4000000-0000-4000-8000-000000000003', v_pro, 'ci pro 21', 'order_ready', 'sending');
  EXCEPTION WHEN OTHERS THEN
    v_failed := SQLERRM = 'broadcast_quota_exceeded';
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'pro 21st broadcast was not rejected by quota trigger';
  END IF;

  -- 5. Status flip UPDATE does not consume again / does not free quota.
  UPDATE public.broadcasts SET status = 'sent'
  WHERE account_id = v_pro AND status = 'sending';
  SELECT * INTO v_status FROM public.broadcast_quota_status(v_pro);
  IF v_status.used <> 20 THEN
    RAISE EXCEPTION 'updating status changed broadcasts usage (used=%)', v_status.used;
  END IF;

  -- 6. Business is unlimited and still counts usage in the ledger.
  FOR v_i IN 1..3 LOOP
    INSERT INTO public.broadcasts (user_id, account_id, name, template_name, status)
    VALUES ('b4000000-0000-4000-8000-000000000004', v_business, 'ci biz ' || v_i, 'order_ready', 'sending');
  END LOOP;
  SELECT * INTO v_status FROM public.broadcast_quota_status(v_business);
  IF v_status.limit_value IS NOT NULL OR v_status.used <> 3 THEN
    RAISE EXCEPTION 'business usage should be 3/unlimited, got %', row_to_json(v_status);
  END IF;

  -- 7. claim_broadcast_quota is revoked from client roles.
  IF has_function_privilege('anon', 'public.claim_broadcast_quota(uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.claim_broadcast_quota(uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.broadcast_quota_status(uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.broadcast_quota_status(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'broadcast quota RPCs are executable by client roles';
  END IF;
END;
$$;

ROLLBACK;
