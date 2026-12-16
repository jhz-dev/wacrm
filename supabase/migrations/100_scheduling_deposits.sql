-- ============================================================
-- 100_scheduling_deposits.sql — scheduling S6 (Wompi BYOA deposits)
--
-- Expand-only / idempotent. Adds:
--   1. Per-service deposit configuration (fixed COP cents or percent)
--      plus per-account deposit hold TTL (default 30 minutes).
--   2. Appointment deposit snapshot/link/paid fields and the additive
--      payment_links.appointment_id correlation column (M4 ledger
--      untouched for existing rows/deals).
--   3. Same-account triggers for the new appointment <-> payment link
--      references and notification types for deposit paid/late events.
--   4. Booking RPC now creates `pending_payment` with a 30-min hold
--      and no reminders when the service requires a deposit; deposit
--      expiry records `deposit_timeout` and cancels pending reminders.
-- ============================================================

-- ============================================================
-- 1. Settings: deposit hold TTL
-- ============================================================
ALTER TABLE public.scheduling_settings
  ADD COLUMN IF NOT EXISTS deposit_hold_minutes integer NOT NULL DEFAULT 30;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'scheduling_settings_deposit_hold_minutes_check'
      AND conrelid = 'public.scheduling_settings'::regclass
  ) THEN
    ALTER TABLE public.scheduling_settings
      ADD CONSTRAINT scheduling_settings_deposit_hold_minutes_check
      CHECK (deposit_hold_minutes BETWEEN 5 AND 1440);
  END IF;
END;
$$;

-- ============================================================
-- 2. Services: deposit rule
-- ============================================================
ALTER TABLE public.scheduling_services
  ADD COLUMN IF NOT EXISTS deposit_required boolean NOT NULL DEFAULT false;
ALTER TABLE public.scheduling_services
  ADD COLUMN IF NOT EXISTS deposit_type text NOT NULL DEFAULT 'fixed';
ALTER TABLE public.scheduling_services
  ADD COLUMN IF NOT EXISTS deposit_value integer;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'scheduling_services_deposit_type_check'
      AND conrelid = 'public.scheduling_services'::regclass
  ) THEN
    ALTER TABLE public.scheduling_services
      ADD CONSTRAINT scheduling_services_deposit_type_check
      CHECK (deposit_type IN ('fixed', 'percent'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'scheduling_services_deposit_value_positive_check'
      AND conrelid = 'public.scheduling_services'::regclass
  ) THEN
    ALTER TABLE public.scheduling_services
      ADD CONSTRAINT scheduling_services_deposit_value_positive_check
      CHECK (deposit_value IS NULL OR deposit_value > 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'scheduling_services_deposit_config_check'
      AND conrelid = 'public.scheduling_services'::regclass
  ) THEN
    ALTER TABLE public.scheduling_services
      ADD CONSTRAINT scheduling_services_deposit_config_check
      CHECK (
        NOT deposit_required
        OR (
          deposit_value IS NOT NULL
          AND (
            (deposit_type = 'fixed' AND deposit_value > 0)
            OR (deposit_type = 'percent' AND deposit_value BETWEEN 1 AND 100)
          )
        )
      );
  END IF;
END;
$$;

-- ============================================================
-- 3. Appointments: deposit snapshot / payment link / paid timestamp
-- ============================================================
ALTER TABLE public.appointments
  ADD COLUMN IF NOT EXISTS deposit_amount_cents integer;
ALTER TABLE public.appointments
  ADD COLUMN IF NOT EXISTS deposit_payment_link_id uuid
  REFERENCES payment_links(id) ON DELETE SET NULL;
ALTER TABLE public.appointments
  ADD COLUMN IF NOT EXISTS deposit_paid_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'appointments_deposit_amount_positive_check'
      AND conrelid = 'public.appointments'::regclass
  ) THEN
    ALTER TABLE public.appointments
      ADD CONSTRAINT appointments_deposit_amount_positive_check
      CHECK (deposit_amount_cents IS NULL OR deposit_amount_cents > 0);
  END IF;
