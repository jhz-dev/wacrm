-- ============================================================
-- 116_broadcasts_module.sql — Broadcasts (Difusiones) como módulo
-- pago (solo Pro y Business) + cuota mensual de campañas.
--
-- Expand-only / idempotente:
--  - `plans` suma `max_broadcasts_mo` (NULL = ilimitado; Pro = 20;
--    Free/Starter = 0 porque no tienen el módulo).
--  - `plans.modules` suma `broadcasts` a Pro y Business.
--  - `features` suma `broadcasts` (kind module) y `plan_features`
--    queda sincronizado (Pro/Business true, Free/Starter false).
--  - `billing_metric` suma `broadcasts` para el ledger mensual
--    `usage_counters` (mes calendario UTC).
--  - Trigger BEFORE INSERT en `broadcasts`: exige el módulo (incluso
--    para borradores) y, para lanzamientos (status <> 'draft'), aplica
--    `claim_broadcast_quota` de forma atómica (upsert + FOR UPDATE).
--    Drafts no consumen cupo; resume/retry no insertan fila; cambios
--    de status (sending -> sent/failed) no disparan el trigger.
--  - `broadcast_quota_status(account_id)` para lectura/UX y API.
--
-- Nota: el trigger corre también para service_role; el service role
-- del API público no puede saltarse el módulo ni la cuota.
-- ============================================================

-- 1. Catálogo de planes: columna de límite + módulo broadcasts.
ALTER TABLE public.plans
  ADD COLUMN IF NOT EXISTS max_broadcasts_mo integer;

ALTER TABLE public.plans
  DROP CONSTRAINT IF EXISTS plans_max_broadcasts_mo_check;
ALTER TABLE public.plans
  ADD CONSTRAINT plans_max_broadcasts_mo_check
  CHECK (max_broadcasts_mo IS NULL OR max_broadcasts_mo >= 0);

UPDATE public.plans
SET modules = CASE
    WHEN 'broadcasts' = ANY (modules) THEN modules
    ELSE array_append(modules, 'broadcasts')
  END
WHERE id IN ('pro', 'business');

UPDATE public.plans SET max_broadcasts_mo = 20 WHERE id = 'pro';
UPDATE public.plans SET max_broadcasts_mo = NULL WHERE id = 'business';
UPDATE public.plans SET max_broadcasts_mo = 0 WHERE id IN ('free', 'starter');

-- 2. Métrica mensual para el ledger de cuota (usage_counters).
ALTER TYPE public.billing_metric ADD VALUE IF NOT EXISTS 'broadcasts';

-- 3. Entitlement: feature broadcasts + matriz plan_features.
INSERT INTO public.features (key, name, description, kind)
VALUES (
  'broadcasts',
  'Difusiones',
  'Módulo de envíos masivos con plantillas aprobadas.',
  'module'
)
ON CONFLICT (key) DO UPDATE
SET name = EXCLUDED.name,
    description = EXCLUDED.description,
    kind = EXCLUDED.kind
WHERE public.features.name IS DISTINCT FROM EXCLUDED.name
   OR public.features.description IS DISTINCT FROM EXCLUDED.description
   OR public.features.kind IS DISTINCT FROM EXCLUDED.kind;

INSERT INTO public.plan_features (plan_id, feature_key, enabled)
SELECT p.id, 'broadcasts', ('broadcasts' = ANY (p.modules))
FROM public.plans p
ON CONFLICT (plan_id, feature_key) DO UPDATE
SET enabled = EXCLUDED.enabled
WHERE public.plan_features.enabled IS DISTINCT FROM EXCLUDED.enabled;

-- 4. Cuota atómica de campañas (upsert + FOR UPDATE en usage_counters).
CREATE OR REPLACE FUNCTION public.claim_broadcast_quota(target_account_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_period date := date_trunc('month', now())::date;
  v_limit integer;
  v_used integer;
BEGIN
  IF NOT public.account_has_feature(target_account_id, 'broadcasts') THEN
    RETURN false;
  END IF;

  SELECT p.max_broadcasts_mo
    INTO v_limit
  FROM subscriptions s
  JOIN plans p ON p.id = s.plan_id
  WHERE s.account_id = target_account_id
    AND s.status IN ('trialing', 'active')
    AND (s.status <> 'trialing' OR s.trial_ends_at > now())
  ORDER BY (s.status = 'active') DESC, s.current_period_end DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  INSERT INTO usage_counters (account_id, period, metric, used)
  VALUES (target_account_id, v_period, 'broadcasts', 0)
  ON CONFLICT (account_id, period, metric) DO NOTHING;

  SELECT uc.used
    INTO v_used
  FROM usage_counters uc
  WHERE uc.account_id = target_account_id
    AND uc.period = v_period
    AND uc.metric = 'broadcasts'
  FOR UPDATE;

  IF v_limit IS NOT NULL AND v_used >= v_limit THEN
    RETURN false;
  END IF;

  UPDATE usage_counters
  SET used = used + 1
  WHERE account_id = target_account_id
    AND period = v_period
    AND metric = 'broadcasts';

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_broadcast_quota(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_broadcast_quota(uuid)
  TO service_role;

-- 5. Lectura de estado para UI/API (sin consumir cupo).
CREATE OR REPLACE FUNCTION public.broadcast_quota_status(target_account_id uuid)
RETURNS TABLE (has_module boolean, period date, used integer, limit_value integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_period date := date_trunc('month', now())::date;
  v_has_module boolean;
  v_limit integer;
  v_used integer;
BEGIN
  v_has_module := public.account_has_feature(target_account_id, 'broadcasts');

  SELECT p.max_broadcasts_mo
    INTO v_limit
  FROM subscriptions s
  JOIN plans p ON p.id = s.plan_id
  WHERE s.account_id = target_account_id
    AND s.status IN ('trialing', 'active')
    AND (s.status <> 'trialing' OR s.trial_ends_at > now())
  ORDER BY (s.status = 'active') DESC, s.current_period_end DESC
  LIMIT 1;

  SELECT COALESCE(uc.used, 0)
    INTO v_used
  FROM usage_counters uc
  WHERE uc.account_id = target_account_id
    AND uc.period = v_period
    AND uc.metric = 'broadcasts';

  RETURN QUERY
  SELECT v_has_module, v_period, COALESCE(v_used, 0), v_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.broadcast_quota_status(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.broadcast_quota_status(uuid)
  TO service_role;

-- 6. Enforcement del módulo + cuota en cada INSERT de broadcasts.
CREATE OR REPLACE FUNCTION public.enforce_broadcasts_module_quota()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.account_has_feature(NEW.account_id, 'broadcasts') THEN
    RAISE EXCEPTION 'broadcasts_not_available' USING ERRCODE = '42501';
  END IF;

  IF NEW.status IS DISTINCT FROM 'draft' THEN
    IF NOT public.claim_broadcast_quota(NEW.account_id) THEN
      RAISE EXCEPTION 'broadcast_quota_exceeded' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_broadcasts_module_quota()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS broadcasts_enforce_module_quota ON public.broadcasts;
CREATE TRIGGER broadcasts_enforce_module_quota
  BEFORE INSERT ON public.broadcasts
  FOR EACH ROW EXECUTE FUNCTION public.enforce_broadcasts_module_quota();
