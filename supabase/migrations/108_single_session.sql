-- ============================================================
-- 108_single_session.sql — one active session per user.
--
-- Expand-only and idempotent. Tracks the session_id claim of the
-- user's latest authenticated session in auth.users. The middleware
-- compares the JWT session_id claim against this row to evict older
-- devices. Rows are keyed by user_id (one row per user, no growth) and
-- cascade when the auth user is deleted.
--
-- Access model:
--   * RLS enabled with no client policies.
--   * anon/authenticated have no table privileges; only SECURITY
--     DEFINER RPCs below derive identity from auth.uid() and the
--     session_id claim from auth.jwt(). service_role may read/write
--     the table directly for operations/tests.
--   * RPCs are self-scoped: callers can only touch their own row.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.user_active_sessions (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  session_id uuid NOT NULL,
  activated_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  user_agent text,
  ip_hash text
);

ALTER TABLE public.user_active_sessions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.user_active_sessions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.user_active_sessions TO service_role;

-- ============================================================
-- activate_user_session — last login wins.
-- Upserts only when the session_id actually changes, so repeated
-- calls from the same device are idempotent and do not rewrite the
-- activation timestamp.
-- ============================================================
CREATE OR REPLACE FUNCTION public.activate_user_session()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_sid_text text := auth.jwt() ->> 'session_id';
  v_sid uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  IF v_sid_text IS NULL
     OR v_sid_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'Invalid session_id claim' USING ERRCODE = '22023';
  END IF;

  v_sid := v_sid_text::uuid;

  INSERT INTO public.user_active_sessions
    (user_id, session_id, activated_at, updated_at, last_seen_at)
  VALUES
    (v_uid, v_sid, now(), now(), now())
  ON CONFLICT (user_id) DO UPDATE
  SET session_id = EXCLUDED.session_id,
      activated_at = now(),
      updated_at = now(),
      last_seen_at = now()
  WHERE public.user_active_sessions.session_id IS DISTINCT FROM EXCLUDED.session_id;
END;
$$;

REVOKE ALL ON FUNCTION public.activate_user_session() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.activate_user_session() TO authenticated, service_role;

-- ============================================================
-- ensure_active_session — return the currently active session_id.
-- If the user has no row yet (pre-migration session or a callback
-- that could not activate), claims it with the caller's session_id
-- without overwriting an existing (possibly newer) session. Returns
-- the UUID stored in user_active_sessions; the middleware compares it
-- with the caller's JWT claim.
-- ============================================================
CREATE OR REPLACE FUNCTION public.ensure_active_session()
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_sid_text text := auth.jwt() ->> 'session_id';
  v_sid uuid;
  v_active uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  IF v_sid_text IS NULL
     OR v_sid_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'Invalid session_id claim' USING ERRCODE = '22023';
  END IF;

  v_sid := v_sid_text::uuid;

  INSERT INTO public.user_active_sessions
    (user_id, session_id, activated_at, updated_at, last_seen_at)
  VALUES
    (v_uid, v_sid, now(), now(), now())
  ON CONFLICT (user_id) DO NOTHING;

  SELECT session_id
    INTO v_active
  FROM public.user_active_sessions
  WHERE user_id = v_uid
  FOR SHARE;

  RETURN v_active;
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_active_session() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ensure_active_session() TO authenticated, service_role;

-- ============================================================
-- release_user_session — optional logout cleanup.
-- Deletes the caller's row only when it still belongs to the
-- caller's current session; another device's active session cannot be
-- released. Not required for correctness (activate overwrites).
-- ============================================================
CREATE OR REPLACE FUNCTION public.release_user_session()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_sid_text text := auth.jwt() ->> 'session_id';
  v_sid uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  IF v_sid_text IS NULL
     OR v_sid_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'Invalid session_id claim' USING ERRCODE = '22023';
  END IF;

  v_sid := v_sid_text::uuid;

  DELETE FROM public.user_active_sessions
  WHERE user_id = v_uid
    AND session_id = v_sid;
END;
$$;

REVOKE ALL ON FUNCTION public.release_user_session() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_user_session() TO authenticated, service_role;
