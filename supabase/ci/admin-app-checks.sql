-- Functional checks for migration 114 (admin app foundation:
-- platform_admins + admin_audit_log).
-- Runs inside a transaction and rolls back: no fixture persists.
-- Invoke with psql, for example:
--   docker exec -i "$(docker ps --filter name=supabase_db_ --format '{{.Names}}' | head -n1)" \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/ci/admin-app-checks.sql
BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('11400000-0000-4000-8000-000000000001', 'admin-app-1@ci.test'),
  ('11400000-0000-4000-8000-000000000002', 'admin-app-2@ci.test'),
  ('11400000-0000-4000-8000-000000000003', 'admin-app-3@ci.test');

-- ============================================================
-- 1. Schema / RLS / grants / FK delete actions
-- ============================================================
DO $$
DECLARE
  v_tbl text;
BEGIN
  IF to_regclass('public.platform_admins') IS NULL
     OR to_regclass('public.admin_audit_log') IS NULL THEN
    RAISE EXCEPTION 'admin-app tables are missing';
  END IF;

  IF (SELECT COUNT(*) FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename IN ('platform_admins', 'admin_audit_log')) <> 0 THEN
    RAISE EXCEPTION 'platform_admins/admin_audit_log must have zero RLS policies';
  END IF;

  FOREACH v_tbl IN ARRAY ARRAY['platform_admins', 'admin_audit_log'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class
            WHERE oid = format('public.%I', v_tbl)::regclass) THEN
      RAISE EXCEPTION 'RLS is not enabled on %', v_tbl;
    END IF;
    IF has_table_privilege('anon', format('public.%I', v_tbl), 'SELECT')
       OR has_table_privilege('anon', format('public.%I', v_tbl), 'INSERT')
       OR has_table_privilege('anon', format('public.%I', v_tbl), 'UPDATE')
       OR has_table_privilege('anon', format('public.%I', v_tbl), 'DELETE') THEN
      RAISE EXCEPTION 'anon has privileges on %', v_tbl;
    END IF;
    IF has_table_privilege('authenticated', format('public.%I', v_tbl), 'SELECT')
       OR has_table_privilege('authenticated', format('public.%I', v_tbl), 'INSERT')
       OR has_table_privilege('authenticated', format('public.%I', v_tbl), 'UPDATE')
       OR has_table_privilege('authenticated', format('public.%I', v_tbl), 'DELETE') THEN
      RAISE EXCEPTION 'authenticated has privileges on %', v_tbl;
    END IF;
    IF NOT has_table_privilege('service_role', format('public.%I', v_tbl), 'SELECT')
       OR NOT has_table_privilege('service_role', format('public.%I', v_tbl), 'INSERT')
       OR NOT has_table_privilege('service_role', format('public.%I', v_tbl), 'UPDATE')
       OR NOT has_table_privilege('service_role', format('public.%I', v_tbl), 'DELETE') THEN
      RAISE EXCEPTION 'service_role lacks privileges on %', v_tbl;
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'set_updated_at'
      AND tgrelid = 'public.platform_admins'::regclass
  ) THEN
    RAISE EXCEPTION 'platform_admins updated_at trigger is missing';
  END IF;

  IF (SELECT confdeltype FROM pg_constraint
      WHERE conname = 'platform_admins_user_id_fkey'
        AND conrelid = 'public.platform_admins'::regclass) <> 'c' THEN
    RAISE EXCEPTION 'platform_admins.user_id must cascade on auth user delete';
  END IF;
  IF (SELECT confdeltype FROM pg_constraint
      WHERE conname = 'platform_admins_created_by_fkey'
        AND conrelid = 'public.platform_admins'::regclass) <> 'n' THEN
    RAISE EXCEPTION 'platform_admins.created_by must SET NULL on auth user delete';
  END IF;
  IF (SELECT confdeltype FROM pg_constraint
      WHERE conname = 'admin_audit_log_actor_user_id_fkey'
        AND conrelid = 'public.admin_audit_log'::regclass) <> 'n' THEN
    RAISE EXCEPTION 'admin_audit_log.actor_user_id must SET NULL on auth user delete';
  END IF;
END;
$$;

-- ============================================================
-- 2. service_role CRUD, constraints, updated_at trigger, audit row
-- ============================================================
SET LOCAL ROLE service_role;

