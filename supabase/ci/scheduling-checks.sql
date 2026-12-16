-- Functional SQL checks for the scheduling core (097).
-- Run with psql against a freshly migrated local/CI DB:
--   docker exec -i "$db" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < supabase/ci/scheduling-checks.sql
-- Everything runs in one transaction and rolls back.

BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a1000000-0000-4000-8000-000000000001', 'sched-a@ci.test'),
  ('b1000000-0000-4000-8000-000000000002', 'sched-b@ci.test');

DO $$
DECLARE
  v_a UUID;
  v_b UUID;
BEGIN
  SELECT account_id INTO v_a FROM profiles WHERE user_id = 'a1000000-0000-4000-8000-000000000001';
  SELECT account_id INTO v_b FROM profiles WHERE user_id = 'b1000000-0000-4000-8000-000000000002';
  IF v_a IS NULL OR v_b IS NULL THEN
    RAISE EXCEPTION 'signup trigger did not create scheduling test accounts';
  END IF;
  PERFORM set_config('ci.account_a', v_a::text, true);
  PERFORM set_config('ci.account_b', v_b::text, true);

  INSERT INTO contacts (id, user_id, account_id, phone)
  VALUES ('c2000000-0000-4000-8000-00000000000a', 'a1000000-0000-4000-8000-000000000001', v_a, '15551000001'),
         ('c2000000-0000-4000-8000-00000000000b', 'b1000000-0000-4000-8000-000000000002', v_b, '15551000002');
  INSERT INTO conversations (id, user_id, account_id, contact_id)
  VALUES ('d2000000-0000-4000-8000-00000000000a', 'a1000000-0000-4000-8000-000000000001', v_a, 'c2000000-0000-4000-8000-00000000000a'),
         ('d2000000-0000-4000-8000-00000000000b', 'b1000000-0000-4000-8000-000000000002', v_b, 'c2000000-0000-4000-8000-00000000000b');

  INSERT INTO scheduling_settings (
    account_id, timezone, slot_interval_min, min_notice_min, max_future_days,
    hold_ttl_min, reminder_offsets_min, cancellation_window_hours, reschedule_window_hours
  ) VALUES (
    v_a, 'America/Bogota', 30, 60, 30, 10, ARRAY[1440, 120], 2, 2
  );

  INSERT INTO scheduling_services (id, account_id, name, duration_min, capacity)
  VALUES ('51000000-0000-4000-8000-0000000000a1', v_a, 'Consulta 60', 60, 1),
         ('51000000-0000-4000-8000-0000000000a2', v_a, 'Clase grupal', 60, 5),
         ('51000000-0000-4000-8000-0000000000b1', v_b, 'Servicio B', 60, 1);

  INSERT INTO scheduling_staff (id, account_id, name, timezone)
  VALUES ('52000000-0000-4000-8000-0000000000a1', v_a, 'Ana', 'America/Bogota'),
         ('52000000-0000-4000-8000-0000000000a3', v_a, 'Sin asignar', 'America/Bogota'),
         ('52000000-0000-4000-8000-0000000000b1', v_b, 'Beto B', 'America/Bogota');

  INSERT INTO scheduling_service_staff (account_id, service_id, staff_id)
  VALUES (v_a, '51000000-0000-4000-8000-0000000000a1', '52000000-0000-4000-8000-0000000000a1'),
         (v_a, '51000000-0000-4000-8000-0000000000a2', '52000000-0000-4000-8000-0000000000a1'),
         (v_b, '51000000-0000-4000-8000-0000000000b1', '52000000-0000-4000-8000-0000000000b1');
END;
$$;

DO $$
DECLARE
  v_a UUID := current_setting('ci.account_a')::uuid;
  v_b UUID := current_setting('ci.account_b')::uuid;
  v_contact UUID := 'c2000000-0000-4000-8000-00000000000a';
  v_conv UUID := 'd2000000-0000-4000-8000-00000000000a';
  v_contact_b UUID := 'c2000000-0000-4000-8000-00000000000b';
  v_svc UUID := '51000000-0000-4000-8000-0000000000a1';
  v_svc_cap UUID := '51000000-0000-4000-8000-0000000000a2';
  v_staff UUID := '52000000-0000-4000-8000-0000000000a1';
  v_staff_unassigned UUID := '52000000-0000-4000-8000-0000000000a3';
  v_today DATE := (now() AT TIME ZONE 'America/Bogota')::date;
  v_date DATE := v_today + 5;
  v_extra_date DATE := v_today + 6;
  v_start TIMESTAMPTZ;
  v_start2 TIMESTAMPTZ;
  v_start3 TIMESTAMPTZ;
  v_0900 TIMESTAMPTZ;
  v_extra_start TIMESTAMPTZ;
  v_extra_end TIMESTAMPTZ;
  v_ok BOOLEAN;
  v_err TEXT;
  v_id UUID;
  v_id2 UUID;
  v_id3 UUID;
  v_appt_id UUID;
  v_expires TIMESTAMPTZ;
  v_count INTEGER;
  v_status TEXT;
  v_cancelled BOOLEAN;
  v_payload JSONB;
  v_count2 INTEGER;
