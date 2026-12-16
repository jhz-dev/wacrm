-- ============================================================
-- 106_pricing_free_seats.sql — catálogo comercial Free + Business
-- híbrido (base con asientos incluidos + precio de asiento extra) +
-- política BYOK solo Business + packs IA habilitados por plan.
--
-- Expand-only / idempotente:
--  - `plans` suma:
--      * is_free                      plan gratuito (sin trial ni cobro)
--      * allow_byok                   BYOK permitido solo en Business
--      * allow_ai_packs               packs IA comprables (Starter/Pro)
--      * trial_days                   días de prueba (0 = sin trial)
--      * included_seats               asientos incluidos en la base
--      * extra_seat_price_cop_monthly / extra_seat_price_cop_yearly
--  - Seed del catálogo comercial aprobado 2026-12-16:
--      * Free      $0       crm_ai, 1 usuario, 50 conv WhatsApp,
--                  5 conv IA, 10 resp/conv, trial 0, sin BYOK/packs
--      * Starter   $90.000  crm_ai+collections, 2 usuarios,
--                  200 conv WhatsApp, 30 conv IA, 10 resp/conv,
--                  trial 15 días, packs IA permitidos
--      * Pro       $150.000 crm_ai+collections+scheduling, 5 usuarios,
--                  500 conv WhatsApp, 100 conv IA, 10 resp/conv,
--                  trial 20 días, packs IA permitidos
--      * Business  $249.000/2.490.000 híbrido: incluye 2 asientos;
--                  asiento extra $69.000/mes o $690.000/año; todos los
--                  módulos; WhatsApp ilimitado; IA ilimitada fair-use
--                  (10.000 respuestas/mes); 10 resp/conv (override
--                  1..50); trial 20 días; BYOK permitido; sin packs.
--  - `billing_invoices.plan_id`: plan destino de la factura para que
--    el webhook active upgrades (especialmente PSE pendiente) sin
--    quedarse con el plan anterior.
--  - `start_trial`: usa `plans.trial_days` y, si el plan es free,
--    crea una suscripción `active` rodante de 1 mes (sin trial,
--    sin vencimiento, sin tarjeta). Idempotente: si la cuenta ya
--    tiene una suscripción viva devuelve su id.
--  - `account_allows_byok(uuid)`: true solo si la cuenta tiene una
--    suscripción viva (active o trial vigente) de un plan con
--    allow_byok = true. SECURITY DEFINER, solo service_role.
-- ============================================================

-- ============================================================
-- 1. Columnas de catálogo y factura
-- ============================================================
ALTER TABLE plans ADD COLUMN IF NOT EXISTS is_free boolean NOT NULL DEFAULT false;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS allow_byok boolean NOT NULL DEFAULT false;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS allow_ai_packs boolean NOT NULL DEFAULT false;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS trial_days integer NOT NULL DEFAULT 0;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS included_seats integer NOT NULL DEFAULT 1;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS extra_seat_price_cop_monthly integer;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS extra_seat_price_cop_yearly integer;

ALTER TABLE plans DROP CONSTRAINT IF EXISTS plans_trial_days_check;
ALTER TABLE plans ADD CONSTRAINT plans_trial_days_check CHECK (trial_days >= 0);

ALTER TABLE plans DROP CONSTRAINT IF EXISTS plans_included_seats_check;
ALTER TABLE plans ADD CONSTRAINT plans_included_seats_check CHECK (included_seats >= 1);

ALTER TABLE plans DROP CONSTRAINT IF EXISTS plans_extra_seat_price_cop_monthly_check;
ALTER TABLE plans ADD CONSTRAINT plans_extra_seat_price_cop_monthly_check
  CHECK (extra_seat_price_cop_monthly IS NULL OR extra_seat_price_cop_monthly >= 0);

ALTER TABLE plans DROP CONSTRAINT IF EXISTS plans_extra_seat_price_cop_yearly_check;
ALTER TABLE plans ADD CONSTRAINT plans_extra_seat_price_cop_yearly_check
  CHECK (extra_seat_price_cop_yearly IS NULL OR extra_seat_price_cop_yearly >= 0);

ALTER TABLE billing_invoices
  ADD COLUMN IF NOT EXISTS plan_id text REFERENCES plans(id);