DO $$
BEGIN
  BEGIN
    INSERT INTO public.platform_admins (user_id, role) VALUES
      ('11400000-0000-4000-8000-000000000003', 'owner');
    RAISE EXCEPTION 'platform_admins accepted an invalid role';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  INSERT INTO public.platform_admins (user_id, role, notes, created_by) VALUES
    ('11400000-0000-4000-8000-000000000001', 'superadmin', 'bootstrap', NULL),
    ('11400000-0000-4000-8000-000000000002', 'support', 'support seat',
     '11400000-0000-4000-8000-000000000001');

  IF (SELECT COUNT(*) FROM public.platform_admins
      WHERE role IN ('superadmin', 'support')) <> 2 THEN
    RAISE EXCEPTION 'service_role could not insert platform_admins rows';
  END IF;

  UPDATE public.platform_admins
  SET role = 'viewer', updated_at = '2000-01-01T00:00:00Z'
  WHERE user_id = '11400000-0000-4000-8000-000000000002';

  IF (SELECT role FROM public.platform_admins
      WHERE user_id = '11400000-0000-4000-8000-000000000002') <> 'viewer' THEN
    RAISE EXCEPTION 'platform_admins viewer role update did not persist';
  END IF;
  IF (SELECT updated_at FROM public.platform_admins
      WHERE user_id = '11400000-0000-4000-8000-000000000002')
     <= '2020-01-01T00:00:00Z'::timestamptz THEN
    RAISE EXCEPTION 'platform_admins updated_at trigger did not fire';
  END IF;

  INSERT INTO public.admin_audit_log
    (actor_user_id, action, entity, entity_key, before, after)
  VALUES
    ('11400000-0000-4000-8000-000000000001',
     'flag.update', 'feature_flag', 'scheduling_enabled',
     '{"default_enabled":true}'::jsonb,
     '{"default_enabled":false}'::jsonb);

  IF (
    SELECT COUNT(*) FROM public.admin_audit_log
    WHERE action = 'flag.update'
      AND entity = 'feature_flag'
      AND entity_key = 'scheduling_enabled'
      AND actor_user_id = '11400000-0000-4000-8000-000000000001'
      AND before ->> 'default_enabled' = 'true'
      AND after ->> 'default_enabled' = 'false'
      AND id IS NOT NULL
      AND created_at IS NOT NULL
  ) <> 1 THEN
    RAISE EXCEPTION 'admin_audit_log insert/select roundtrip failed';
  END IF;

  DELETE FROM public.platform_admins
  WHERE user_id = '11400000-0000-4000-8000-000000000002';
  IF EXISTS (
    SELECT 1 FROM public.platform_admins
    WHERE user_id = '11400000-0000-4000-8000-000000000002'
  ) THEN
    RAISE EXCEPTION 'service_role could not delete platform_admins row';
  END IF;
END;
$$;

-- ============================================================
-- 3. authenticated cannot read or write either table
-- ============================================================
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"11400000-0000-4000-8000-000000000003","role":"authenticated"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM public.platform_admins LIMIT 1;
    RAISE EXCEPTION 'authenticated read platform_admins';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO public.platform_admins (user_id, role)
    VALUES ('11400000-0000-4000-8000-000000000003', 'superadmin');
    RAISE EXCEPTION 'authenticated inserted platform_admins';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE public.platform_admins SET role = 'viewer'
    WHERE user_id = '11400000-0000-4000-8000-000000000001';
    RAISE EXCEPTION 'authenticated updated platform_admins';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    DELETE FROM public.platform_admins
    WHERE user_id = '11400000-0000-4000-8000-000000000001';
    RAISE EXCEPTION 'authenticated deleted platform_admins';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM 1 FROM public.admin_audit_log LIMIT 1;
    RAISE EXCEPTION 'authenticated read admin_audit_log';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO public.admin_audit_log (action, entity)
    VALUES ('flag.update', 'feature_flag');
    RAISE EXCEPTION 'authenticated inserted admin_audit_log';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE public.admin_audit_log SET action = 'tampered';
    RAISE EXCEPTION 'authenticated updated admin_audit_log';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    DELETE FROM public.admin_audit_log;
    RAISE EXCEPTION 'authenticated deleted admin_audit_log';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

-- ============================================================
-- 4. anon has no access at all
-- ============================================================
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SET LOCAL ROLE anon;

DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM public.platform_admins LIMIT 1;
    RAISE EXCEPTION 'anon read platform_admins';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM 1 FROM public.admin_audit_log LIMIT 1;
    RAISE EXCEPTION 'anon read admin_audit_log';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO public.platform_admins (user_id, role)
    VALUES ('11400000-0000-4000-8000-000000000003', 'superadmin');
    RAISE EXCEPTION 'anon inserted platform_admins';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

RESET ROLE;
ROLLBACK;
