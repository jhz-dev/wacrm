-- Functional and cross-user checks for migration 108 (single-session).
-- Runs inside a transaction and rolls back: no fixture persists.
-- Invoke with:
--   docker exec -i "$(docker ps --filter name=supabase_db_ --format '{{.Names}}' | head -n1)" \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/ci/single-session-checks.sql
BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a4000000-0000-4000-8000-000000000001', 'session-a@ci.test'),
  ('b4000000-0000-4000-8000-000000000002', 'session-b@ci.test');

SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_profiles INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_profiles
  FROM profiles
  WHERE user_id IN (
    'a4000000-0000-4000-8000-000000000001',
    'b4000000-0000-4000-8000-000000000002'
  );
  IF v_profiles <> 2 THEN
    RAISE EXCEPTION 'single-session fixtures did not create profiles';
  END IF;
END;
$$;
RESET ROLE;

-- ------------------------------------------------------------
-- User A: activate s1, activate s2 (last wins), ensure matches s2
-- and does not overwrite it.
-- ------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a4000000-0000-4000-8000-000000000001","role":"authenticated","session_id":"11111111-1111-4111-8111-111111111111"}',
  true);
DO $$
DECLARE
  v_active UUID;
BEGIN
  PERFORM public.activate_user_session();
  v_active := public.ensure_active_session();
  IF v_active <> '11111111-1111-4111-8111-111111111111'::uuid THEN
    RAISE EXCEPTION 'ensure returned wrong first session: %', v_active;
  END IF;

  -- Same session again is idempotent.
  PERFORM public.activate_user_session();
END;
$$;
RESET ROLE;

SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_sid UUID;
BEGIN
  SELECT session_id INTO v_sid FROM user_active_sessions
  WHERE user_id = 'a4000000-0000-4000-8000-000000000001';
  IF v_sid <> '11111111-1111-4111-8111-111111111111'::uuid THEN
    RAISE EXCEPTION 'first activation did not persist: %', v_sid;
  END IF;
END;
$$;
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a4000000-0000-4000-8000-000000000001","role":"authenticated","session_id":"22222222-2222-4222-8222-222222222222"}',
  true);
DO $$
DECLARE
  v_active UUID;
BEGIN
  PERFORM public.activate_user_session();

  -- ensure called by the older session s1 must return s2 (last wins)
  -- and must not overwrite s2.
  PERFORM set_config('request.jwt.claims',
    '{"sub":"a4000000-0000-4000-8000-000000000001","role":"authenticated","session_id":"11111111-1111-4111-8111-111111111111"}',
    true);
  v_active := public.ensure_active_session();
  IF v_active <> '22222222-2222-4222-8222-222222222222'::uuid THEN
    RAISE EXCEPTION 'ensure overwrote or missed the newer session: %', v_active;
  END IF;
END;
$$;
RESET ROLE;

SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_sid UUID;
BEGIN
  SELECT session_id INTO v_sid FROM user_active_sessions
  WHERE user_id = 'a4000000-0000-4000-8000-000000000001';
  IF v_sid <> '22222222-2222-4222-8222-222222222222'::uuid THEN
    RAISE EXCEPTION 'last-wins activation did not persist: %', v_sid;
  END IF;
END;
$$;
RESET ROLE;

-- ------------------------------------------------------------
-- Direct table access is denied to authenticated/anon.
-- ------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a4000000-0000-4000-8000-000000000001","role":"authenticated","session_id":"22222222-2222-4222-8222-222222222222"}',
  true);
DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM public.user_active_sessions;
    RAISE EXCEPTION 'authenticated selected user_active_sessions directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO public.user_active_sessions (user_id, session_id)
    VALUES ('a4000000-0000-4000-8000-000000000001', '33333333-3333-4333-8333-333333333333');
    RAISE EXCEPTION 'authenticated inserted into user_active_sessions directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE public.user_active_sessions SET session_id = '33333333-3333-4333-8333-333333333333';
    RAISE EXCEPTION 'authenticated updated user_active_sessions directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    DELETE FROM public.user_active_sessions;
    RAISE EXCEPTION 'authenticated deleted from user_active_sessions directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;
RESET ROLE;

SET LOCAL ROLE anon;
DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM public.user_active_sessions;
    RAISE EXCEPTION 'anon selected user_active_sessions directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;
RESET ROLE;

