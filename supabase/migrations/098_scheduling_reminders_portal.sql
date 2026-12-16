-- ============================================================
-- 098_scheduling_reminders_portal.sql — scheduling S4 (reminders + portal)
--
-- Expand-only / idempotent. Widens appointment_reminders.status to add
-- the terminal `failed` state used by the reminder cron after the
-- bounded retry budget (3 attempts) is exhausted. No new tables are
-- introduced: portal access is stateless HMAC-signed tokens and portal
-- actions audit into appointment_events (actor_type='portal'), so
-- redeem_invitation's data-guard already covers everything.
--
-- Note: S5 (Google Calendar) / S6 (deposits) migrations shift to later
-- numbers after this file.
-- ============================================================

DO $$
DECLARE
  v_constraint text;
BEGIN
  -- Drop any existing CHECK constraint that enforces the status enum
  -- (name may be the Postgres default or from an earlier re-run).
  SELECT c.conname INTO v_constraint
  FROM pg_constraint c
  WHERE c.conrelid = 'public.appointment_reminders'::regclass
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) ILIKE '%status%'
    AND pg_get_constraintdef(c.oid) ILIKE '%pending%'
    AND pg_get_constraintdef(c.oid) ILIKE '%cancelled%'
  LIMIT 1;

  IF v_constraint IS NOT NULL THEN
    EXECUTE format(
      'ALTER TABLE public.appointment_reminders DROP CONSTRAINT %I',
      v_constraint
    );
  END IF;

  ALTER TABLE public.appointment_reminders
    ADD CONSTRAINT appointment_reminders_status_check
    CHECK (status IN (
      'pending', 'sending', 'sent', 'skipped', 'failed', 'cancelled'
    ));
END;
$$;

-- Extend the stale-hold expiry to also cancel any pending/sending
-- reminders for expired appointments (same signature/grants as 097;
-- CREATE OR REPLACE keeps grants, re-stated below for clarity).
CREATE OR REPLACE FUNCTION public.scheduling_expire_stale_holds(
  p_account_id uuid,
  p_staff_id   uuid DEFAULT NULL,
  p_now        timestamptz DEFAULT now()
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now   timestamptz := COALESCE(p_now, now());
  v_count integer := 0;
BEGIN
  WITH expired AS (
    UPDATE appointments a
    SET status = 'expired',
        hold_expires_at = NULL
    WHERE a.account_id = p_account_id
      AND a.status IN ('held', 'pending_payment')
      AND a.hold_expires_at IS NOT NULL
      AND a.hold_expires_at <= v_now
      AND (p_staff_id IS NULL OR a.staff_id = p_staff_id)
    RETURNING a.id, a.account_id
  )
  INSERT INTO appointment_events (
    account_id, appointment_id, event_type, actor_type, payload
  )
  SELECT e.account_id, e.id, 'expired', 'system',
         jsonb_build_object('reason', 'hold_expired')
  FROM expired e;
  GET DIAGNOSTICS v_count = ROW_COUNT;

  UPDATE appointment_reminders r
  SET status = 'cancelled',
      updated_at = v_now
  FROM appointments a
  WHERE a.id = r.appointment_id
    AND a.account_id = p_account_id
    AND a.status = 'expired'
    AND r.account_id = p_account_id
    AND r.status IN ('pending', 'sending')
    AND (p_staff_id IS NULL OR a.staff_id = p_staff_id);

  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.scheduling_expire_stale_holds(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.scheduling_expire_stale_holds(uuid, uuid, timestamptz) TO service_role;
