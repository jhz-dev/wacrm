-- ============================================================
-- 107_seat_management.sql — asientos por plan + Business híbrido
-- por asiento + downgrade programado a Free.
--
-- Expand-only / idempotente. Asume la migración 106 (pricing-free-seats):
--   * Free max_agents=1 (1 asiento), Starter max_agents=2,
--     Pro max_agents=5, Business max_agents=NULL (híbrido:
--     included_seats=2 + extra_seat_price_cop_monthly=69000 /
--     yearly=690000).
--   * Regla de cupo:
--       - sin suscripción viva (trialing/active/past_due) → NULL
--         (cuenta legacy sin tope, no rompemos usuarios existentes);
--       - plan con max_agents NOT NULL → max_agents;
--       - plan con max_agents IS NULL (Business) → GREATEST(seats,
--         included_seats, 1).
--   * Ocupación = perfiles de la cuenta (owner incluido) +
--     invitaciones pendientes vigentes (accepted_at IS NULL AND
--     expires_at > now()).
--
-- Agrega:
--   1. subscriptions.seats (total asignado; default 1), CHECK >= 1,
--      backfill de suscripciones vivas (fixed → max_agents/included;
--      Business → GREATEST(included_seats, ocupación actual) para no
--      dejar cuentas existentes sin cupo), y columnas de downgrade
--      programado pending_plan_id/pending_plan_at.
--   2. checkout_sessions.seats y billing_invoices.seats (snapshot
--      para resume 3DS y auditoría/facturación).
--   3. start_trial redeclarada: persiste seats del plan (Business
--      trial arranca con 2 asientos incluidos).
--   4. account_seat_limit(uuid) — helper interno (service_role).
--   5. account_seat_state(uuid DEFAULT NULL) — estado de asientos
--      para un miembro de la cuenta (o service_role).
--   6. create_account_invitation(...) — crea invitación reservando
--      asiento de forma atómica (lock accounts FOR UPDATE).
--   7. set_business_seats(integer) — admin+; 2..100 (mínimo
--      included_seats); no baja de la ocupación; lock accounts.
--   8. redeem_invitation(text) — redeclarada desde 104 (data-guard
--      completo, incluido lead_qualifications) + revalidación atómica
--      de asiento antes de mover el perfil.
--   9. schedule_free_downgrade() / cancel_pending_free_downgrade() —
--      owner agenda/cancela Free al final del período/trial.
--  10. apply_scheduled_downgrade(uuid) — service_role (cron): aplica
--      Free al vencer, conserva al owner y sus datos, desvincula a
--      los demás miembros con cuenta personal (no borra auth.users),
--      elimina invitaciones pendientes/usables y limpia la fuente
--      de pago. Sin prorrateo/reembolsos v1.
--
-- Sin tablas nuevas account-scoped: redeem_invitation conserva el
-- data-guard de 104.
-- ============================================================

-- ============================================================
-- 1. Columnas de asientos + downgrade programado
-- ============================================================
ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS seats integer NOT NULL DEFAULT 1;
ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS pending_plan_id text REFERENCES public.plans(id);
ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS pending_plan_at timestamptz;

ALTER TABLE public.subscriptions DROP CONSTRAINT IF EXISTS subscriptions_seats_check;
ALTER TABLE public.subscriptions ADD CONSTRAINT subscriptions_seats_check CHECK (seats >= 1);

-- Backfill idempotente (solo filas todavía en default 1): planes
-- fijos usan max_agents (Starter 2, Pro 5, Free 1); Business usa
-- included_seats o la ocupación actual si es mayor (grandfather:
-- la próxima renovación factura esos asientos).
UPDATE public.subscriptions s
SET seats = CASE
  WHEN p.max_agents IS NOT NULL THEN GREATEST(p.max_agents, 1)
  ELSE GREATEST(
    COALESCE(p.included_seats, 1),
    1,
    (SELECT COUNT(*)::integer FROM public.profiles pr WHERE pr.account_id = s.account_id),
    (SELECT COUNT(*)::integer FROM public.account_invitations ai
      WHERE ai.account_id = s.account_id
        AND ai.accepted_at IS NULL
        AND ai.expires_at > now())
  )