-- ------------------------------------------------------------
-- User B: ensure claims a row when absent; activate last-wins only
-- touches B; A's row remains untouched.
-- ------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"b4000000-0000-4000-8000-000000000002","role":"authenticated","session_id":"44444444-4444-4444-8444-444444444444"}',
  true);
DO $$
DECLARE
  v_active UUID;
BEGIN
  v_active := public.ensure_active_session();
  IF v_active <> '44444444-4444-4444-8444-444444444444'::uuid THEN
    RAISE EXCEPTION 'ensure did not claim pre-migration session for B: %', v_active;
  END IF;

  -- Second ensure is idempotent and does not modify the row.
  v_active := public.ensure_active_session();
  IF v_active <> '44444444-4444-4444-8444-444444444444'::uuid THEN
    RAISE EXCEPTION 'second ensure changed B session: %', v_active;
  END IF;

  -- Activating B's newer session only affects B.
  PERFORM set_config('request.jwt.claims',
    '{"sub":"b4000000-0000-4000-8000-000000000002","role":"authenticated","session_id":"55555555-5555-4555-8555-555555555555"}',
    true);
  PERFORM public.activate_user_session();
END;
$$;
RESET ROLE;

SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_a UUID;
  v_b UUID;
BEGIN
  SELECT session_id INTO v_a FROM user_active_sessions
  WHERE user_id = 'a4000000-0000-4000-8000-000000000001';
  SELECT session_id INTO v_b FROM user_active_sessions
  WHERE user_id = 'b4000000-0000-4000-8000-000000000002';
  IF v_a <> '22222222-2222-4222-8222-222222222222'::uuid THEN
    RAISE EXCEPTION 'B changed A active session: %', v_a;
  END IF;
  IF v_b <> '55555555-5555-4555-8555-555555555555'::uuid THEN
    RAISE EXCEPTION 'B activation did not persist: %', v_b;
  END IF;
END;
$$;
RESET ROLE;

-- ------------------------------------------------------------
-- release_user_session only deletes when the session_id matches.
-- ------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a4000000-0000-4000-8000-000000000001","role":"authenticated","session_id":"11111111-1111-4111-8111-111111111111"}',
  true);
DO $$
BEGIN
  -- A's old session cannot release the active s2 row.
  PERFORM public.release_user_session();
END;
$$;
RESET ROLE;

SET LOCAL ROLE service_role;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM user_active_sessions
    WHERE user_id = 'a4000000-0000-4000-8000-000000000001'
      AND session_id = '22222222-2222-4222-8222-222222222222'::uuid
  ) THEN
    RAISE EXCEPTION 'stale session released A active row';
  END IF;
END;
$$;
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a4000000-0000-4000-8000-000000000001","role":"authenticated","session_id":"22222222-2222-4222-8222-222222222222"}',
  true);
DO $$
BEGIN
  PERFORM public.release_user_session();
END;
$$;
RESET ROLE;

SET LOCAL ROLE service_role;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM user_active_sessions
    WHERE user_id = 'a4000000-0000-4000-8000-000000000001'
  ) THEN
    RAISE EXCEPTION 'matching session did not release A row';
  END IF;
END;
$$;
RESET ROLE;

-- ------------------------------------------------------------
-- Missing/invalid claims fail closed in the RPCs.
-- ------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a4000000-0000-4000-8000-000000000001","role":"authenticated"}',
  true);
DO $$
BEGIN
  BEGIN
    PERFORM public.activate_user_session();
    RAISE EXCEPTION 'activate accepted a token without session_id';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;

  BEGIN
    PERFORM public.ensure_active_session();
    RAISE EXCEPTION 'ensure accepted a token without session_id';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;

  BEGIN
    PERFORM public.release_user_session();
    RAISE EXCEPTION 'release accepted a token without session_id';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
END;
$$;

SELECT set_config('request.jwt.claims',
  '{"sub":"a4000000-0000-4000-8000-000000000001","role":"authenticated","session_id":"not-a-uuid"}',
  true);
DO $$
BEGIN
  BEGIN
    PERFORM public.activate_user_session();
    RAISE EXCEPTION 'activate accepted an invalid session_id';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
END;
$$;

SELECT set_config('request.jwt.claims',
  '{"role":"authenticated","session_id":"11111111-1111-4111-8111-111111111111"}',
  true);
DO $$
BEGIN
  BEGIN
    PERFORM public.activate_user_session();
    RAISE EXCEPTION 'activate accepted a token without sub';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;
RESET ROLE;

ROLLBACK;