BEGIN
  v_start := (v_date::timestamp + time '10:00') AT TIME ZONE 'America/Bogota';
  v_start2 := (v_date::timestamp + time '11:00') AT TIME ZONE 'America/Bogota';
  v_start3 := (v_date::timestamp + time '12:30') AT TIME ZONE 'America/Bogota';
  v_0900 := (v_date::timestamp + time '09:00') AT TIME ZONE 'America/Bogota';
  v_extra_start := (v_extra_date::timestamp + time '14:00') AT TIME ZONE 'America/Bogota';
  v_extra_end := (v_extra_date::timestamp + time '16:00') AT TIME ZONE 'America/Bogota';

  INSERT INTO scheduling_availability_rules (account_id, staff_id, weekday, start_local, end_local)
  VALUES (v_a, v_staff, EXTRACT(DOW FROM v_date)::smallint, '09:00', '12:00');

  -- 1) create_hold success + double-booking exclusion + idempotent replay
  SELECT ok, error_code, appointment_id, expires_at
    INTO v_ok, v_err, v_id, v_expires
  FROM public.scheduling_create_hold(
    v_a, v_svc, v_staff, v_start, v_contact, v_conv, 'ai',
    '91000000-0000-4000-8000-000000000001', now()
  );
  IF NOT v_ok OR v_err IS NOT NULL OR v_id IS NULL OR v_expires <= now() THEN
    RAISE EXCEPTION 'create_hold failed: ok=% err=% id=% exp=%', v_ok, v_err, v_id, v_expires;
  END IF;

  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_create_hold(
    v_a, v_svc, v_staff, v_start, v_contact, v_conv, 'ai',
    '91000000-0000-4000-8000-000000000002', now()
  );
  IF v_ok OR v_err <> 'slot_taken' THEN
    RAISE EXCEPTION 'double booking was not rejected (ok=%, err=%)', v_ok, v_err;
  END IF;

  SELECT ok, error_code, appointment_id INTO v_ok, v_err, v_id2
  FROM public.scheduling_create_hold(
    v_a, v_svc, v_staff, v_start, v_contact, v_conv, 'ai',
    '91000000-0000-4000-8000-000000000001', now()
  );
  IF NOT v_ok OR v_id2 <> v_id THEN
    RAISE EXCEPTION 'create_hold idempotency replay failed (ok=%, id=% vs %)', v_ok, v_id2, v_id;
  END IF;

  SELECT count(*) INTO v_count FROM appointments
  WHERE account_id = v_a AND staff_id = v_staff AND starts_at = v_start;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'idempotent hold replay created % rows', v_count;
  END IF;
  SELECT count(*) INTO v_count FROM appointment_events
  WHERE account_id = v_a AND appointment_id = v_id AND event_type = 'hold_created';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'hold_created event count expected 1, got %', v_count;
  END IF;

  -- 2) book with valid hold + reminders + event + PHI not in payload + replay
  SELECT ok, error_code, appointment_id, status INTO v_ok, v_err, v_appt_id, v_status
  FROM public.scheduling_book_appointment(
    v_a, v_contact, v_conv, v_svc, v_staff, v_start, v_id, 'ai',
    'PHI-NO-DEBE-SALIR-123', '92000000-0000-4000-8000-000000000001', now()
  );
  IF NOT v_ok OR v_err IS NOT NULL OR v_status <> 'confirmed' OR v_appt_id <> v_id THEN
    RAISE EXCEPTION 'book from hold failed: ok=% err=% status=% id=%', v_ok, v_err, v_status, v_appt_id;
  END IF;

  SELECT count(*) INTO v_count FROM appointment_reminders WHERE appointment_id = v_id;
  IF v_count <> 2 THEN
    RAISE EXCEPTION 'expected 2 reminders after booking, got %', v_count;
  END IF;
  SELECT count(*) INTO v_count FROM appointment_events
  WHERE appointment_id = v_id AND event_type = 'booked';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'expected 1 booked event, got %', v_count;
  END IF;
  SELECT payload INTO v_payload FROM appointment_events
  WHERE appointment_id = v_id AND event_type = 'booked' LIMIT 1;
  IF v_payload::text LIKE '%PHI-NO-DEBE-SALIR-123%' THEN
    RAISE EXCEPTION 'appointment notes leaked into appointment_events payload';
  END IF;

  SELECT ok, error_code, appointment_id INTO v_ok, v_err, v_id2
  FROM public.scheduling_book_appointment(
    v_a, v_contact, v_conv, v_svc, v_staff, v_start, v_id, 'ai',
    'PHI-NO-DEBE-SALIR-123', '92000000-0000-4000-8000-000000000001', now()
  );
  IF NOT v_ok OR v_id2 <> v_id THEN
    RAISE EXCEPTION 'book idempotency replay failed';
  END IF;
  SELECT count(*) INTO v_count FROM appointment_events
  WHERE appointment_id = v_id AND event_type = 'booked';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'book replay duplicated booked event (%)', v_count;
  END IF;

  -- 3) direct book at another slot
  SELECT ok, error_code, appointment_id INTO v_ok, v_err, v_id3
  FROM public.scheduling_book_appointment(
    v_a, v_contact, v_conv, v_svc, v_staff, v_start2, NULL, 'human',
    NULL, '92000000-0000-4000-8000-000000000002', now()
  );
  IF NOT v_ok OR v_err IS NOT NULL OR v_id3 IS NULL THEN
    RAISE EXCEPTION 'direct book failed: ok=% err=%', v_ok, v_err;
  END IF;

  -- 4) stale hold expires and frees slot; booking expired hold fails
  SELECT ok, error_code, appointment_id INTO v_ok, v_err, v_id2
  FROM public.scheduling_create_hold(
    v_a, v_svc, v_staff, v_0900, v_contact, v_conv, 'ai',
    '91000000-0000-4000-8000-000000000003', now()
  );
  IF NOT v_ok THEN
    RAISE EXCEPTION 'stale hold setup failed: %', v_err;
  END IF;
  UPDATE appointments SET hold_expires_at = now() - interval '1 minute' WHERE id = v_id2;
  SELECT public.scheduling_expire_stale_holds(v_a, v_staff, now()) INTO v_count;
  IF v_count < 1 THEN
    RAISE EXCEPTION 'expire_stale_holds did not expire the stale hold';
  END IF;
  SELECT status INTO v_status FROM appointments WHERE id = v_id2;
  IF v_status <> 'expired' THEN
    RAISE EXCEPTION 'expired hold status is %', v_status;
  END IF;

  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_book_appointment(
    v_a, v_contact, v_conv, v_svc, v_staff, v_0900, v_id2, 'ai',
    NULL, '92000000-0000-4000-8000-000000000003', now()
  );
  IF v_ok OR v_err <> 'hold_expired' THEN
    RAISE EXCEPTION 'expired hold was bookable (ok=%, err=%)', v_ok, v_err;
  END IF;

  SELECT ok, error_code, appointment_id INTO v_ok, v_err, v_id2
  FROM public.scheduling_create_hold(
    v_a, v_svc, v_staff, v_0900, v_contact, v_conv, 'ai',
    '91000000-0000-4000-8000-000000000004', now()
  );
  IF NOT v_ok THEN
    RAISE EXCEPTION 'slot was not freed after hold expiry: %', v_err;
  END IF;

  -- 5) reschedule: occupied slot rolls back; free slot updates + event + reminders
  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_reschedule_appointment(
    v_a, v_id, v_staff, v_start2, 'ai', NULL,
    '93000000-0000-4000-8000-000000000001', now()
  );
  IF v_ok OR v_err <> 'slot_taken' THEN
    RAISE EXCEPTION 'reschedule to occupied slot was not rejected (ok=%, err=%)', v_ok, v_err;
  END IF;
  SELECT starts_at, reschedule_count INTO v_start, v_count FROM appointments WHERE id = v_id;
  IF v_start <> (v_date::timestamp + time '10:00') AT TIME ZONE 'America/Bogota' OR v_count <> 0 THEN
    RAISE EXCEPTION 'failed reschedule mutated original appointment';
  END IF;
  v_start := (v_date::timestamp + time '10:00') AT TIME ZONE 'America/Bogota';

  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_cancel_appointment(
    v_a, v_id2, 'human', NULL, NULL, '94000000-0000-4000-8000-000000000001', now()
  );
  IF NOT v_ok THEN
    RAISE EXCEPTION 'cancel of 09:00 hold failed: %', v_err;
  END IF;

  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_reschedule_appointment(
    v_a, v_id, v_staff, v_0900, 'ai', NULL,
    '93000000-0000-4000-8000-000000000002', now()
  );
  IF NOT v_ok OR v_err IS NOT NULL THEN
    RAISE EXCEPTION 'reschedule to free slot failed: ok=% err=%', v_ok, v_err;
  END IF;
  SELECT starts_at, reschedule_count INTO v_start, v_count FROM appointments WHERE id = v_id;
  IF v_start <> v_0900 OR v_count <> 1 THEN
    RAISE EXCEPTION 'reschedule did not update in place (start=%, count=%)', v_start, v_count;
  END IF;
  SELECT payload INTO v_payload FROM appointment_events
  WHERE appointment_id = v_id AND event_type = 'rescheduled' LIMIT 1;
  IF (v_payload ->> 'old_starts_at') IS NULL
     OR (v_payload ->> 'new_starts_at') IS NULL
     OR (v_payload ->> 'old_starts_at') = (v_payload ->> 'new_starts_at') THEN
    RAISE EXCEPTION 'rescheduled event payload missing old/new times: %', v_payload;
  END IF;
  SELECT count(*) INTO v_count FROM appointment_reminders
  WHERE appointment_id = v_id AND status = 'pending';
  IF v_count <> 2 THEN
    RAISE EXCEPTION 'expected 2 pending reminders after reschedule, got %', v_count;
  END IF;

  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_reschedule_appointment(
    v_a, v_id, v_staff, v_0900, 'ai', NULL,
    '93000000-0000-4000-8000-000000000002', now()
  );
  IF NOT v_ok THEN
    RAISE EXCEPTION 'reschedule replay failed: %', v_err;
  END IF;
  SELECT count(*) INTO v_count FROM appointment_events
  WHERE appointment_id = v_id AND event_type = 'rescheduled';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'reschedule replay duplicated event (%)', v_count;
  END IF;

  -- 6) policy window for AI/portal; human is unrestricted
  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_reschedule_appointment(
    v_a, v_id3, v_staff, v_start2, 'ai', NULL,
    '93000000-0000-4000-8000-000000000003', v_start2 - interval '1 hour'
  );
  IF v_ok OR v_err <> 'policy_window' THEN
    RAISE EXCEPTION 'AI policy window was not enforced on reschedule (ok=%, err=%)', v_ok, v_err;
  END IF;
  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_reschedule_appointment(
    v_a, v_id3, v_staff, v_start2, 'human', NULL,
    '93000000-0000-4000-8000-000000000004', v_start2 - interval '1 hour'
  );
  IF NOT v_ok THEN
    RAISE EXCEPTION 'human reschedule inside window failed: %', v_err;
  END IF;

  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_cancel_appointment(
    v_a, v_id, 'ai', NULL, NULL, '94000000-0000-4000-8000-000000000002', v_start - interval '30 minutes'
  );
  IF v_ok OR v_err <> 'policy_window' THEN
    RAISE EXCEPTION 'AI cancel policy window was not enforced (ok=%, err=%)', v_ok, v_err;
  END IF;

  SELECT ok, error_code, cancelled_at INTO v_ok, v_err, v_expires
  FROM public.scheduling_cancel_appointment(
    v_a, v_id, 'human', NULL, 'cliente canceló', '94000000-0000-4000-8000-000000000003', v_start2 - interval '30 minutes'
  );
  IF NOT v_ok OR v_err IS NOT NULL OR v_expires IS NULL THEN
    RAISE EXCEPTION 'human cancel failed: ok=% err=%', v_ok, v_err;
  END IF;
  SELECT count(*) INTO v_count FROM appointment_reminders
  WHERE appointment_id = v_id AND status <> 'cancelled';
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'cancel left % non-cancelled reminders', v_count;
  END IF;
  SELECT ok, error_code, already_cancelled INTO v_ok, v_err, v_cancelled
  FROM public.scheduling_cancel_appointment(
    v_a, v_id, 'human', NULL, 'otra vez', '94000000-0000-4000-8000-000000000003', v_start2 - interval '30 minutes'
  );
  IF NOT v_ok OR NOT v_cancelled THEN
    RAISE EXCEPTION 'cancel replay did not return already_cancelled (ok=%, err=%)', v_ok, v_err;
  END IF;
  SELECT count(*) INTO v_count FROM appointment_events
  WHERE appointment_id = v_id AND event_type = 'cancelled';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'cancel replay duplicated cancelled event (%)', v_count;
  END IF;

  -- slot freed immediately after cancel
  SELECT ok, error_code, appointment_id INTO v_ok, v_err, v_id2
  FROM public.scheduling_create_hold(
    v_a, v_svc, v_staff, v_0900, v_contact, v_conv, 'ai',
    '91000000-0000-4000-8000-000000000005', now()
  );
  IF NOT v_ok THEN
    RAISE EXCEPTION 'cancelled slot was not freed: %', v_err;
  END IF;

  -- 7) time rules and validation errors
  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_create_hold(
    v_a, v_svc, v_staff, v_start3, v_contact, v_conv, 'ai',
    '91000000-0000-4000-8000-000000000006', now()
  );
  IF v_ok OR v_err <> 'outside_availability' THEN
    RAISE EXCEPTION 'outside availability not rejected (ok=%, err=%)', v_ok, v_err;
  END IF;

  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_create_hold(
    v_a, v_svc, v_staff, v_start, v_contact, v_conv, 'ai',
    '91000000-0000-4000-8000-000000000007', v_start - interval '30 minutes'
  );
  IF v_ok OR v_err <> 'min_notice' THEN
    RAISE EXCEPTION 'min notice not enforced (ok=%, err=%)', v_ok, v_err;
  END IF;

  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_create_hold(
    v_a, v_svc, v_staff, now() + interval '31 days', v_contact, v_conv, 'ai',
    '91000000-0000-4000-8000-000000000008', now()
  );
  IF v_ok OR v_err <> 'max_future' THEN
    RAISE EXCEPTION 'max future not enforced (ok=%, err=%)', v_ok, v_err;
  END IF;

  INSERT INTO scheduling_time_off (account_id, staff_id, kind, starts_at, ends_at)
  VALUES (v_a, v_staff, 'block', v_start, v_start2);
  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_create_hold(
    v_a, v_svc, v_staff, v_start, v_contact, v_conv, 'ai',
    '91000000-0000-4000-8000-000000000009', now()
  );
  IF v_ok OR v_err <> 'time_off' THEN
    RAISE EXCEPTION 'time_off block not enforced (ok=%, err=%)', v_ok, v_err;
  END IF;

  INSERT INTO scheduling_time_off (account_id, staff_id, kind, starts_at, ends_at)
  VALUES (v_a, v_staff, 'extra', v_extra_start, v_extra_end);
  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_create_hold(
    v_a, v_svc, v_staff, v_extra_start, v_contact, v_conv, 'ai',
    '91000000-0000-4000-8000-00000000000a', now()
  );
  IF NOT v_ok THEN
    RAISE EXCEPTION 'extra availability window not honored: %', v_err;
  END IF;

  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_create_hold(
    v_a, v_svc_cap, v_staff, v_start2, v_contact, v_conv, 'ai',
    '91000000-0000-4000-8000-00000000000b', now()
  );
  IF v_ok OR v_err <> 'classes_not_supported' THEN
    RAISE EXCEPTION 'capacity>1 not rejected (ok=%, err=%)', v_ok, v_err;
  END IF;

  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_create_hold(
    v_a, v_svc, v_staff_unassigned, v_start2, v_contact, v_conv, 'ai',
    '91000000-0000-4000-8000-00000000000c', now()
  );
  IF v_ok OR v_err <> 'staff_not_assigned' THEN
    RAISE EXCEPTION 'unassigned staff not rejected (ok=%, err=%)', v_ok, v_err;
  END IF;

  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_create_hold(
    v_a, '51000000-0000-4000-8000-0000000000b1', v_staff, v_start2, v_contact, v_conv, 'ai',
    '91000000-0000-4000-8000-00000000000d', now()
  );
  IF v_ok OR v_err <> 'service_not_found' THEN
    RAISE EXCEPTION 'cross-tenant service not rejected (ok=%, err=%)', v_ok, v_err;
  END IF;

  -- 8) DB CHECK / UNIQUE constraints
  BEGIN
    INSERT INTO appointments (
      account_id, contact_id, service_id, staff_id,
      starts_at, ends_at, blocked_starts_at, blocked_ends_at, timezone, status, source
    ) VALUES (
      v_a, v_contact, v_svc, v_staff,
      v_extra_start + interval '1 day', v_extra_start + interval '1 day' + interval '1 hour',
      v_extra_start + interval '1 day', v_extra_start + interval '1 day' + interval '1 hour',
      'America/Bogota', 'held', 'human'
    );
    RAISE EXCEPTION 'held appointment without hold_expires_at was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO appointments (
      account_id, contact_id, service_id, staff_id,
      starts_at, ends_at, blocked_starts_at, blocked_ends_at, timezone, status, source
    ) VALUES (
      v_a, v_contact, v_svc, v_staff,
      v_extra_start + interval '2 days' + interval '1 hour', v_extra_start + interval '2 days',
      v_extra_start + interval '2 days', v_extra_start + interval '2 days' + interval '1 hour',
      'America/Bogota', 'confirmed', 'human'
    );
    RAISE EXCEPTION 'appointment with ends_at <= starts_at was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO appointment_reminders (account_id, appointment_id, offset_minutes, run_at)
    VALUES (v_a, v_id, 1440, now() + interval '1 day');
    RAISE EXCEPTION 'duplicate appointment reminder (offset) was inserted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- 098: terminal failed status is allowed; unknown statuses are rejected.
  INSERT INTO appointment_reminders (account_id, appointment_id, offset_minutes, run_at, status)
  VALUES (v_a, v_id, 5, now() + interval '1 day', 'failed');
  BEGIN
    INSERT INTO appointment_reminders (account_id, appointment_id, offset_minutes, run_at, status)
    VALUES (v_a, v_id, 6, now() + interval '1 day', 'bogus');
    RAISE EXCEPTION 'unknown appointment reminder status was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  RAISE NOTICE 'scheduling functional checks passed';