END
FROM public.plans p
WHERE p.id = s.plan_id
  AND s.status IN ('trialing', 'active', 'past_due')
  AND s.seats = 1;

ALTER TABLE public.checkout_sessions ADD COLUMN IF NOT EXISTS seats integer NOT NULL DEFAULT 1;
ALTER TABLE public.checkout_sessions DROP CONSTRAINT IF EXISTS checkout_sessions_seats_check;
ALTER TABLE public.checkout_sessions ADD CONSTRAINT checkout_sessions_seats_check CHECK (seats >= 1);

ALTER TABLE public.billing_invoices ADD COLUMN IF NOT EXISTS seats integer NOT NULL DEFAULT 1;
ALTER TABLE public.billing_invoices DROP CONSTRAINT IF EXISTS billing_invoices_seats_check;
ALTER TABLE public.billing_invoices ADD CONSTRAINT billing_invoices_seats_check CHECK (seats >= 1);

-- ============================================================
-- 2. start_trial: persiste los asientos del plan (106 + seats)
-- ============================================================
CREATE OR REPLACE FUNCTION public.start_trial(target_account_id UUID, target_plan TEXT DEFAULT 'starter')
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_is_free BOOLEAN;
  v_trial_days INTEGER;
  v_included_seats INTEGER;
  v_max_agents INTEGER;
  v_seats INTEGER;
  v_existing UUID;
  sub_id UUID;
BEGIN
  SELECT p.is_free, p.trial_days, p.included_seats, p.max_agents
    INTO v_is_free, v_trial_days, v_included_seats, v_max_agents
  FROM plans p
  WHERE p.id = target_plan AND p.is_active;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'plan desconocido: %', target_plan;
  END IF;

  -- Idempotency: one live subscription per account (partial unique
  -- index). If the account already has one, return it unchanged.
  SELECT s.id INTO v_existing
  FROM subscriptions s
  WHERE s.account_id = target_account_id
    AND s.status IN ('trialing', 'active', 'past_due')
  LIMIT 1;
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  v_seats := GREATEST(COALESCE(v_max_agents, v_included_seats, 1), 1);

  IF v_is_free THEN
    INSERT INTO subscriptions
      (account_id, plan_id, status, trial_ends_at, current_period_start, current_period_end, seats)
    VALUES
      (target_account_id, target_plan, 'active', NULL, now(), now() + interval '1 month', v_seats)
    RETURNING id INTO sub_id;
    RETURN sub_id;
  END IF;

  INSERT INTO subscriptions
    (account_id, plan_id, status, trial_ends_at, current_period_start, current_period_end, seats)
  VALUES
    (target_account_id, target_plan, 'trialing',
     now() + make_interval(days => v_trial_days),
     now(),
     now() + make_interval(days => v_trial_days),
     v_seats)
  RETURNING id INTO sub_id;

  RETURN sub_id;
END
$$;