-- ============================================================
-- 2. Seed del catálogo comercial
-- ============================================================
INSERT INTO plans (
  id, name, price_cop_monthly, price_cop_yearly, modules, max_agents,
  max_conversations_mo, is_active, sort_order, is_free, allow_byok,
  allow_ai_packs, trial_days, included_seats,
  extra_seat_price_cop_monthly, extra_seat_price_cop_yearly,
  ai_conversations_mo, ai_messages_mo, ai_max_per_conversation
) VALUES (
  'free', 'Free', 0, 0, '{crm_ai}', 1, 50, true, 0, true, false,
  false, 0, 1, NULL, NULL, 5, NULL, 10
)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  price_cop_monthly = EXCLUDED.price_cop_monthly,
  price_cop_yearly = EXCLUDED.price_cop_yearly,
  modules = EXCLUDED.modules,
  max_agents = EXCLUDED.max_agents,
  max_conversations_mo = EXCLUDED.max_conversations_mo,
  is_active = EXCLUDED.is_active,
  sort_order = EXCLUDED.sort_order,
  is_free = EXCLUDED.is_free,
  allow_byok = EXCLUDED.allow_byok,
  allow_ai_packs = EXCLUDED.allow_ai_packs,
  trial_days = EXCLUDED.trial_days,
  included_seats = EXCLUDED.included_seats,
  extra_seat_price_cop_monthly = EXCLUDED.extra_seat_price_cop_monthly,
  extra_seat_price_cop_yearly = EXCLUDED.extra_seat_price_cop_yearly,
  ai_conversations_mo = EXCLUDED.ai_conversations_mo,
  ai_messages_mo = EXCLUDED.ai_messages_mo,
  ai_max_per_conversation = EXCLUDED.ai_max_per_conversation;

UPDATE plans SET
  name = 'Starter', price_cop_monthly = 90000, price_cop_yearly = 900000,
  modules = '{crm_ai,collections}', max_agents = 2, max_conversations_mo = 200,
  is_active = true, sort_order = 1, is_free = false, allow_byok = false,
  allow_ai_packs = true, trial_days = 15, included_seats = 2,
  extra_seat_price_cop_monthly = NULL, extra_seat_price_cop_yearly = NULL,
  ai_conversations_mo = 30, ai_messages_mo = NULL, ai_max_per_conversation = 10
WHERE id = 'starter';

UPDATE plans SET
  name = 'Pro', price_cop_monthly = 150000, price_cop_yearly = 1500000,
  modules = '{crm_ai,collections,scheduling}', max_agents = 5, max_conversations_mo = 500,
  is_active = true, sort_order = 2, is_free = false, allow_byok = false,
  allow_ai_packs = true, trial_days = 20, included_seats = 5,
  extra_seat_price_cop_monthly = NULL, extra_seat_price_cop_yearly = NULL,
  ai_conversations_mo = 100, ai_messages_mo = NULL, ai_max_per_conversation = 10
WHERE id = 'pro';

UPDATE plans SET
  name = 'Business', price_cop_monthly = 249000, price_cop_yearly = 2490000,
  modules = '{crm_ai,collections,scheduling,dian,parser}',
  max_agents = NULL, max_conversations_mo = NULL,
  is_active = true, sort_order = 3, is_free = false, allow_byok = true,
  allow_ai_packs = false, trial_days = 20, included_seats = 2,
  extra_seat_price_cop_monthly = 69000, extra_seat_price_cop_yearly = 690000,
  ai_conversations_mo = NULL, ai_messages_mo = 10000, ai_max_per_conversation = 10
WHERE id = 'business';

-- ============================================================
-- 3. start_trial: rama Free activa + trial_days desde catálogo
-- ============================================================
CREATE OR REPLACE FUNCTION public.start_trial(target_account_id UUID, target_plan TEXT DEFAULT 'starter')
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_is_free BOOLEAN;
  v_trial_days INTEGER;
  v_existing UUID;
  sub_id UUID;
BEGIN
  SELECT p.is_free, p.trial_days
    INTO v_is_free, v_trial_days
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

  IF v_is_free THEN
    INSERT INTO subscriptions
      (account_id, plan_id, status, trial_ends_at, current_period_start, current_period_end)
    VALUES
      (target_account_id, target_plan, 'active', NULL, now(), now() + interval '1 month')
    RETURNING id INTO sub_id;
    RETURN sub_id;
  END IF;

  INSERT INTO subscriptions
    (account_id, plan_id, status, trial_ends_at, current_period_start, current_period_end)
  VALUES
    (target_account_id, target_plan, 'trialing',
     now() + make_interval(days => v_trial_days),
     now(),
     now() + make_interval(days => v_trial_days))
  RETURNING id INTO sub_id;

  RETURN sub_id;
END
$$;

REVOKE ALL ON FUNCTION public.start_trial(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_trial(UUID, TEXT) TO service_role;

-- ============================================================
-- 4. account_allows_byok — política BYOK solo Business
-- ============================================================
CREATE OR REPLACE FUNCTION public.account_allows_byok(target_account_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1
    FROM subscriptions s
    JOIN plans p ON p.id = s.plan_id
    WHERE s.account_id = target_account_id
      AND s.status IN ('trialing', 'active')
      AND (s.status <> 'trialing' OR s.trial_ends_at > now())
      AND p.is_active
      AND p.allow_byok
  );
$$;

REVOKE ALL ON FUNCTION public.account_allows_byok(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_allows_byok(UUID) TO service_role;