END;
$$;

-- 099: Google Calendar fail-closed + busy blocks + outbox wiring.
DO $$
DECLARE
  v_a UUID := current_setting('ci.account_a')::uuid;
  v_contact UUID := 'c2000000-0000-4000-8000-00000000000a';
  v_conv UUID := 'd2000000-0000-4000-8000-00000000000a';
  v_svc UUID := '51000000-0000-4000-8000-0000000000a1';
  v_staff UUID := '52000000-0000-4000-8000-0000000000a1';
  v_integration UUID := '54000000-0000-4000-8000-0000000000a9';
  v_today DATE := (now() AT TIME ZONE 'America/Bogota')::date;
  v_date DATE := v_today + 12;
  v_window_start TIMESTAMPTZ;
  v_window_end TIMESTAMPTZ;
  v_slot TIMESTAMPTZ;
  v_ok BOOLEAN;
  v_err TEXT;
  v_hold_id UUID;
  v_appt_id UUID;
  v_cal_status TEXT;
BEGIN
  v_window_start := (v_date::timestamp + time '14:00') AT TIME ZONE 'America/Bogota';
  v_window_end := (v_date::timestamp + time '17:00') AT TIME ZONE 'America/Bogota';
  v_slot := (v_date::timestamp + time '15:00') AT TIME ZONE 'America/Bogota';

  INSERT INTO scheduling_time_off (account_id, staff_id, kind, starts_at, ends_at)
  VALUES (v_a, v_staff, 'extra', v_window_start, v_window_end);

  INSERT INTO calendar_integrations (
    id, account_id, staff_id, provider, provider_account_email,
    access_token_enc, refresh_token_enc, token_expires_at, status, last_synced_at
  ) VALUES (
    v_integration, v_a, v_staff, 'google', 'sched-cal@ci.test',
    'enc-access', 'enc-refresh', now() + interval '1 hour',
    'connected', now() - interval '20 minutes'
  );

  -- Connected but stale (>15m) → calendar_unavailable fail-closed.
  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_create_hold(
    v_a, v_svc, v_staff, v_slot, v_contact, v_conv, 'ai',
    '95000000-0000-4000-8000-000000000001', now()
  );
  IF v_ok OR v_err <> 'calendar_unavailable' THEN
    RAISE EXCEPTION 'stale calendar was not fail-closed (ok=%, err=%)', v_ok, v_err;
  END IF;

  UPDATE calendar_integrations SET last_synced_at = now() WHERE id = v_integration;

  INSERT INTO calendar_busy_blocks (
    account_id, integration_id, external_event_id, starts_at, ends_at
  ) VALUES (
    v_a, v_integration, 'ext-busy-1', v_slot - interval '15 minutes', v_slot + interval '15 minutes'
  );

  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_create_hold(
    v_a, v_svc, v_staff, v_slot, v_contact, v_conv, 'ai',
    '95000000-0000-4000-8000-000000000002', now()
  );
  IF v_ok OR v_err <> 'slot_taken' THEN
    RAISE EXCEPTION 'external busy block was not enforced (ok=%, err=%)', v_ok, v_err;
  END IF;

  DELETE FROM calendar_busy_blocks WHERE integration_id = v_integration;

  UPDATE calendar_integrations
  SET status = 'needs_reauth', last_synced_at = now()
  WHERE id = v_integration;
  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_create_hold(
    v_a, v_svc, v_staff, v_slot, v_contact, v_conv, 'ai',
    '95000000-0000-4000-8000-000000000003', now()
  );
  IF v_ok OR v_err <> 'calendar_unavailable' THEN
    RAISE EXCEPTION 'needs_reauth calendar was not fail-closed (ok=%, err=%)', v_ok, v_err;
  END IF;

  UPDATE calendar_integrations
  SET status = 'connected', last_synced_at = now()
  WHERE id = v_integration;

  SELECT ok, error_code, appointment_id INTO v_ok, v_err, v_hold_id
  FROM public.scheduling_create_hold(
    v_a, v_svc, v_staff, v_slot, v_contact, v_conv, 'ai',
    '95000000-0000-4000-8000-000000000004', now()
  );
  IF NOT v_ok OR v_err IS NOT NULL OR v_hold_id IS NULL THEN
    RAISE EXCEPTION 'hold with healthy calendar failed: ok=% err=%', v_ok, v_err;
  END IF;

  SELECT ok, error_code, appointment_id INTO v_ok, v_err, v_appt_id
  FROM public.scheduling_book_appointment(
    v_a, v_contact, v_conv, v_svc, v_staff, v_slot, v_hold_id, 'human',
    NULL, '96000000-0000-4000-8000-000000000001', now()
  );
  IF NOT v_ok OR v_err IS NOT NULL THEN
    RAISE EXCEPTION 'book with healthy calendar failed: ok=% err=%', v_ok, v_err;
  END IF;
  SELECT calendar_sync_status INTO v_cal_status FROM appointments WHERE id = v_appt_id;
  IF v_cal_status <> 'pending' THEN
    RAISE EXCEPTION 'booked appointment calendar_sync_status=% (expected pending)', v_cal_status;
  END IF;

  -- revoked/disconnected integrations do not block and do not enqueue sync.
  UPDATE calendar_integrations SET status = 'revoked', last_synced_at = NULL
  WHERE id = v_integration;
  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_create_hold(
    v_a, v_svc, v_staff, v_slot + interval '1 hour', v_contact, v_conv, 'ai',
    '95000000-0000-4000-8000-000000000005', now()
  );
  IF NOT v_ok THEN
    RAISE EXCEPTION 'revoked calendar should not block availability: %', v_err;
  END IF;

  RAISE NOTICE 'scheduling calendar functional checks passed';
