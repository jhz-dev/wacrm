-- Functional checks for migration 112 (feature flags + entitlements) and 116 (broadcasts module).
-- Runs inside a transaction and rolls back: no fixture persists.
-- Invoke with psql, for example:
--   docker exec -i "$(docker ps --filter name=supabase_db_ --format '{{.Names}}' | head -n1)" \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/ci/feature-flags-checks.sql
BEGIN;

INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
  ('f4000000-0000-4000-8000-000000000001', 'ff-free@ci.test', '{"plan":"free"}'::jsonb),
  ('f4000000-0000-4000-8000-000000000002', 'ff-starter@ci.test', '{"plan":"starter"}'::jsonb),
  ('f4000000-0000-4000-8000-000000000003', 'ff-pro@ci.test', '{"plan":"pro"}'::jsonb),
  ('f4000000-0000-4000-8000-000000000004', 'ff-business@ci.test', '{"plan":"business"}'::jsonb),
  ('f4000000-0000-4000-8000-000000000005', 'ff-expired@ci.test', '{"plan":"pro"}'::jsonb);

DO $$
DECLARE
  v_free UUID;
  v_starter UUID;
  v_pro UUID;
  v_business UUID;
  v_expired UUID;
BEGIN
  SELECT account_id INTO v_free FROM profiles
  WHERE user_id = 'f4000000-0000-4000-8000-000000000001';
  SELECT account_id INTO v_starter FROM profiles
  WHERE user_id = 'f4000000-0000-4000-8000-000000000002';
  SELECT account_id INTO v_pro FROM profiles
  WHERE user_id = 'f4000000-0000-4000-8000-000000000003';
  SELECT account_id INTO v_business FROM profiles
  WHERE user_id = 'f4000000-0000-4000-8000-000000000004';
  SELECT account_id INTO v_expired FROM profiles
  WHERE user_id = 'f4000000-0000-4000-8000-000000000005';
  IF v_free IS NULL OR v_starter IS NULL OR v_pro IS NULL
     OR v_business IS NULL OR v_expired IS NULL THEN
    RAISE EXCEPTION 'feature-flags signup fixtures did not create accounts';
  END IF;

  PERFORM set_config('ci.ff_free', v_free::text, true);
  PERFORM set_config('ci.ff_starter', v_starter::text, true);
  PERFORM set_config('ci.ff_pro', v_pro::text, true);
  PERFORM set_config('ci.ff_business', v_business::text, true);
  PERFORM set_config('ci.ff_expired', v_expired::text, true);

  -- Seed asserts: 9 features (6 modules + 3 payment capabilities).
  IF (SELECT COUNT(*) FROM public.features) <> 9 THEN
    RAISE EXCEPTION 'expected 9 seeded features, got %', (SELECT COUNT(*) FROM public.features);
  END IF;

  -- Seed flags must match current production defaults.
  IF EXISTS (
    SELECT 1
    FROM (VALUES
      ('scheduling_enabled', true),
      ('scheduling_google_sync_enabled', false),
      ('scheduling_deposits_enabled', true),
      ('parser_enabled', true),
      ('dian_enabled', true),
      ('dian_email_enabled', false),
      ('single_session_enforced', true),
      ('conversation_send_enforcement', true),
      ('ai_quota_enforcement', true),
      ('ai_breaker_enabled', true),
      ('ai_addon_packs_enabled', true),
      ('payments_bank_transfer_enabled', false),
      ('payments_receipt_review_enabled', false)
    ) AS expected(key, default_enabled)
    LEFT JOIN public.feature_flags f ON f.key = expected.key
    WHERE f.key IS NULL OR f.default_enabled IS DISTINCT FROM expected.default_enabled
  ) THEN
    RAISE EXCEPTION 'seeded feature flags do not match expected production defaults';
  END IF;

  -- Full plan × feature matrix exists and matches plans.modules / paid-only payments.
  IF EXISTS (
    SELECT 1
    FROM public.plans p
    CROSS JOIN public.features f
    LEFT JOIN public.plan_features pf
      ON pf.plan_id = p.id AND pf.feature_key = f.key
    WHERE pf.plan_id IS NULL
       OR (f.kind = 'module' AND pf.enabled IS DISTINCT FROM (f.key = ANY (p.modules)))
       OR (
         f.kind = 'capability' AND f.key LIKE 'payments.%'
         AND pf.enabled IS DISTINCT FROM (p.id IN ('starter', 'pro', 'business'))
       )
  ) THEN
    RAISE EXCEPTION 'plan_features seed matrix is incomplete or wrong';
  END IF;

  IF (SELECT COUNT(*) FROM public.plan_features) <> 36 THEN
    RAISE EXCEPTION 'expected 36 plan_features rows (4 plans x 9 features), got %',
      (SELECT COUNT(*) FROM public.plan_features);
  END IF;

  -- RLS enabled with zero policies on all six tables.
  IF EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname IN (
        'features', 'plan_features', 'account_feature_overrides',
        'feature_flags', 'feature_flag_rules', 'feature_flag_audit'
      )
      AND NOT c.relrowsecurity
  ) THEN
    RAISE EXCEPTION 'one of the feature-flags tables has RLS disabled';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN (
        'features', 'plan_features', 'account_feature_overrides',
        'feature_flags', 'feature_flag_rules', 'feature_flag_audit'
      )
  ) THEN
    RAISE EXCEPTION 'one of the feature-flags tables has client policies';
  END IF;

  -- RPC grants: service_role only.
  IF has_function_privilege('anon', 'public.account_has_feature(uuid,text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.account_has_feature(uuid,text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.account_has_feature(uuid,text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.account_has_module(uuid,text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.account_has_module(uuid,text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.account_has_module(uuid,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'account_has_feature/account_has_module grants are wrong';
  END IF;
END;
$$;

SET LOCAL ROLE service_role;

DO $$
DECLARE
  v_free UUID := current_setting('ci.ff_free')::uuid;
  v_starter UUID := current_setting('ci.ff_starter')::uuid;
  v_pro UUID := current_setting('ci.ff_pro')::uuid;
  v_business UUID := current_setting('ci.ff_business')::uuid;
  v_expired UUID := current_setting('ci.ff_expired')::uuid;
  v_rule_id UUID;
  v_count INTEGER;
BEGIN
  -- ============================================================
  -- 1. Entitlement matrix: account_has_feature per plan
  -- ============================================================
  IF NOT public.account_has_feature(v_free, 'crm_ai')
     OR public.account_has_feature(v_free, 'collections')
     OR public.account_has_feature(v_free, 'scheduling')
     OR public.account_has_feature(v_free, 'dian')
     OR public.account_has_feature(v_free, 'parser')
     OR public.account_has_feature(v_free, 'broadcasts')
     OR public.account_has_feature(v_free, 'payments.wompi_byoa')
     OR public.account_has_feature(v_free, 'payments.bank_transfer')
     OR public.account_has_feature(v_free, 'payments.receipt_review') THEN
    RAISE EXCEPTION 'free plan entitlements are wrong';
  END IF;

  IF NOT public.account_has_feature(v_starter, 'crm_ai')
     OR NOT public.account_has_feature(v_starter, 'collections')
     OR public.account_has_feature(v_starter, 'scheduling')
     OR public.account_has_feature(v_starter, 'dian')
     OR public.account_has_feature(v_starter, 'parser')
     OR public.account_has_feature(v_starter, 'broadcasts')
     OR NOT public.account_has_feature(v_starter, 'payments.wompi_byoa')
     OR NOT public.account_has_feature(v_starter, 'payments.bank_transfer')
     OR NOT public.account_has_feature(v_starter, 'payments.receipt_review') THEN
    RAISE EXCEPTION 'starter plan entitlements are wrong';
  END IF;

  IF NOT public.account_has_feature(v_pro, 'crm_ai')
     OR NOT public.account_has_feature(v_pro, 'collections')
     OR NOT public.account_has_feature(v_pro, 'scheduling')
     OR public.account_has_feature(v_pro, 'dian')
     OR public.account_has_feature(v_pro, 'parser')
     OR NOT public.account_has_feature(v_pro, 'broadcasts')
     OR NOT public.account_has_feature(v_pro, 'payments.wompi_byoa')
     OR NOT public.account_has_feature(v_pro, 'payments.bank_transfer')
     OR NOT public.account_has_feature(v_pro, 'payments.receipt_review') THEN
    RAISE EXCEPTION 'pro plan entitlements are wrong';
  END IF;

  IF NOT public.account_has_feature(v_business, 'crm_ai')
     OR NOT public.account_has_feature(v_business, 'collections')
     OR NOT public.account_has_feature(v_business, 'scheduling')
     OR NOT public.account_has_feature(v_business, 'dian')
     OR NOT public.account_has_feature(v_business, 'parser')
     OR NOT public.account_has_feature(v_business, 'broadcasts')
     OR NOT public.account_has_feature(v_business, 'payments.wompi_byoa')
     OR NOT public.account_has_feature(v_business, 'payments.bank_transfer')
     OR NOT public.account_has_feature(v_business, 'payments.receipt_review') THEN
    RAISE EXCEPTION 'business plan entitlements are wrong';
  END IF;

  IF public.account_has_feature(v_free, 'unknown.feature') THEN
    RAISE EXCEPTION 'unknown feature key returned true';
  END IF;

  -- account_has_module delegates to account_has_feature.
  IF NOT public.account_has_module(v_free, 'crm_ai')
     OR public.account_has_module(v_free, 'collections')
     OR NOT public.account_has_module(v_starter, 'collections')
     OR public.account_has_module(v_starter, 'scheduling')
     OR NOT public.account_has_module(v_pro, 'scheduling')
     OR public.account_has_module(v_pro, 'parser')
     OR NOT public.account_has_module(v_business, 'parser')
     OR NOT public.account_has_module(v_business, 'dian')
     OR NOT public.account_has_module(v_pro, 'broadcasts')
     OR public.account_has_module(v_starter, 'broadcasts') THEN
    RAISE EXCEPTION 'account_has_module delegation is wrong';
  END IF;

  -- Expired trial is not a live subscription.
  UPDATE public.subscriptions
  SET trial_ends_at = now() - interval '1 hour'
  WHERE account_id = v_expired;
  IF public.account_has_feature(v_expired, 'crm_ai')
     OR public.account_has_feature(v_expired, 'scheduling')
     OR public.account_has_module(v_expired, 'scheduling') THEN
    RAISE EXCEPTION 'expired trial still had plan entitlements';
  END IF;

  -- ============================================================
  -- 2. Overrides: true grants, false denies, expiry ignored
  -- ============================================================
  INSERT INTO public.account_feature_overrides (
    account_id, feature_key, enabled, reason, granted_by
  ) VALUES (
    v_free, 'scheduling', true, 'ci grant', 'f4000000-0000-4000-8000-000000000001'
  );
  IF NOT public.account_has_feature(v_free, 'scheduling')
     OR NOT public.account_has_module(v_free, 'scheduling') THEN
    RAISE EXCEPTION 'active true override did not grant feature';
  END IF;

  INSERT INTO public.account_feature_overrides (
    account_id, feature_key, enabled, reason
  ) VALUES (v_business, 'scheduling', false, 'ci deny');
  IF public.account_has_feature(v_business, 'scheduling')
     OR public.account_has_module(v_business, 'scheduling') THEN
    RAISE EXCEPTION 'active false override did not deny feature';
  END IF;

  -- Expired true override is ignored (falls through to plan = false).
  INSERT INTO public.account_feature_overrides (
    account_id, feature_key, enabled, reason, expires_at
  ) VALUES (v_free, 'parser', true, 'ci expired grant', now() - interval '1 minute');
  IF public.account_has_feature(v_free, 'parser') THEN
    RAISE EXCEPTION 'expired true override was applied';
  END IF;

  -- Expired false override is ignored (falls through to plan = true).
  INSERT INTO public.account_feature_overrides (
    account_id, feature_key, enabled, reason, expires_at
  ) VALUES (v_business, 'dian', false, 'ci expired deny', now() - interval '1 minute');
  IF NOT public.account_has_feature(v_business, 'dian') THEN
    RAISE EXCEPTION 'expired false override blocked plan entitlement';
  END IF;

  -- Override wins even when the subscription is expired.
  INSERT INTO public.account_feature_overrides (
    account_id, feature_key, enabled, reason
  ) VALUES (v_expired, 'scheduling', true, 'ci grant over expired trial');
  IF NOT public.account_has_feature(v_expired, 'scheduling') THEN
    RAISE EXCEPTION 'override did not take precedence over expired trial';
  END IF;

  -- Unique(account_id, feature_key).
  BEGIN
    INSERT INTO public.account_feature_overrides (
      account_id, feature_key, enabled
    ) VALUES (v_free, 'scheduling', false);
    RAISE EXCEPTION 'duplicate account feature override was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- ============================================================
  -- 3. feature_flag_rules coherence constraints
  -- ============================================================
  BEGIN
    INSERT INTO public.feature_flag_rules (
      flag_key, subject_type, subject_id, enabled, rollout_percentage
    ) VALUES ('scheduling_enabled', 'global', 'not-allowed', true, NULL);
    RAISE EXCEPTION 'global rule with subject_id was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.feature_flag_rules (
      flag_key, subject_type, subject_id, enabled, rollout_percentage
    ) VALUES ('scheduling_enabled', 'rollout', NULL, true, NULL);
    RAISE EXCEPTION 'rollout rule without percentage was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.feature_flag_rules (
      flag_key, subject_type, subject_id, enabled, rollout_percentage
    ) VALUES ('scheduling_enabled', 'rollout', 'not-allowed', true, 50);
    RAISE EXCEPTION 'rollout rule with subject_id was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.feature_flag_rules (
      flag_key, subject_type, subject_id, enabled, rollout_percentage
    ) VALUES ('scheduling_enabled', 'user', NULL, true, NULL);
    RAISE EXCEPTION 'user rule without subject_id was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.feature_flag_rules (
      flag_key, subject_type, subject_id, enabled, rollout_percentage
    ) VALUES ('scheduling_enabled', 'rollout', NULL, true, 101);
    RAISE EXCEPTION 'rollout percentage above 100 was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- ============================================================
  -- 4. Audit trigger records flag/rule/plan_feature/override changes
  -- ============================================================
  PERFORM set_config(
    'request.jwt.claims',
    '{"sub":"f4000000-0000-4000-8000-000000000002","role":"service_role"}',
    true
  );

  INSERT INTO public.feature_flags (key, name, description, default_enabled)
  VALUES ('ci_audit_flag', 'CI audit flag', 'Temporary audit fixture', false);

  INSERT INTO public.feature_flag_rules (
    flag_key, priority, subject_type, enabled
  ) VALUES ('ci_audit_flag', 5, 'global', true)
  RETURNING id INTO v_rule_id;

  UPDATE public.feature_flag_rules SET enabled = false WHERE id = v_rule_id;

  DELETE FROM public.feature_flag_rules WHERE id = v_rule_id;

  UPDATE public.feature_flags
  SET default_enabled = true
  WHERE key = 'ci_audit_flag';

  -- flag audits: insert + update
  SELECT count(*) INTO v_count
  FROM public.feature_flag_audit
  WHERE entity = 'flag' AND entity_key = 'ci_audit_flag' AND action = 'insert'
    AND before IS NULL AND after ->> 'key' = 'ci_audit_flag'
    AND actor_user_id = 'f4000000-0000-4000-8000-000000000002';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'flag insert was not audited with actor/before/after (count=%)', v_count;
  END IF;

  SELECT count(*) INTO v_count
  FROM public.feature_flag_audit
  WHERE entity = 'flag' AND entity_key = 'ci_audit_flag' AND action = 'update'
    AND before ->> 'default_enabled' = 'false'
    AND after ->> 'default_enabled' = 'true';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'flag update was not audited with before/after (count=%)', v_count;
  END IF;

  -- rule audits: insert + update + delete
  SELECT count(*) INTO v_count
  FROM public.feature_flag_audit
  WHERE entity = 'rule' AND entity_key = v_rule_id::text AND action = 'insert'
    AND before IS NULL AND after ->> 'flag_key' = 'ci_audit_flag';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'rule insert was not audited (count=%)', v_count;
  END IF;

  SELECT count(*) INTO v_count
  FROM public.feature_flag_audit
  WHERE entity = 'rule' AND entity_key = v_rule_id::text AND action = 'update'
    AND before ->> 'enabled' = 'true' AND after ->> 'enabled' = 'false';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'rule update was not audited (count=%)', v_count;
  END IF;

  SELECT count(*) INTO v_count
  FROM public.feature_flag_audit
  WHERE entity = 'rule' AND entity_key = v_rule_id::text AND action = 'delete'
    AND before ->> 'enabled' = 'false' AND after IS NULL;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'rule delete was not audited (count=%)', v_count;
  END IF;

  -- account_override audits: insert (from fixtures above) + update
  UPDATE public.account_feature_overrides
  SET enabled = true, reason = 'ci grant updated'
  WHERE account_id = v_free AND feature_key = 'scheduling';

  SELECT count(*) INTO v_count
  FROM public.feature_flag_audit
  WHERE entity = 'account_override'
    AND entity_key = v_free::text || ':scheduling'
    AND action = 'insert';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account override insert was not audited (count=%)', v_count;
  END IF;

  SELECT count(*) INTO v_count
  FROM public.feature_flag_audit
  WHERE entity = 'account_override'
    AND entity_key = v_free::text || ':scheduling'
    AND action = 'update'
    AND before ->> 'reason' = 'ci grant'
    AND after ->> 'reason' = 'ci grant updated';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account override update was not audited (count=%)', v_count;
  END IF;

  DELETE FROM public.account_feature_overrides
  WHERE account_id = v_business AND feature_key = 'dian';
  SELECT count(*) INTO v_count
  FROM public.feature_flag_audit
  WHERE entity = 'account_override'
    AND entity_key = v_business::text || ':dian'
    AND action = 'delete'
    AND before ->> 'reason' = 'ci expired deny' AND after IS NULL;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account override delete was not audited (count=%)', v_count;
  END IF;

  -- plan_feature audits: update
  UPDATE public.plan_features
  SET limit_value = 5
  WHERE plan_id = 'starter' AND feature_key = 'crm_ai';
  SELECT count(*) INTO v_count
  FROM public.feature_flag_audit
  WHERE entity = 'plan_feature' AND entity_key = 'starter:crm_ai'
    AND action = 'update'
    AND before ->> 'limit_value' IS NULL
    AND after ->> 'limit_value' = '5';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'plan_feature update was not audited (count=%)', v_count;
  END IF;

  DELETE FROM public.feature_flags WHERE key = 'ci_audit_flag';
  SELECT count(*) INTO v_count
  FROM public.feature_flag_audit
  WHERE entity = 'flag' AND entity_key = 'ci_audit_flag' AND action = 'delete';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'flag delete was not audited (count=%)', v_count;
  END IF;
