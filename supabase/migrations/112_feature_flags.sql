-- ============================================================
-- 112_feature_flags.sql — DB-backed feature flags + plan entitlements
-- (feature-flags Slice A: foundation only; runtime wiring is Slice B).
--
-- Expand-only / idempotent. Adds:
--   1. Plan entitlements: features, plan_features,
--      account_feature_overrides.
--   2. Rollout/kill-switch flags: feature_flags, feature_flag_rules.
--   3. Audit ledger: feature_flag_audit + generic JSONB audit trigger
--      on feature_flags, feature_flag_rules, plan_features and
--      account_feature_overrides.
--   4. RPC account_has_feature(uuid,text) (service_role only) and
--      account_has_module(uuid,text) redeclared to delegate to it.
--   5. redeem_invitation redeclared from 107 keeping seats + full
--      data-guard, adding account_feature_overrides.
--   6. Idempotent seed: 5 modules + 3 payment capabilities,
--      plan_features matrix derived from plans.modules, and the 11
--      existing product flags with their current production defaults.
--
-- All six tables are server-only: RLS enabled with no policies,
-- no privileges for PUBLIC/anon/authenticated, full DML for
-- service_role. Admin changes happen through SQL/service role until
-- the admin UI exists (docs/feature-flags.md).
-- ============================================================