END;
$$;

-- 100: deposit booking (pending_payment), hold TTL, percent floor,
-- exclusion still blocks pending_payment, timeout expiry frees slot.
DO $$
DECLARE
  v_a UUID := current_setting('ci.account_a')::uuid;
  v_contact UUID := 'c2000000-0000-4000-8000-00000000000a';
  v_conv UUID := 'd2000000-0000-4000-8000-00000000000a';
  v_service_fixed UUID := '51000000-0000-4000-8000-0000000000a3';
  v_service_percent UUID := '51000000-0000-4000-8000-0000000000a4';
  v_staff UUID := '52000000-0000-4000-8000-0000000000a1';
  v_today DATE := (now() AT TIME ZONE 'America/Bogota')::date;
  v_date DATE := v_today + 19;
  v_start TIMESTAMPTZ;
  v_start2 TIMESTAMPTZ;
  v_ok BOOLEAN;
  v_err TEXT;
  v_appt_id UUID;
  v_appt_id2 UUID;
  v_status TEXT;
  v_deposit INTEGER;
  v_expires TIMESTAMPTZ;
  v_count INTEGER;
  v_reason TEXT;
  v_cal_at TIMESTAMPTZ;
BEGIN
  v_start := (v_date::timestamp + time '09:00') AT TIME ZONE 'America/Bogota';
  v_start2 := (v_date::timestamp + time '10:00') AT TIME ZONE 'America/Bogota';

  UPDATE scheduling_settings SET deposit_hold_minutes = 45 WHERE account_id = v_a;

  INSERT INTO scheduling_services (
    id, account_id, name, duration_min, capacity, price_cents,
    deposit_required, deposit_type, deposit_value
  ) VALUES
    (v_service_fixed, v_a, 'Consulta abono fijo', 60, 1, 5000000, true, 'fixed', 2000000),
    (v_service_percent, v_a, 'Consulta abono %', 60, 1, 999999, true, 'percent', 15);

  INSERT INTO scheduling_service_staff (account_id, service_id, staff_id)
  VALUES (v_a, v_service_fixed, v_staff), (v_a, v_service_percent, v_staff);

  -- Direct book with fixed deposit → pending_payment, no reminders,
  -- booked event pre-marked calendar-processed, 45-min hold TTL.
  SELECT ok, error_code, appointment_id, status, expires_at, deposit_amount_cents
    INTO v_ok, v_err, v_appt_id, v_status, v_expires, v_deposit
  FROM public.scheduling_book_appointment(
    v_a, v_contact, v_conv, v_service_fixed, v_staff, v_start, NULL, 'human',
    NULL, '97000000-0000-4000-8000-000000000001', now()
  );
  IF NOT v_ok OR v_err IS NOT NULL OR v_status <> 'pending_payment'
     OR v_deposit <> 2000000 OR v_expires IS NULL THEN
    RAISE EXCEPTION 'deposit book failed: ok=% err=% status=% dep=% exp=%',
      v_ok, v_err, v_status, v_deposit, v_expires;
  END IF;
  IF v_expires <= now() + interval '40 minutes'
     OR v_expires > now() + interval '50 minutes' THEN
    RAISE EXCEPTION 'deposit hold TTL did not honor deposit_hold_minutes=45 (%)', v_expires;
  END IF;

  SELECT count(*) INTO v_count FROM appointment_reminders WHERE appointment_id = v_appt_id;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'pending_payment deposit created % reminders (expected 0)', v_count;
  END IF;
  SELECT calendar_processed_at INTO v_cal_at FROM appointment_events
  WHERE appointment_id = v_appt_id AND event_type = 'booked';
  IF v_cal_at IS NULL THEN
    RAISE EXCEPTION 'pending_payment booked event should not be in calendar outbox';
  END IF;

  -- pending_payment still blocks the slot via exclusion constraint.
  SELECT ok, error_code INTO v_ok, v_err
  FROM public.scheduling_book_appointment(
    v_a, v_contact, v_conv, v_service_fixed, v_staff, v_start, NULL, 'human',
    NULL, '97000000-0000-4000-8000-000000000002', now()
  );
  IF v_ok OR v_err <> 'slot_taken' THEN
    RAISE EXCEPTION 'pending_payment did not block slot (ok=%, err=%)', v_ok, v_err;
  END IF;

  -- Idempotent replay returns the same pending appointment + deposit snapshot.
  SELECT ok, error_code, appointment_id, status, deposit_amount_cents
    INTO v_ok, v_err, v_appt_id2, v_status, v_deposit
  FROM public.scheduling_book_appointment(
    v_a, v_contact, v_conv, v_service_fixed, v_staff, v_start, NULL, 'human',
    NULL, '97000000-0000-4000-8000-000000000001', now()
  );
  IF NOT v_ok OR v_appt_id2 <> v_appt_id OR v_status <> 'pending_payment'
     OR v_deposit <> 2000000 THEN
    RAISE EXCEPTION 'deposit book replay failed';
  END IF;

  -- Percent floor: 999999 * 15 / 100 = 149999 (floor).
  SELECT ok, error_code, appointment_id, status, deposit_amount_cents
    INTO v_ok, v_err, v_appt_id2, v_status, v_deposit
  FROM public.scheduling_book_appointment(
    v_a, v_contact, v_conv, v_service_percent, v_staff, v_start2, NULL, 'ai',
    NULL, '97000000-0000-4000-8000-000000000003', now()
  );
  IF NOT v_ok OR v_status <> 'pending_payment' OR v_deposit <> 149999 THEN
    RAISE EXCEPTION 'percent deposit failed (ok=%, err=%, dep=%)', v_ok, v_err, v_deposit;
  END IF;

  -- Expire pending_payment → deposit_timeout event + freed slot.
  UPDATE appointments SET hold_expires_at = now() - interval '1 minute'
  WHERE id = v_appt_id;
  SELECT public.scheduling_expire_stale_holds(v_a, v_staff, now()) INTO v_count;
  IF v_count < 1 THEN
    RAISE EXCEPTION 'deposit expiry did not expire pending_payment';
  END IF;
  SELECT status, cancel_reason INTO v_status, v_reason
  FROM appointments WHERE id = v_appt_id;
  IF v_status <> 'expired' OR v_reason <> 'deposit_timeout' THEN
    RAISE EXCEPTION 'expired deposit status/reason = %/%', v_status, v_reason;
  END IF;
  SELECT payload ->> 'reason' INTO v_reason FROM appointment_events
  WHERE appointment_id = v_appt_id AND event_type = 'expired'
  ORDER BY created_at DESC LIMIT 1;
  IF v_reason <> 'deposit_timeout' THEN
    RAISE EXCEPTION 'expired deposit event reason = %', v_reason;
  END IF;

  SELECT ok, error_code, appointment_id INTO v_ok, v_err, v_appt_id2
  FROM public.scheduling_book_appointment(
    v_a, v_contact, v_conv, v_service_fixed, v_staff, v_start, NULL, 'human',
    NULL, '97000000-0000-4000-8000-000000000004', now()
  );
  IF NOT v_ok THEN
    RAISE EXCEPTION 'deposit expired slot was not freed: %', v_err;
  END IF;

  -- Deposit CHECK constraints reject inconsistent configurations.
  BEGIN
    INSERT INTO scheduling_services (account_id, name, duration_min, deposit_required)
    VALUES (v_a, 'Abono inválido', 30, true);
    RAISE EXCEPTION 'deposit_required without value was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO scheduling_services (
      account_id, name, duration_min, deposit_required, deposit_type, deposit_value
    ) VALUES (v_a, 'Abono % inválido', 30, true, 'percent', 150);
    RAISE EXCEPTION 'percent deposit > 100 was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  RAISE NOTICE 'scheduling deposit functional checks passed';
END;
$$;

ROLLBACK;