END;
$$;

-- A deposit link attached to an appointment must belong to the same
-- account (the link row itself enforces contact tenancy in the app).
CREATE OR REPLACE FUNCTION public.appointments_deposit_link_same_account()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.deposit_payment_link_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM payment_links pl
      WHERE pl.id = NEW.deposit_payment_link_id
        AND pl.account_id = NEW.account_id
    ) THEN
      RAISE EXCEPTION 'appointments.deposit_payment_link_id must belong to the same account'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS appointments_deposit_link_same_account ON public.appointments;
CREATE TRIGGER appointments_deposit_link_same_account
  BEFORE INSERT OR UPDATE OF account_id, deposit_payment_link_id ON public.appointments
  FOR EACH ROW EXECUTE FUNCTION public.appointments_deposit_link_same_account();

-- ============================================================
-- 4. payment_links: additive appointment correlation (M4 unchanged)
-- ============================================================
ALTER TABLE public.payment_links
  ADD COLUMN IF NOT EXISTS appointment_id uuid
  REFERENCES appointments(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_payment_links_account_appointment
  ON public.payment_links (account_id, appointment_id)
  WHERE appointment_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.payment_links_appointment_same_account()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.appointment_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM appointments a
      WHERE a.id = NEW.appointment_id
        AND a.account_id = NEW.account_id
    ) THEN
      RAISE EXCEPTION 'payment_links.appointment_id must belong to the same account'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS payment_links_appointment_same_account ON public.payment_links;
CREATE TRIGGER payment_links_appointment_same_account
  BEFORE INSERT OR UPDATE OF account_id, appointment_id ON public.payment_links
  FOR EACH ROW EXECUTE FUNCTION public.payment_links_appointment_same_account();

-- ============================================================
-- 5. Notifications: deposit paid / late payment owner alerts
-- ============================================================
ALTER TABLE public.notifications
  DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.notifications
  ADD CONSTRAINT notifications_type_check
  CHECK (type IN (
    'conversation_assigned',
    'billing_trial_ended',
    'billing_payment_failed',
    'billing_renewal_paid',
    'payment_link_paid',
    'billing_trial_reminder',
    'ai_quota_exhausted',
    'conversation_quota_exhausted',
    'scheduling_deposit_paid',
    'scheduling_deposit_late'
  ));

-- ============================================================
-- 6. Stale hold/deposit expiry — deposit_timeout for pending_payment
-- ============================================================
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
  WITH due AS (
    SELECT a.id, a.account_id, a.status AS old_status
    FROM appointments a
    WHERE a.account_id = p_account_id
      AND a.status IN ('held', 'pending_payment')
      AND a.hold_expires_at IS NOT NULL
      AND a.hold_expires_at <= v_now
      AND (p_staff_id IS NULL OR a.staff_id = p_staff_id)
    FOR UPDATE
  ),
  expired AS (
    UPDATE appointments a
    SET status = 'expired',
        hold_expires_at = NULL,
        cancelled_at = v_now,
        cancelled_by = 'system',
        cancel_reason = CASE
          WHEN due.old_status = 'pending_payment' THEN 'deposit_timeout'
          ELSE 'hold_expired'
        END,
        updated_at = v_now
    FROM due
    WHERE a.id = due.id
    RETURNING a.id, a.account_id, due.old_status
  )
  INSERT INTO appointment_events (
    account_id, appointment_id, event_type, actor_type, payload
  )
  SELECT e.account_id, e.id, 'expired', 'system',
         jsonb_build_object(
           'reason',
           CASE
             WHEN e.old_status = 'pending_payment' THEN 'deposit_timeout'
             ELSE 'hold_expired'
           END
         )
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