REVOKE ALL ON FUNCTION public.start_trial(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_trial(UUID, TEXT) TO service_role;

-- ============================================================
-- 3. account_seat_limit — cupo efectivo de la cuenta
--    (service_role / uso interno de las RPCs)
-- ============================================================
CREATE OR REPLACE FUNCTION public.account_seat_limit(target_account_id UUID)
RETURNS INTEGER LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE
    WHEN p.max_agents IS NOT NULL THEN p.max_agents
    ELSE GREATEST(COALESCE(s.seats, 1), COALESCE(p.included_seats, 1), 1)
  END
  FROM public.subscriptions s
  JOIN public.plans p ON p.id = s.plan_id
  WHERE s.account_id = target_account_id
    AND s.status IN ('trialing', 'active', 'past_due')
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.account_seat_limit(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_seat_limit(UUID) TO service_role;

-- ============================================================
-- 4. account_seat_state — estado de asientos para la UI
--    (miembro autenticado de la cuenta o service_role)
-- ============================================================
CREATE OR REPLACE FUNCTION public.account_seat_state(target_account_id UUID DEFAULT NULL)
RETURNS TABLE (
  plan_id text,
  plan_name text,
  status text,
  per_seat boolean,
  seats_purchased integer,
  seat_limit integer,
  members integer,
  pending_invitations integer,
  seats_used integer,
  included_seats integer,
  extra_seat_price_cop_monthly integer,
  extra_seat_price_cop_yearly integer,
  trial_ends_at timestamptz,
  pending_plan_id text,
  pending_plan_at timestamptz,
  is_free boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_own_account_id UUID;
  v_account_id UUID;
  v_is_service BOOLEAN;
BEGIN
  v_is_service := COALESCE(auth.role(), '') = 'service_role'
    OR COALESCE(current_setting('role', true), '') = 'service_role';

  IF v_uid IS NOT NULL THEN
    SELECT p.account_id INTO v_own_account_id
    FROM public.profiles p
    WHERE p.user_id = v_uid;
  END IF;

  IF target_account_id IS NULL OR target_account_id = v_own_account_id THEN
    v_account_id := v_own_account_id;
  ELSE
    IF NOT v_is_service AND NOT public.is_account_member(target_account_id, 'viewer') THEN
      RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
    END IF;
    v_account_id := target_account_id;
  END IF;

  IF v_account_id IS NULL THEN
    IF v_is_service THEN
      RAISE EXCEPTION 'target_account_id is required' USING ERRCODE = '22023';
    END IF;
    RAISE EXCEPTION 'Caller has no account' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    s.plan_id,
    p.name AS plan_name,
    s.status::text AS status,
    COALESCE(p.max_agents IS NULL, false) AS per_seat,
    CASE
      WHEN s.id IS NULL THEN NULL
      WHEN p.max_agents IS NOT NULL THEN p.max_agents
      ELSE GREATEST(COALESCE(s.seats, 1), COALESCE(p.included_seats, 1), 1)
    END AS seats_purchased,
    public.account_seat_limit(v_account_id) AS seat_limit,
    m.cnt AS members,
    i.cnt AS pending_invitations,
    m.cnt + i.cnt AS seats_used,
    COALESCE(p.included_seats, 1) AS included_seats,
    p.extra_seat_price_cop_monthly,
    p.extra_seat_price_cop_yearly,
    s.trial_ends_at,
    s.pending_plan_id,
    s.pending_plan_at,
    COALESCE(p.is_free, false) AS is_free
  FROM (SELECT 1) AS one_row
  LEFT JOIN LATERAL (
    SELECT s0.*
    FROM public.subscriptions s0
    WHERE s0.account_id = v_account_id
      AND s0.status IN ('trialing', 'active', 'past_due')
    LIMIT 1
  ) s ON true
  LEFT JOIN public.plans p ON p.id = s.plan_id
  CROSS JOIN (
    SELECT COUNT(*)::integer AS cnt
    FROM public.profiles pr
    WHERE pr.account_id = v_account_id
  ) m
  CROSS JOIN (
    SELECT COUNT(*)::integer AS cnt
    FROM public.account_invitations ai
    WHERE ai.account_id = v_account_id
      AND ai.accepted_at IS NULL
      AND ai.expires_at > now()
  ) i;
END;
$$;

REVOKE ALL ON FUNCTION public.account_seat_state(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.account_seat_state(UUID) TO authenticated, service_role;

-- ============================================================
-- 5. create_account_invitation — reserva asiento atómicamente
-- ============================================================
CREATE OR REPLACE FUNCTION public.create_account_invitation(
  p_role account_role_enum,
  p_label text,
  p_expires_at timestamptz,
  p_token_hash text
)
RETURNS TABLE (
  id uuid,
  role account_role_enum,
  label text,
  expires_at timestamptz,
  created_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_account_id UUID;
  v_caller_role account_role_enum;
  v_seat_limit INTEGER;
  v_seat_used INTEGER;
  v_id UUID;
  v_created_at TIMESTAMPTZ;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT p.account_id, p.account_role
    INTO v_account_id, v_caller_role
  FROM public.profiles p
  WHERE p.user_id = v_uid;

  IF v_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no account' USING ERRCODE = '42501';
  END IF;
  IF v_caller_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'This action requires the admin role or higher' USING ERRCODE = '42501';
  END IF;
  IF p_role IS NULL OR p_role = 'owner' THEN
    RAISE EXCEPTION 'Invalid invitation role' USING ERRCODE = '22023';
  END IF;
  IF p_expires_at IS NULL OR p_expires_at <= now() THEN
    RAISE EXCEPTION 'Invitation expiry must be in the future' USING ERRCODE = '22023';
  END IF;
  IF p_token_hash IS NULL OR btrim(p_token_hash) = '' THEN
    RAISE EXCEPTION 'Invitation token hash is required' USING ERRCODE = '22023';
  END IF;
  IF p_label IS NOT NULL AND char_length(p_label) > 80 THEN
    RAISE EXCEPTION 'Invitation label is too long' USING ERRCODE = '22023';
  END IF;

  -- Serializa creación de invitaciones y canjes de la misma cuenta.
  PERFORM 1 FROM public.accounts a WHERE a.id = v_account_id FOR UPDATE;

  v_seat_limit := public.account_seat_limit(v_account_id);
  IF v_seat_limit IS NOT NULL THEN
    SELECT (
      (SELECT COUNT(*)::integer FROM public.profiles pr WHERE pr.account_id = v_account_id)
      + (SELECT COUNT(*)::integer FROM public.account_invitations ai
          WHERE ai.account_id = v_account_id
            AND ai.accepted_at IS NULL
            AND ai.expires_at > now())
    ) INTO v_seat_used;

    IF v_seat_used >= v_seat_limit THEN
      RAISE EXCEPTION 'seat_limit_reached'
        USING ERRCODE = 'P0001',
              DETAIL = json_build_object(
                'limit', v_seat_limit,
                'used', v_seat_used,
                'plan', (SELECT p.name FROM public.subscriptions s JOIN public.plans p ON p.id = s.plan_id
                         WHERE s.account_id = v_account_id
                           AND s.status IN ('trialing', 'active', 'past_due')
                         LIMIT 1)
              )::text;
    END IF;
  END IF;

  INSERT INTO public.account_invitations
    (account_id, token_hash, role, created_by_user_id, label, expires_at)
  VALUES
    (v_account_id, p_token_hash, p_role, v_uid, p_label, p_expires_at)
  RETURNING public.account_invitations.id, public.account_invitations.created_at
    INTO v_id, v_created_at;

  RETURN QUERY SELECT v_id, p_role, p_label, p_expires_at, v_created_at;
END;
$$;

REVOKE ALL ON FUNCTION public.create_account_invitation(account_role_enum, TEXT, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_account_invitation(account_role_enum, TEXT, TIMESTAMPTZ, TEXT) TO authenticated;

-- ============================================================
-- 6. set_business_seats — cambiar asientos Business (admin+)
-- ============================================================
CREATE OR REPLACE FUNCTION public.set_business_seats(p_seats INTEGER)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_account_id UUID;
  v_caller_role account_role_enum;
  v_sub public.subscriptions%ROWTYPE;
  v_plan public.plans%ROWTYPE;
  v_included INTEGER;
  v_seat_used INTEGER;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT p.account_id, p.account_role
    INTO v_account_id, v_caller_role
  FROM public.profiles p
  WHERE p.user_id = v_uid;

  IF v_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no account' USING ERRCODE = '42501';
  END IF;
  IF v_caller_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'This action requires the admin role or higher' USING ERRCODE = '42501';
  END IF;

  IF p_seats IS NULL OR p_seats < 1 OR p_seats > 100 THEN
    RAISE EXCEPTION 'invalid_seats' USING ERRCODE = 'P0001';
  END IF;

  PERFORM 1 FROM public.accounts a WHERE a.id = v_account_id FOR UPDATE;

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.account_id = v_account_id
    AND s.status IN ('trialing', 'active', 'past_due')
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_per_seat_plan' USING ERRCODE = 'P0001';
  END IF;

  SELECT p.* INTO v_plan FROM public.plans p WHERE p.id = v_sub.plan_id;
  IF NOT FOUND OR v_plan.max_agents IS NOT NULL
     OR v_plan.extra_seat_price_cop_monthly IS NULL THEN
    RAISE EXCEPTION 'not_per_seat_plan' USING ERRCODE = 'P0001';
  END IF;

  IF v_sub.status NOT IN ('trialing', 'active') THEN
    RAISE EXCEPTION 'seat_change_not_allowed' USING ERRCODE = 'P0001';
  END IF;
  IF v_sub.status = 'trialing'
     AND (v_sub.trial_ends_at IS NULL OR v_sub.trial_ends_at <= now()) THEN
    RAISE EXCEPTION 'seat_change_not_allowed' USING ERRCODE = 'P0001';
  END IF;

  v_included := GREATEST(COALESCE(v_plan.included_seats, 1), 1);
  IF p_seats < v_included THEN
    RAISE EXCEPTION 'seats_below_included'
      USING ERRCODE = 'P0001',
            DETAIL = json_build_object('included', v_included)::text;
  END IF;

  SELECT (
    (SELECT COUNT(*)::integer FROM public.profiles pr WHERE pr.account_id = v_account_id)
    + (SELECT COUNT(*)::integer FROM public.account_invitations ai
        WHERE ai.account_id = v_account_id
          AND ai.accepted_at IS NULL
          AND ai.expires_at > now())
  ) INTO v_seat_used;

  IF p_seats < v_seat_used THEN
    RAISE EXCEPTION 'seats_below_usage'
      USING ERRCODE = 'P0001',
            DETAIL = json_build_object('used', v_seat_used, 'seats', p_seats)::text;
  END IF;

  UPDATE public.subscriptions
  SET seats = p_seats
  WHERE id = v_sub.id;

  RETURN p_seats;
END;
$$;

REVOKE ALL ON FUNCTION public.set_business_seats(INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_business_seats(INTEGER) TO authenticated;

-- ============================================================
-- 7. redeem_invitation — base 104 (data-guard completo) +
--    revalidación atómica de asiento antes de mover el perfil.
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

-- ============================================================
-- 8. schedule_free_downgrade / cancel_pending_free_downgrade
--    (owner) — agenda o cancela Free al final del período/trial.
-- ============================================================
CREATE OR REPLACE FUNCTION public.schedule_free_downgrade()
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_account_id UUID;
  v_caller_role account_role_enum;
  v_sub public.subscriptions%ROWTYPE;
  v_plan public.plans%ROWTYPE;
  v_at TIMESTAMPTZ;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT p.account_id, p.account_role
    INTO v_account_id, v_caller_role
  FROM public.profiles p
  WHERE p.user_id = v_uid;

  IF v_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no account' USING ERRCODE = '42501';
  END IF;
  IF v_caller_role <> 'owner' THEN
    RAISE EXCEPTION 'Only the account owner can schedule a downgrade' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.accounts a WHERE a.id = v_account_id FOR UPDATE;

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.account_id = v_account_id
    AND s.status IN ('trialing', 'active', 'past_due')
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'no_live_subscription' USING ERRCODE = 'P0001';
  END IF;

  SELECT p.* INTO v_plan FROM public.plans p WHERE p.id = v_sub.plan_id;
  IF v_plan.is_free THEN
    RAISE EXCEPTION 'already_free' USING ERRCODE = 'P0001';
  END IF;

  IF v_sub.pending_plan_id = 'free' THEN
    RETURN COALESCE(v_sub.pending_plan_at, v_sub.current_period_end);
  END IF;

  v_at := CASE
    WHEN v_sub.status = 'trialing' THEN COALESCE(v_sub.trial_ends_at, v_sub.current_period_end)
    ELSE v_sub.current_period_end
  END;
  IF v_at IS NULL OR v_at < now() THEN
    v_at := now();
  END IF;

  UPDATE public.subscriptions
  SET pending_plan_id = 'free',
      pending_plan_at = v_at
  WHERE id = v_sub.id;

  RETURN v_at;
END;
$$;

REVOKE ALL ON FUNCTION public.schedule_free_downgrade() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.schedule_free_downgrade() TO authenticated;

CREATE OR REPLACE FUNCTION public.cancel_pending_free_downgrade()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_account_id UUID;
  v_caller_role account_role_enum;
  v_sub public.subscriptions%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT p.account_id, p.account_role
    INTO v_account_id, v_caller_role
  FROM public.profiles p
  WHERE p.user_id = v_uid;

  IF v_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no account' USING ERRCODE = '42501';
  END IF;
  IF v_caller_role <> 'owner' THEN
    RAISE EXCEPTION 'Only the account owner can cancel a downgrade' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.accounts a WHERE a.id = v_account_id FOR UPDATE;

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.account_id = v_account_id
    AND s.status IN ('trialing', 'active', 'past_due')
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND OR v_sub.pending_plan_id IS NULL THEN
    RETURN false;
  END IF;

  UPDATE public.subscriptions
  SET pending_plan_id = NULL,
      pending_plan_at = NULL
  WHERE id = v_sub.id;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.cancel_pending_free_downgrade() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_pending_free_downgrade() TO authenticated;

-- ============================================================
-- 9. apply_scheduled_downgrade — aplica Free al vencer (cron)
--    service_role only. Conserva al owner y los datos de la cuenta;
--    desvincula a los demás miembros con cuenta personal (detach,
--    sin borrar auth.users); elimina invitaciones pendientes y
--    fuente de pago; limpia pending_*.
-- ============================================================
CREATE OR REPLACE FUNCTION public.apply_scheduled_downgrade(p_subscription_id UUID)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sub public.subscriptions%ROWTYPE;
  v_owner_user_id UUID;
  v_member RECORD;
BEGIN
  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.id = p_subscription_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription not found' USING ERRCODE = '22023';
  END IF;
  IF v_sub.pending_plan_id IS NULL THEN
    RAISE EXCEPTION 'no_pending_downgrade' USING ERRCODE = 'P0001';
  END IF;
  IF v_sub.pending_plan_id <> 'free' THEN
    RAISE EXCEPTION 'unsupported_pending_plan' USING ERRCODE = 'P0001';
  END IF;
  IF v_sub.pending_plan_at IS NOT NULL AND v_sub.pending_plan_at > now() THEN
    RAISE EXCEPTION 'downgrade_not_due' USING ERRCODE = 'P0001';
  END IF;

  PERFORM 1 FROM public.accounts a WHERE a.id = v_sub.account_id FOR UPDATE;

  SELECT a.owner_user_id INTO v_owner_user_id
  FROM public.accounts a
  WHERE a.id = v_sub.account_id;

  IF v_owner_user_id IS NULL THEN
    RAISE EXCEPTION 'Account owner not found' USING ERRCODE = '22023';
  END IF;

  -- Desvincula a todos los miembros que no son el owner: se les crea
  -- una cuenta personal y pierden acceso a esta cuenta. No se borra
  -- auth.users ni ningún dato de la cuenta original.
  FOR v_member IN
    SELECT p.user_id
    FROM public.profiles p
    WHERE p.account_id = v_sub.account_id
      AND p.user_id <> v_owner_user_id
    ORDER BY p.user_id
  LOOP
    PERFORM public.detach_member_to_personal_account(v_member.user_id, v_sub.account_id);
  END LOOP;

  -- El owner siempre conserva el acceso y el rol owner.
  UPDATE public.profiles
  SET account_role = 'owner'
  WHERE account_id = v_sub.account_id
    AND user_id = v_owner_user_id;

  -- Invitaciones no aceptadas ya no pueden canjearse con cupo Free=1.
  DELETE FROM public.account_invitations
  WHERE account_id = v_sub.account_id
    AND accepted_at IS NULL;

  -- Anula invoices abiertas del plan anterior para que un PSE tardío
  -- no reactive el plan pago tras el downgrade.
  UPDATE public.billing_invoices
  SET status = 'void',
      failure_code = 'VOIDED: downgraded to free'
  WHERE account_id = v_sub.account_id
    AND status = 'open';

  UPDATE public.subscriptions
  SET plan_id = 'free',
      status = 'active',
      seats = 1,
      trial_ends_at = NULL,
      current_period_start = now(),
      current_period_end = now() + interval '1 month',
      cancel_at_period_end = false,
      pending_plan_id = NULL,
      pending_plan_at = NULL,
      gateway_source_token = NULL
  WHERE id = v_sub.id;

  RETURN v_sub.account_id;
END;
$$;

REVOKE ALL ON FUNCTION public.apply_scheduled_downgrade(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_scheduled_downgrade(UUID) TO service_role;