-- ============================================================
-- 1. Entitlements (feature catalog + plan matrix + overrides)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.features (
  key         text PRIMARY KEY,
  name        text NOT NULL,
  description text,
  kind        text NOT NULL DEFAULT 'capability'
              CONSTRAINT features_kind_check
              CHECK (kind IN ('module', 'capability')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.plan_features (
  plan_id     text NOT NULL REFERENCES public.plans(id) ON DELETE CASCADE,
  feature_key text NOT NULL REFERENCES public.features(key) ON DELETE CASCADE,
  enabled     boolean NOT NULL DEFAULT true,
  limit_value integer,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (plan_id, feature_key)
);

CREATE TABLE IF NOT EXISTS public.account_feature_overrides (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  feature_key text NOT NULL REFERENCES public.features(key) ON DELETE CASCADE,
  enabled     boolean NOT NULL,
  limit_value integer,
  reason      text,
  expires_at  timestamptz,
  granted_by  uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT account_feature_overrides_account_feature_key
    UNIQUE (account_id, feature_key)
);

CREATE INDEX IF NOT EXISTS idx_account_feature_overrides_account
  ON public.account_feature_overrides (account_id);

-- ============================================================
-- 2. Feature flags + rules
-- ============================================================
CREATE TABLE IF NOT EXISTS public.feature_flags (
  key             text PRIMARY KEY,
  name            text NOT NULL,
  description     text,
  default_enabled boolean NOT NULL DEFAULT false,
  status          text NOT NULL DEFAULT 'active'
                  CONSTRAINT feature_flags_status_check
                  CHECK (status IN ('active', 'archived')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  updated_by      uuid REFERENCES auth.users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS public.feature_flag_rules (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  flag_key           text NOT NULL REFERENCES public.feature_flags(key) ON DELETE CASCADE,
  priority           integer NOT NULL DEFAULT 0,
  subject_type       text NOT NULL
                     CONSTRAINT feature_flag_rules_subject_type_check
                     CHECK (subject_type IN ('global', 'user', 'account', 'plan', 'rollout')),
  subject_id         text,
  enabled            boolean NOT NULL,
  rollout_percentage integer
                     CONSTRAINT feature_flag_rules_rollout_percentage_check
                     CHECK (rollout_percentage BETWEEN 0 AND 100),
  starts_at          timestamptz,
  ends_at            timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT feature_flag_rules_subject_coherence_check
    CHECK (
      (subject_type = 'global' AND subject_id IS NULL AND rollout_percentage IS NULL)
      OR (subject_type = 'rollout' AND subject_id IS NULL AND rollout_percentage IS NOT NULL)
      OR (subject_type IN ('user', 'account', 'plan') AND subject_id IS NOT NULL AND rollout_percentage IS NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_feature_flag_rules_flag_key
  ON public.feature_flag_rules (flag_key);

-- ============================================================
-- 3. Audit ledger
-- ============================================================
CREATE TABLE IF NOT EXISTS public.feature_flag_audit (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity        text NOT NULL
                CONSTRAINT feature_flag_audit_entity_check
                CHECK (entity IN ('flag', 'rule', 'plan_feature', 'account_override')),
  entity_key    text NOT NULL,
  action        text NOT NULL
                CONSTRAINT feature_flag_audit_action_check
                CHECK (action IN ('insert', 'update', 'delete')),
  actor_user_id uuid,
  before        jsonb,
  after         jsonb,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- ============================================================
-- 4. updated_at triggers (reuse the shared helper from 001)
-- ============================================================
DROP TRIGGER IF EXISTS set_updated_at ON public.features;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.features
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS set_updated_at ON public.plan_features;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.plan_features
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS set_updated_at ON public.account_feature_overrides;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.account_feature_overrides
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS set_updated_at ON public.feature_flags;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.feature_flags
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS set_updated_at ON public.feature_flag_rules;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.feature_flag_rules
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- 5. Generic JSONB audit trigger
-- entity_key:
--   flag             -> feature_flags.key
--   rule             -> feature_flag_rules.id
--   plan_feature     -> plan_id:feature_key
--   account_override -> account_id:feature_key
-- ============================================================
CREATE OR REPLACE FUNCTION public.feature_flag_audit_trigger()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_entity text := TG_ARGV[0];
  v_action text;
  v_before jsonb;
  v_after jsonb;
  v_row jsonb;
  v_entity_key text;
  v_actor uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_action := 'insert';
    v_after := to_jsonb(NEW);
  ELSIF TG_OP = 'UPDATE' THEN
    v_action := 'update';
    v_before := to_jsonb(OLD);
    v_after := to_jsonb(NEW);
  ELSE
    v_action := 'delete';
    v_before := to_jsonb(OLD);
  END IF;

  v_row := COALESCE(v_after, v_before);
  v_entity_key := CASE v_entity
    WHEN 'flag' THEN v_row ->> 'key'
    WHEN 'rule' THEN v_row ->> 'id'
    WHEN 'plan_feature' THEN (v_row ->> 'plan_id') || ':' || (v_row ->> 'feature_key')
    WHEN 'account_override' THEN (v_row ->> 'account_id') || ':' || (v_row ->> 'feature_key')
    ELSE NULL
  END;

  BEGIN
    v_actor := auth.uid();
  EXCEPTION WHEN OTHERS THEN
    v_actor := NULL;
  END;

  INSERT INTO public.feature_flag_audit
    (entity, entity_key, action, actor_user_id, before, after)
  VALUES
    (v_entity, v_entity_key, v_action, v_actor, v_before, v_after);

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.feature_flag_audit_trigger()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.feature_flag_audit_trigger() TO service_role;

DROP TRIGGER IF EXISTS feature_flag_audit ON public.feature_flags;
CREATE TRIGGER feature_flag_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.feature_flags
  FOR EACH ROW EXECUTE FUNCTION public.feature_flag_audit_trigger('flag');

DROP TRIGGER IF EXISTS feature_flag_audit ON public.feature_flag_rules;
CREATE TRIGGER feature_flag_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.feature_flag_rules
  FOR EACH ROW EXECUTE FUNCTION public.feature_flag_audit_trigger('rule');

DROP TRIGGER IF EXISTS feature_flag_audit ON public.plan_features;
CREATE TRIGGER feature_flag_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.plan_features
  FOR EACH ROW EXECUTE FUNCTION public.feature_flag_audit_trigger('plan_feature');

DROP TRIGGER IF EXISTS feature_flag_audit ON public.account_feature_overrides;
CREATE TRIGGER feature_flag_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.account_feature_overrides
  FOR EACH ROW EXECUTE FUNCTION public.feature_flag_audit_trigger('account_override');

-- ============================================================
-- 6. Access model: RLS on, zero policies, service_role only
-- ============================================================
ALTER TABLE public.features ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plan_features ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.account_feature_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feature_flags ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feature_flag_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feature_flag_audit ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.features FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.plan_features FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.account_feature_overrides FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.feature_flags FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.feature_flag_rules FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.feature_flag_audit FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.features TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.plan_features TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.account_feature_overrides TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.feature_flags TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.feature_flag_rules TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.feature_flag_audit TO service_role;

-- ============================================================
-- 7. RPCs
-- Precedence: live account override (expires_at null or > now())
--             > plan_features of the live subscription
--               (active, or trialing with trial_ends_at > now())
--             > false.
-- ============================================================
CREATE OR REPLACE FUNCTION public.account_has_feature(
  target_account_id uuid,
  target_feature_key text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (
      SELECT o.enabled
      FROM public.account_feature_overrides o
      WHERE o.account_id = target_account_id
        AND o.feature_key = target_feature_key
        AND (o.expires_at IS NULL OR o.expires_at > now())
      LIMIT 1
    ),
    (
      SELECT pf.enabled
      FROM public.subscriptions s
      JOIN public.plan_features pf
        ON pf.plan_id = s.plan_id
       AND pf.feature_key = target_feature_key
      WHERE s.account_id = target_account_id
        AND s.status IN ('trialing', 'active')
        AND (s.status <> 'trialing' OR s.trial_ends_at > now())
      ORDER BY (s.status = 'active') DESC, s.current_period_end DESC
      LIMIT 1
    ),
    false
  );
$$;

REVOKE ALL ON FUNCTION public.account_has_feature(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_has_feature(uuid, text) TO service_role;

-- Legacy module gate delegates to the entitlement matrix. plans.modules
-- stays as a legacy catalog column synchronized by the seed below.
CREATE OR REPLACE FUNCTION public.account_has_module(
  target_account_id uuid,
  target_module text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.account_has_feature(target_account_id, target_module);
$$;

REVOKE ALL ON FUNCTION public.account_has_module(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_has_module(uuid, text) TO service_role;

-- ============================================================
-- 8. Seed catalog, plan matrix and existing product flags
-- ============================================================
INSERT INTO public.features (key, name, description, kind) VALUES
  ('crm_ai', 'IA conversacional', 'Módulo de IA conversacional para atención y seguimiento.', 'module'),
  ('collections', 'Cobranza', 'Módulo de cobranza y recordatorios de pago.', 'module'),
  ('scheduling', 'Agendamiento', 'Módulo de agendamiento, calendario y recordatorios.', 'module'),
  ('dian', 'Facturación DIAN', 'Módulo de facturación electrónica DIAN.', 'module'),
  ('parser', 'Parser de documentos', 'Módulo de extracción y revisión de documentos.', 'module'),
  ('payments.wompi_byoa', 'Pagos Wompi BYOA', 'Cobros con la cuenta propia de Wompi del negocio.', 'capability'),
  ('payments.bank_transfer', 'Transferencia bancaria', 'Cobros mediante transferencia bancaria y conciliación.', 'capability'),
  ('payments.receipt_review', 'Revisión de comprobantes', 'Revisión de comprobantes de pago enviados por clientes.', 'capability')
ON CONFLICT (key) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  kind = EXCLUDED.kind
WHERE public.features.name IS DISTINCT FROM EXCLUDED.name
   OR public.features.description IS DISTINCT FROM EXCLUDED.description
   OR public.features.kind IS DISTINCT FROM EXCLUDED.kind;

-- Full plan × feature matrix. Modules mirror plans.modules (legacy
-- catalog); payment capabilities are available on paid plans only.
INSERT INTO public.plan_features (plan_id, feature_key, enabled)
SELECT
  p.id,
  f.key,
  CASE
    WHEN f.kind = 'module' THEN f.key = ANY (p.modules)
    WHEN f.kind = 'capability' AND f.key LIKE 'payments.%'
      THEN p.id IN ('starter', 'pro', 'business')
    ELSE false
  END
FROM public.plans p
CROSS JOIN public.features f
ON CONFLICT (plan_id, feature_key) DO UPDATE
SET enabled = EXCLUDED.enabled
WHERE public.plan_features.enabled IS DISTINCT FROM EXCLUDED.enabled;

-- 11 existing product flags seeded with their CURRENT PRODUCTION
-- defaults. DO NOTHING keeps admin edits if the migration is re-run.
-- Registry fail-safe defaults live in libs/feature-flags and differ
-- for flags whose code default is fail-closed (parser, dian,
-- single_session, ai_quota, scheduling_deposits).
INSERT INTO public.feature_flags (key, name, description, default_enabled) VALUES
  ('scheduling_enabled', 'Scheduling module enabled',
   'Global kill switch for the scheduling module (dashboard, AI tools, cron, portal writes).', true),
  ('scheduling_google_sync_enabled', 'Google Calendar sync enabled',
   'Enables Google Calendar connect/callback/webhook and calendar sync for scheduling staff.', false),
  ('scheduling_deposits_enabled', 'Scheduling deposits enabled',
   'Enables Wompi BYOA deposit collection for scheduling services.', true),
  ('parser_enabled', 'Document parser enabled',
   'Global kill switch for the document parser module.', true),
  ('dian_enabled', 'DIAN invoicing enabled',
   'Global kill switch for electronic invoicing via DIAN.', true),
  ('dian_email_enabled', 'DIAN email delivery enabled',
   'Enables email delivery of DIAN invoices through Resend.', false),
  ('single_session_enforced', 'Single session enforcement enabled',
   'Enforces one active session per user across devices.', true),
  ('conversation_send_enforcement', 'Conversation send enforcement enabled',
   'Blocks outbound sends when the account exceeds its monthly conversation quota.', true),
  ('ai_quota_enforcement', 'AI quota enforcement enabled',
   'Blocks AI replies when the account exhausts its monthly AI conversation quota.', true),
  ('ai_breaker_enabled', 'AI circuit breaker enabled',
   'Trips the AI circuit breaker after repeated provider failures.', true),
  ('ai_addon_packs_enabled', 'AI add-on packs enabled',
   'Allows purchasing one-time AI conversation add-on packs on Starter and Pro.', true)
ON CONFLICT (key) DO NOTHING;

-- ============================================================
-- 9. redeem_invitation — base 107 (data-guard completo + seats) +
--    account_feature_overrides.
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
  v_seat_limit INTEGER;
  v_seat_used INTEGER;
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
    UNION ALL SELECT 1 FROM ai_addon_purchases WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_settings WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_services WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_staff WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_service_staff WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_availability_rules WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_time_off WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM appointments WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM appointment_events WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM appointment_reminders WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM calendar_integrations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM calendar_busy_blocks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM parser_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM parser_document_lines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM parser_exports WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM dian_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM dian_contact_profiles WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM dian_invoices WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM dian_invoice_items WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM dian_events WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM dian_outbox WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM lead_qualifications WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM account_feature_overrides WHERE account_id = v_old_account_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  -- Revalidación atómica de asiento: lock de la cuenta destino (mismo
  -- lock que create_account_invitation/set_business_seats) y conteo
  -- de miembros + otras invitaciones pendientes vigentes (excluye la
  -- propia invitación). Si no hay cupo, la transacción aborta y la
  -- invitación NO queda aceptada.
  PERFORM 1 FROM public.accounts a WHERE a.id = v_inv.account_id FOR UPDATE;

  v_seat_limit := public.account_seat_limit(v_inv.account_id);
  IF v_seat_limit IS NOT NULL THEN
    SELECT (
      (SELECT COUNT(*)::integer FROM public.profiles pr WHERE pr.account_id = v_inv.account_id)
      + (SELECT COUNT(*)::integer FROM public.account_invitations ai
          WHERE ai.account_id = v_inv.account_id
            AND ai.accepted_at IS NULL
            AND ai.expires_at > now()
            AND ai.id <> v_inv.id)
    ) INTO v_seat_used;

    IF v_seat_used >= v_seat_limit THEN
      RAISE EXCEPTION 'seat_limit_reached'
        USING ERRCODE = 'P0001',
              DETAIL = json_build_object(
                'limit', v_seat_limit,
                'used', v_seat_used,
                'required', v_seat_used + 1
              )::text;
    END IF;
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