END;
$$;

-- ============================================================
-- 5. RLS / grants deny authenticated and anon direct access
-- ============================================================
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"f4000000-0000-4000-8000-000000000001","role":"authenticated"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_table TEXT;
  v_free UUID := current_setting('ci.ff_free')::uuid;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'features', 'plan_features', 'account_feature_overrides',
    'feature_flags', 'feature_flag_rules', 'feature_flag_audit'
  ] LOOP
    BEGIN
      EXECUTE format('SELECT 1 FROM public.%I LIMIT 1', v_table);
      RAISE EXCEPTION 'authenticated read %', v_table;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
      EXECUTE format('DELETE FROM public.%I WHERE false', v_table);
      RAISE EXCEPTION 'authenticated deleted from %', v_table;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  BEGIN
    INSERT INTO public.feature_flags (key, name, default_enabled)
    VALUES ('ci_should_fail', 'Should fail', true);
    RAISE EXCEPTION 'authenticated inserted a feature flag';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM public.account_has_feature(v_free, 'crm_ai');
    RAISE EXCEPTION 'authenticated executed account_has_feature';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM public.account_has_module(v_free, 'crm_ai');
    RAISE EXCEPTION 'authenticated executed account_has_module';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SET LOCAL ROLE anon;

DO $$
DECLARE
  v_table TEXT;
  v_free UUID := current_setting('ci.ff_free')::uuid;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'features', 'plan_features', 'account_feature_overrides',
    'feature_flags', 'feature_flag_rules', 'feature_flag_audit'
  ] LOOP
    BEGIN
      EXECUTE format('SELECT 1 FROM public.%I LIMIT 1', v_table);
      RAISE EXCEPTION 'anon read %', v_table;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  BEGIN
    PERFORM public.account_has_feature(v_free, 'crm_ai');
    RAISE EXCEPTION 'anon executed account_has_feature';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

RESET ROLE;
SELECT set_config('request.jwt.claims', '', true);

ROLLBACK;
