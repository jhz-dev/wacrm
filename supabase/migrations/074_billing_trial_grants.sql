-- ============================================================
-- 062_billing_trial_grants
--
-- partrio Fase 1, Etapa 2 (T2.6): trial desde el signup + cierre
-- de la superficie pública de las RPCs de billing.
--
-- 1) TRIAL EN EL SIGNUP (D3: 15 días Starter / 20 días Pro y
--    Business). 061 dejó `start_trial` deliberadamente FUERA del
--    trigger de cuentas: un trigger sobre `accounts` no conoce el
--    tier elegido. El tier sí llega a la DB — el signup lo manda
--    en `signUp(options.data.plan)` y aterriza en
--    `auth.users.raw_user_meta_data`. Un SEGUNDO trigger AFTER
--    INSERT sobre auth.users lo recoge y abre el trial.
--
--    Por qué un segundo trigger y no reescribir handle_new_user:
--    - La función de 017 queda intacta (los tests de integridad de
--      membership la parsean; menos superficie de regresión).
--    - Los triggers AFTER del mismo evento disparan en orden
--      alfabético por nombre: `on_auth_user_created` (017, crea
--      cuenta+perfil) corre ANTES que `on_auth_user_created_trial`.
--
--    Flujo de invitación: los signups con ?invite= NO mandan
--    metadata `plan`, así que su cuenta personal transitoria no
--    recibe trial. Esto es crítico: 061 agregó `subscriptions` al
--    data-guard de redeem_invitation — una fila de trial en la
--    cuenta personal bloquearía el canje de la invitación para
--    siempre ("Your account already contains data").
--
--    Contención de fallas: el INSERT del trial corre en un bloque
--    anidado; CUALQUIER error (plan inválido, doble trial por el
--    índice único, cuenta ausente) degrada a WARNING y jamás
--    revierte el bootstrap de cuenta/perfil ni el signup.
--
-- 2) GRANTS DE LAS RPCs. Postgres otorga EXECUTE a PUBLIC por
--    defecto, así que las helpers de 061 eran ejecutables por
--    cualquiera con la clave `anon` (que es pública — viaja en el
--    bundle) vía PostgREST /rpc: `increment_usage` permitía a un
--    extraño inflar los contadores de CUALQUIER tenant y
--    `start_trial` abrir trials en cuentas ajenas. El modelo de
--    escritura de 061 dice "solo service role" — estos
--    REVOKE/GRANT lo hacen cierto a nivel de catálogo. El trigger
--    de arriba es SECURITY DEFINER dueño `postgres`, así que sigue
--    pudiendo llamar a start_trial.
--
-- Idempotente: CREATE OR REPLACE, DROP TRIGGER IF EXISTS, y los
-- REVOKE/GRANT son absolutos (re-correables).
-- ============================================================

CREATE OR REPLACE FUNCTION public.handle_new_user_trial()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_plan TEXT;
  v_account_id UUID;
BEGIN
  v_plan := NEW.raw_user_meta_data->>'plan';

  -- Sin elección de tier (p.ej. signup por invitación) → sin trial.
  -- Solo se aceptan ids existentes y activos del catálogo.
  IF v_plan IS NULL OR NOT EXISTS (
    SELECT 1 FROM plans WHERE id = v_plan AND is_active
  ) THEN
    RETURN NEW;
  END IF;

  -- handle_new_user (017) ya creó la cuenta personal: mismo evento,
  -- orden alfabético de triggers la garantiza existente acá.
  SELECT id INTO v_account_id FROM accounts WHERE owner_user_id = NEW.id;
  IF v_account_id IS NULL THEN
    RAISE WARNING 'trial: no account found for user %', NEW.id;
    RETURN NEW;
  END IF;

  BEGIN
    PERFORM public.start_trial(v_account_id, v_plan);
  EXCEPTION WHEN OTHERS THEN
    -- Doble trial (índice único parcial) o cualquier otra falla:
    -- el signup no puede romperse por el trial.
    RAISE WARNING 'trial start failed for user %: %', NEW.id, SQLERRM;
  END;

  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'handle_new_user_trial failed for user %: %', NEW.id, SQLERRM;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.handle_new_user_trial() OWNER TO postgres;

DROP TRIGGER IF EXISTS on_auth_user_created_trial ON auth.users;
CREATE TRIGGER on_auth_user_created_trial
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user_trial();

-- ------------------------------------------------------------
-- RPCs de billing: solo service role.
-- (start_trial tiene DEFAULT 'starter'; la firma con la que se
-- otorgan permisos sigue siendo (UUID, TEXT).)
-- ------------------------------------------------------------
REVOKE ALL ON FUNCTION public.start_trial(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_trial(UUID, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.increment_usage(UUID, billing_metric, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_usage(UUID, billing_metric, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.account_has_module(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_has_module(UUID, TEXT) TO service_role;
