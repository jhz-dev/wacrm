-- ============================================================
-- 114_admin_app.sql — Chatteo admin app foundation
-- (admin-app Slice 1: platform admins + admin audit ledger).
--
-- Expand-only / idempotent. Adds:
--   1. platform_admins — allow-list of Supabase Auth users with a
--      platform-level role (superadmin | support | viewer). Tenant
--      roles (profiles.account_role) never grant admin access.
--   2. admin_audit_log — append-only audit trail for mutations made
--      from the admin app (flags, rules, account overrides, platform
--      admins). Complements feature_flag_audit (migration 112).
--
-- Both tables are server-only: RLS enabled with zero policies, no
-- privileges for PUBLIC/anon/authenticated, full DML for service_role.
-- They are NOT account-scoped, so there is no redeem_invitation
-- data-guard entry. No admin emails are seeded here; see
-- docs/admin-app.md for the bootstrap SQL that promotes an existing
-- auth user by email.
-- ============================================================

-- ============================================================
-- 1. Platform admins
-- ============================================================
CREATE TABLE IF NOT EXISTS public.platform_admins (
  user_id    uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role       text NOT NULL
             CONSTRAINT platform_admins_role_check
             CHECK (role IN ('superadmin', 'support', 'viewer')),
  notes      text,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS set_updated_at ON public.platform_admins;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.platform_admins
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- 2. Admin audit ledger
-- ============================================================
CREATE TABLE IF NOT EXISTS public.admin_audit_log (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  action        text NOT NULL,
  entity        text NOT NULL,
  entity_key    text,
  before        jsonb,
  after         jsonb,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created_at
  ON public.admin_audit_log (created_at DESC);

-- ============================================================
-- 3. Access model: RLS on, zero policies, service_role only
-- ============================================================
ALTER TABLE public.platform_admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_audit_log ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.platform_admins FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.admin_audit_log FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.platform_admins TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.admin_audit_log TO service_role;