-- ============================================================
-- 7. Book appointment — pending_payment + deposit snapshot
-- ============================================================
DROP FUNCTION IF EXISTS public.scheduling_book_appointment(
  uuid, uuid, uuid, uuid, uuid, timestamptz, uuid, text, text, uuid, timestamptz
);

CREATE FUNCTION public.scheduling_book_appointment(
  p_account_id       uuid,
  p_contact_id       uuid,
  p_conversation_id  uuid,
  p_service_id       uuid,
  p_staff_id         uuid,
  p_starts_at        timestamptz,
  p_hold_id          uuid DEFAULT NULL,
  p_source           text DEFAULT 'ai',
  p_notes            text DEFAULT NULL,
  p_idempotency_key  uuid DEFAULT NULL,
  p_now              timestamptz DEFAULT now()
) RETURNS TABLE (
  ok                    boolean,
  error_code            text,
  appointment_id        uuid,
  status                text,
  expires_at            timestamptz,
  starts_at             timestamptz,
  ends_at               timestamptz,
  timezone              text,
  service_id            uuid,
  staff_id              uuid,
  price_cents           integer,
  deposit_amount_cents  integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_now           timestamptz := COALESCE(p_now, now());
  v_existing      appointments%ROWTYPE;
  v_hold          appointments%ROWTYPE;
  v_err           text;
  v_ends          timestamptz;
  v_blocked_from  timestamptz;
  v_blocked_to    timestamptz;
  v_tz            text;
  v_price         integer;
  v_service_name  text;
  v_staff_name    text;
  v_appt_id       uuid;
  v_actor_type    text;
  v_settings      scheduling_settings%ROWTYPE;
  v_rem_enabled   boolean;
  v_rem_offsets   integer[];
  v_cal_status    text;
  v_validate_now  timestamptz;
  v_dep_required  boolean := false;
  v_dep_type      text;
  v_dep_value     integer;
  v_dep_amount    integer;
  v_dep_expires   timestamptz;
  v_final_status  text := 'confirmed';
  v_event_cal_at  timestamptz;
BEGIN
  IF p_source NOT IN ('ai', 'human', 'portal') THEN
    RETURN QUERY SELECT false, 'invalid_source'::text, NULL::uuid, NULL::text,
      NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
      NULL::uuid, NULL::uuid, NULL::integer, NULL::integer;
    RETURN;
  END IF;

  IF p_notes IS NOT NULL AND char_length(p_notes) > 1000 THEN
    RETURN QUERY SELECT false, 'invalid_notes'::text, NULL::uuid, NULL::text,
      NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
      NULL::uuid, NULL::uuid, NULL::integer, NULL::integer;
    RETURN;
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_existing
    FROM appointments a
    WHERE a.account_id = p_account_id AND a.idempotency_key = p_idempotency_key;
    IF FOUND THEN
      RETURN QUERY SELECT true, NULL::text, v_existing.id, v_existing.status,
        v_existing.hold_expires_at, v_existing.starts_at, v_existing.ends_at,
        v_existing.timezone, v_existing.service_id, v_existing.staff_id,
        v_existing.price_cents, v_existing.deposit_amount_cents;
      RETURN;
    END IF;
  END IF;

  SELECT * INTO v_settings FROM scheduling_settings s WHERE s.account_id = p_account_id;

  IF p_hold_id IS NOT NULL THEN
    PERFORM scheduling_expire_stale_holds(p_account_id, p_staff_id, v_now);

    SELECT * INTO v_hold
    FROM appointments a
    WHERE a.id = p_hold_id AND a.account_id = p_account_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RETURN QUERY SELECT false, 'hold_not_found'::text, NULL::uuid, NULL::text,
        NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
        NULL::uuid, NULL::uuid, NULL::integer, NULL::integer;
      RETURN;
    END IF;

    IF v_hold.status = 'confirmed'
       AND p_idempotency_key IS NOT NULL
       AND v_hold.idempotency_key = p_idempotency_key THEN
      RETURN QUERY SELECT true, NULL::text, v_hold.id, v_hold.status,
        v_hold.hold_expires_at, v_hold.starts_at, v_hold.ends_at,
        v_hold.timezone, v_hold.service_id, v_hold.staff_id,
        v_hold.price_cents, v_hold.deposit_amount_cents;
      RETURN;
    END IF;

    IF v_hold.status <> 'held'
       OR v_hold.hold_expires_at IS NULL
       OR v_hold.hold_expires_at <= v_now THEN
      RETURN QUERY SELECT false, 'hold_expired'::text, NULL::uuid, NULL::text,
        NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
        NULL::uuid, NULL::uuid, NULL::integer, NULL::integer;
      RETURN;
    END IF;

    IF v_hold.contact_id <> p_contact_id
       OR v_hold.service_id <> p_service_id
       OR v_hold.staff_id <> p_staff_id
       OR v_hold.starts_at <> p_starts_at THEN
      RETURN QUERY SELECT false, 'hold_mismatch'::text, NULL::uuid, NULL::text,
        NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
        NULL::uuid, NULL::uuid, NULL::integer, NULL::integer;
      RETURN;
    END IF;

    v_validate_now := LEAST(v_now, v_hold.created_at);

    SELECT v1.error_code, v1.ends_at, v1.blocked_starts_at, v1.blocked_ends_at,
           v1.timezone, v1.price_cents, v1.service_name, v1.staff_name
      INTO v_err, v_ends, v_blocked_from, v_blocked_to,
           v_tz, v_price, v_service_name, v_staff_name
    FROM scheduling_validate_slot(
      p_account_id, p_service_id, p_staff_id, p_starts_at,
      p_contact_id, p_conversation_id, true, v_validate_now
    ) v1;

    IF v_err IS NOT NULL THEN
      RETURN QUERY SELECT false, v_err, NULL::uuid, NULL::text,
        NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
        NULL::uuid, NULL::uuid, NULL::integer, NULL::integer;
      RETURN;
    END IF;

    v_cal_status := CASE
      WHEN scheduling_staff_has_connected_calendar(p_account_id, p_staff_id)
      THEN 'pending' ELSE v_hold.calendar_sync_status END;

    SELECT COALESCE(s.deposit_required, false), s.deposit_type, s.deposit_value
      INTO v_dep_required, v_dep_type, v_dep_value
    FROM scheduling_services s
    WHERE s.id = p_service_id AND s.account_id = p_account_id;
    v_dep_required := COALESCE(v_dep_required, false);

    IF v_dep_required THEN
      IF v_dep_type = 'fixed' THEN
        v_dep_amount := v_dep_value;
      ELSIF v_dep_type = 'percent' THEN
        IF v_price IS NULL OR v_price <= 0 OR v_dep_value IS NULL THEN
          v_dep_amount := NULL;
        ELSE
          v_dep_amount := floor((v_price::numeric * v_dep_value::numeric) / 100.0)::integer;
        END IF;
      ELSE
        v_dep_amount := NULL;
      END IF;
      IF v_dep_amount IS NULL OR v_dep_amount <= 0 THEN
        RETURN QUERY SELECT false, 'deposit_unavailable'::text, NULL::uuid, NULL::text,
          NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
          NULL::uuid, NULL::uuid, NULL::integer, NULL::integer;
        RETURN;
      END IF;
      v_final_status := 'pending_payment';
      v_dep_expires := v_now + make_interval(mins => COALESCE(v_settings.deposit_hold_minutes, 30));
      v_cal_status := 'not_applicable';
    ELSE
      v_final_status := 'confirmed';
      v_dep_amount := NULL;
      v_dep_expires := NULL;
    END IF;

    BEGIN
      UPDATE appointments a
      SET status = v_final_status,
          hold_expires_at = v_dep_expires,
          deposit_amount_cents = v_dep_amount,
          deposit_payment_link_id = NULL,
          deposit_paid_at = NULL,
          conversation_id = COALESCE(p_conversation_id, a.conversation_id),
          notes = p_notes,
          price_cents = COALESCE(a.price_cents, v_price),
          idempotency_key = COALESCE(p_idempotency_key, a.idempotency_key),
          calendar_sync_status = v_cal_status,
          updated_at = now()
      WHERE a.id = v_hold.id AND a.account_id = p_account_id
      RETURNING a.id INTO v_appt_id;
    EXCEPTION
      WHEN exclusion_violation THEN
        RETURN QUERY SELECT false, 'slot_taken'::text, NULL::uuid, NULL::text,
          NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
          NULL::uuid, NULL::uuid, NULL::integer, NULL::integer;
        RETURN;
      WHEN unique_violation THEN
        RETURN QUERY SELECT false, 'idempotency_conflict'::text, NULL::uuid, NULL::text,
          NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
          NULL::uuid, NULL::uuid, NULL::integer, NULL::integer;
        RETURN;
    END;
    v_appt_id := COALESCE(v_appt_id, v_hold.id);
  ELSE
    SELECT v1.error_code, v1.ends_at, v1.blocked_starts_at, v1.blocked_ends_at,
           v1.timezone, v1.price_cents, v1.service_name, v1.staff_name
      INTO v_err, v_ends, v_blocked_from, v_blocked_to,
           v_tz, v_price, v_service_name, v_staff_name
    FROM scheduling_validate_slot(
      p_account_id, p_service_id, p_staff_id, p_starts_at,
      p_contact_id, p_conversation_id, true, v_now
    ) v1;

    IF v_err IS NOT NULL THEN
      RETURN QUERY SELECT false, v_err, NULL::uuid, NULL::text,
        NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
        NULL::uuid, NULL::uuid, NULL::integer, NULL::integer;
      RETURN;
    END IF;

    PERFORM scheduling_expire_stale_holds(p_account_id, p_staff_id, v_now);

    v_cal_status := CASE
      WHEN scheduling_staff_has_connected_calendar(p_account_id, p_staff_id)
      THEN 'pending' ELSE 'not_applicable' END;

    SELECT COALESCE(s.deposit_required, false), s.deposit_type, s.deposit_value
      INTO v_dep_required, v_dep_type, v_dep_value
    FROM scheduling_services s
    WHERE s.id = p_service_id AND s.account_id = p_account_id;
    v_dep_required := COALESCE(v_dep_required, false);

    IF v_dep_required THEN
      IF v_dep_type = 'fixed' THEN
        v_dep_amount := v_dep_value;
      ELSIF v_dep_type = 'percent' THEN
        IF v_price IS NULL OR v_price <= 0 OR v_dep_value IS NULL THEN
          v_dep_amount := NULL;
        ELSE
          v_dep_amount := floor((v_price::numeric * v_dep_value::numeric) / 100.0)::integer;
        END IF;
      ELSE
        v_dep_amount := NULL;
      END IF;
      IF v_dep_amount IS NULL OR v_dep_amount <= 0 THEN
        RETURN QUERY SELECT false, 'deposit_unavailable'::text, NULL::uuid, NULL::text,
          NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
          NULL::uuid, NULL::uuid, NULL::integer, NULL::integer;
        RETURN;
      END IF;
      v_final_status := 'pending_payment';
      v_dep_expires := v_now + make_interval(mins => COALESCE(v_settings.deposit_hold_minutes, 30));
      v_cal_status := 'not_applicable';
    ELSE
      v_final_status := 'confirmed';
      v_dep_amount := NULL;
      v_dep_expires := NULL;
    END IF;

    BEGIN
      INSERT INTO appointments (
        account_id, contact_id, conversation_id, service_id, staff_id,
        starts_at, ends_at, blocked_starts_at, blocked_ends_at, timezone,
        status, source, notes, price_cents, hold_expires_at, idempotency_key,
        deposit_amount_cents, calendar_sync_status
      )
      VALUES (
        p_account_id, p_contact_id, p_conversation_id, p_service_id, p_staff_id,
        p_starts_at, v_ends, v_blocked_from, v_blocked_to, v_tz,
        v_final_status, p_source, p_notes, v_price, v_dep_expires, p_idempotency_key,
        v_dep_amount, v_cal_status
      )
      RETURNING id INTO v_appt_id;
    EXCEPTION
      WHEN exclusion_violation THEN
        RETURN QUERY SELECT false, 'slot_taken'::text, NULL::uuid, NULL::text,
          NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
          NULL::uuid, NULL::uuid, NULL::integer, NULL::integer;
        RETURN;
      WHEN unique_violation THEN
        IF p_idempotency_key IS NOT NULL THEN
          SELECT * INTO v_existing
          FROM appointments a
          WHERE a.account_id = p_account_id AND a.idempotency_key = p_idempotency_key;
          IF FOUND THEN
            RETURN QUERY SELECT true, NULL::text, v_existing.id, v_existing.status,
              v_existing.hold_expires_at, v_existing.starts_at, v_existing.ends_at,
              v_existing.timezone, v_existing.service_id, v_existing.staff_id,
              v_existing.price_cents, v_existing.deposit_amount_cents;
            RETURN;
          END IF;
        END IF;
        RETURN QUERY SELECT false, 'idempotency_conflict'::text, NULL::uuid, NULL::text,
          NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
          NULL::uuid, NULL::uuid, NULL::integer, NULL::integer;
        RETURN;
    END;
  END IF;

  -- Reminders only after a confirmed booking; deposits schedule them
  -- when the Wompi payment is approved.
  v_rem_enabled := COALESCE(v_settings.reminders_enabled, true);
  v_rem_offsets := COALESCE(v_settings.reminder_offsets_min, ARRAY[1440, 120]);
  IF v_final_status = 'confirmed' AND v_rem_enabled THEN
    INSERT INTO appointment_reminders (account_id, appointment_id, offset_minutes, run_at)
    SELECT p_account_id, v_appt_id, off,
           p_starts_at - make_interval(mins => off)
    FROM unnest(v_rem_offsets) AS off
    WHERE p_starts_at - make_interval(mins => off) > v_now
    ON CONFLICT (appointment_id, offset_minutes) DO NOTHING;
  END IF;

  -- Pending deposits must not enter the Google Calendar outbox before
  -- payment: mark the audit event calendar-processed immediately.
  v_event_cal_at := CASE WHEN v_final_status = 'pending_payment' THEN v_now ELSE NULL END;

  v_actor_type := CASE p_source WHEN 'ai' THEN 'ai' WHEN 'portal' THEN 'portal' ELSE 'user' END;
  INSERT INTO appointment_events (
    account_id, appointment_id, event_type, actor_type, payload,
    calendar_processed_at
  )
  VALUES (
    p_account_id, v_appt_id, 'booked', v_actor_type,
    jsonb_build_object(
      'starts_at', p_starts_at, 'ends_at', v_ends,
      'staff_id', p_staff_id, 'service_id', p_service_id,
      'source', p_source, 'hold_id', p_hold_id,
      'status', v_final_status,
      'deposit_amount_cents', v_dep_amount
    ),
    v_event_cal_at
  );

  RETURN QUERY SELECT true, NULL::text, v_appt_id, v_final_status,
    v_dep_expires, p_starts_at, v_ends, v_tz,
    p_service_id, p_staff_id, v_price, v_dep_amount;
END;
$$;

REVOKE ALL ON FUNCTION public.scheduling_book_appointment(uuid, uuid, uuid, uuid, uuid, timestamptz, uuid, text, text, uuid, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.scheduling_book_appointment(uuid, uuid, uuid, uuid, uuid, timestamptz, uuid, text, text, uuid, timestamptz)
  TO service_role;
