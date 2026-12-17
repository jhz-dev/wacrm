BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000001', 'owner-a@ci.test'),
  ('b0000000-0000-4000-8000-000000000002', 'owner-b@ci.test');

DO $$
DECLARE
  v_a UUID;
  v_b UUID;
BEGIN
  SELECT account_id INTO v_a FROM profiles WHERE user_id = 'a0000000-0000-4000-8000-000000000001';
  SELECT account_id INTO v_b FROM profiles WHERE user_id = 'b0000000-0000-4000-8000-000000000002';
  IF v_a IS NULL OR v_b IS NULL THEN
    RAISE EXCEPTION 'signup trigger did not create the two accounts';
  END IF;
  PERFORM set_config('ci.account_a', v_a::text, true);
  PERFORM set_config('ci.account_b', v_b::text, true);

  INSERT INTO contacts (id, user_id, account_id, phone)
  VALUES ('c0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-000000000001', v_a, '15550000001'),
         ('c0000000-0000-4000-8000-00000000000b', 'b0000000-0000-4000-8000-000000000002', v_b, '15550000002');
  INSERT INTO conversations (id, user_id, account_id, contact_id)
  VALUES ('d0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-000000000001', v_a, 'c0000000-0000-4000-8000-00000000000a');
  INSERT INTO messages (id, conversation_id, sender_type, content_text)
  VALUES ('e0000000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-00000000000a', 'customer', 'original');
  INSERT INTO whatsapp_config (user_id, account_id, phone_number_id, access_token)
  VALUES ('a0000000-0000-4000-8000-000000000001', v_a, '100000000000001', 'enc');
  INSERT INTO pipelines (id, user_id, account_id, name)
  VALUES ('f0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-000000000001', v_a, 'A pipeline'),
         ('f0000000-0000-4000-8000-00000000000b', 'b0000000-0000-4000-8000-000000000002', v_b, 'B pipeline');
  INSERT INTO pipeline_stages (id, pipeline_id, name)
  VALUES ('f1000000-0000-4000-8000-00000000000a', 'f0000000-0000-4000-8000-00000000000a', 'A stage'),
         ('f1000000-0000-4000-8000-00000000000b', 'f0000000-0000-4000-8000-00000000000b', 'B stage');

  ALTER TABLE deals DISABLE TRIGGER deals_enforce_pipeline_account;
  INSERT INTO deals (user_id, account_id, pipeline_id, stage_id, contact_id, title, value, status)
  VALUES ('b0000000-0000-4000-8000-000000000002', v_b, 'f0000000-0000-4000-8000-00000000000a',
          'f1000000-0000-4000-8000-00000000000a', 'c0000000-0000-4000-8000-00000000000b', 'planted', 999999, 'open');
  ALTER TABLE deals ENABLE TRIGGER deals_enforce_pipeline_account;
END;
$$;

SELECT set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_count INTEGER;
  v_pipeline JSONB;
BEGIN
  INSERT INTO messages (conversation_id, sender_type, sender_id, content_text)
  VALUES ('d0000000-0000-4000-8000-00000000000a', 'agent', 'a0000000-0000-4000-8000-000000000001', 'own reply');

  BEGIN
    INSERT INTO messages (conversation_id, sender_type, content_text)
    VALUES ('d0000000-0000-4000-8000-00000000000a', 'customer', 'forged');
    RAISE EXCEPTION 'an agent inserted a customer message';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO messages (conversation_id, sender_type, sender_id, content_text)
    VALUES ('d0000000-0000-4000-8000-00000000000a', 'agent', 'b0000000-0000-4000-8000-000000000002', 'impersonated');
    RAISE EXCEPTION 'an agent inserted a message as another user';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE messages SET content_text = 'rewritten' WHERE id = 'e0000000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'an agent rewrote a customer message';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    DELETE FROM messages WHERE id = 'e0000000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'an agent deleted a customer message';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  UPDATE whatsapp_config SET mirror_inbound_media = true WHERE account_id = current_setting('ci.account_a')::uuid;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'an admin could not change the media retention setting';
  END IF;

  BEGIN
    UPDATE whatsapp_config SET phone_number_id = '100000000000002' WHERE account_id = current_setting('ci.account_a')::uuid;
    RAISE EXCEPTION 'an admin changed phone_number_id without Meta verification';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO whatsapp_config (user_id, account_id, phone_number_id, access_token)
    VALUES ('a0000000-0000-4000-8000-000000000001', current_setting('ci.account_a')::uuid, '100000000000003', 'x');
    RAISE EXCEPTION 'an admin inserted a whatsapp_config row directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  v_pipeline := public.dashboard_overview(30, 'UTC') -> 'pipeline';
  IF (SELECT (s ->> 'dealCount')::int FROM jsonb_array_elements(v_pipeline -> 'stages') s
      WHERE s ->> 'id' = 'f1000000-0000-4000-8000-00000000000a') <> 0 THEN
    RAISE EXCEPTION 'another account''s deal was counted on this account''s dashboard';
  END IF;
END;
$$;

SELECT set_config('request.jwt.claims', '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);

DO $$
BEGIN
  BEGIN
    INSERT INTO deals (user_id, account_id, pipeline_id, stage_id, contact_id, title, value, status)
    VALUES ('b0000000-0000-4000-8000-000000000002', current_setting('ci.account_b')::uuid,
            'f0000000-0000-4000-8000-00000000000a', 'f1000000-0000-4000-8000-00000000000a',
            'c0000000-0000-4000-8000-00000000000b', 'cross-tenant', 1, 'open');
    RAISE EXCEPTION 'a deal was created on another account''s pipeline';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  INSERT INTO deals (user_id, account_id, pipeline_id, stage_id, contact_id, title, value, status)
  VALUES ('b0000000-0000-4000-8000-000000000002', current_setting('ci.account_b')::uuid,
          'f0000000-0000-4000-8000-00000000000b', 'f1000000-0000-4000-8000-00000000000b',
          'c0000000-0000-4000-8000-00000000000b', 'own deal', 1, 'open');

  BEGIN
    UPDATE deals SET stage_id = 'f1000000-0000-4000-8000-00000000000a', pipeline_id = 'f0000000-0000-4000-8000-00000000000a'
    WHERE title = 'own deal';
    RAISE EXCEPTION 'a deal was moved onto another account''s stage';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  RAISE NOTICE 'tenant write checks passed';
END;
$$;

-- ============================================================
-- Scheduling core (097) tenant/RLS/write checks
-- ============================================================
RESET ROLE;

INSERT INTO contacts (id, user_id, account_id, phone)
VALUES ('c1000000-0000-4000-8000-00000000000b', 'b0000000-0000-4000-8000-000000000002',
        current_setting('ci.account_b')::uuid, '15550000003');
INSERT INTO conversations (id, user_id, account_id, contact_id)
VALUES ('d1000000-0000-4000-8000-00000000000b', 'b0000000-0000-4000-8000-000000000002',
        current_setting('ci.account_b')::uuid, 'c1000000-0000-4000-8000-00000000000b');

INSERT INTO scheduling_settings (account_id)
VALUES (current_setting('ci.account_a')::uuid),
       (current_setting('ci.account_b')::uuid);

INSERT INTO scheduling_services (id, account_id, name, duration_min)
VALUES ('51000000-0000-4000-8000-00000000000a', current_setting('ci.account_a')::uuid, 'Servicio A', 60),
       ('51000000-0000-4000-8000-00000000000b', current_setting('ci.account_b')::uuid, 'Servicio B', 60);

INSERT INTO scheduling_staff (id, account_id, name)
VALUES ('52000000-0000-4000-8000-0000000000a1', current_setting('ci.account_a')::uuid, 'Staff A1'),
       ('52000000-0000-4000-8000-0000000000a2', current_setting('ci.account_a')::uuid, 'Staff A2'),
       ('52000000-0000-4000-8000-0000000000b1', current_setting('ci.account_b')::uuid, 'Staff B1');

INSERT INTO scheduling_service_staff (account_id, service_id, staff_id)
VALUES (current_setting('ci.account_a')::uuid, '51000000-0000-4000-8000-00000000000a', '52000000-0000-4000-8000-0000000000a1'),
       (current_setting('ci.account_a')::uuid, '51000000-0000-4000-8000-00000000000a', '52000000-0000-4000-8000-0000000000a2'),
       (current_setting('ci.account_b')::uuid, '51000000-0000-4000-8000-00000000000b', '52000000-0000-4000-8000-0000000000b1');

INSERT INTO appointments (
  id, account_id, contact_id, conversation_id, service_id, staff_id,
  starts_at, ends_at, blocked_starts_at, blocked_ends_at, timezone,
  status, source
) VALUES (
  '53000000-0000-4000-8000-00000000000a', current_setting('ci.account_a')::uuid,
  'c0000000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-00000000000a',
  '51000000-0000-4000-8000-00000000000a', '52000000-0000-4000-8000-0000000000a1',
  '2030-01-04T15:00:00Z', '2030-01-04T16:00:00Z', '2030-01-04T15:00:00Z', '2030-01-04T16:00:00Z',
  'America/Bogota', 'confirmed', 'human'
), (
  '53000000-0000-4000-8000-00000000000b', current_setting('ci.account_b')::uuid,
  'c0000000-0000-4000-8000-00000000000b', 'd1000000-0000-4000-8000-00000000000b',
  '51000000-0000-4000-8000-00000000000b', '52000000-0000-4000-8000-0000000000b1',
  '2030-01-04T15:00:00Z', '2030-01-04T16:00:00Z', '2030-01-04T15:00:00Z', '2030-01-04T16:00:00Z',
  'America/Bogota', 'confirmed', 'human'
);

INSERT INTO appointment_events (account_id, appointment_id, event_type, actor_type)
VALUES (current_setting('ci.account_a')::uuid, '53000000-0000-4000-8000-00000000000a', 'booked', 'system'),
       (current_setting('ci.account_b')::uuid, '53000000-0000-4000-8000-00000000000b', 'booked', 'system');

INSERT INTO appointment_reminders (account_id, appointment_id, offset_minutes, run_at)
VALUES (current_setting('ci.account_a')::uuid, '53000000-0000-4000-8000-00000000000a', 1440, '2030-01-03T15:00:00Z');

-- Calendar integration/busy fixtures (099)
INSERT INTO calendar_integrations (
  id, account_id, staff_id, provider, provider_account_email,
  access_token_enc, refresh_token_enc, token_expires_at, scopes, status, last_synced_at
) VALUES (
  '54000000-0000-4000-8000-0000000000a1', current_setting('ci.account_a')::uuid,
  '52000000-0000-4000-8000-0000000000a1', 'google', 'a-cal@ci.test',
  'enc-access-a', 'enc-refresh-a', now() + interval '1 hour',
  ARRAY['https://www.googleapis.com/auth/calendar.events'], 'connected', now()
), (
  '54000000-0000-4000-8000-0000000000b1', current_setting('ci.account_b')::uuid,
  '52000000-0000-4000-8000-0000000000b1', 'google', 'b-cal@ci.test',
  'enc-access-b', 'enc-refresh-b', now() + interval '1 hour',
  ARRAY['https://www.googleapis.com/auth/calendar.events'], 'connected', now()
);

INSERT INTO calendar_busy_blocks (account_id, integration_id, external_event_id, starts_at, ends_at)
VALUES (
  current_setting('ci.account_a')::uuid, '54000000-0000-4000-8000-0000000000a1',
  'evt-a-busy', '2030-01-05T15:00:00Z', '2030-01-05T16:00:00Z'
), (
  current_setting('ci.account_b')::uuid, '54000000-0000-4000-8000-0000000000b1',
  'evt-b-busy', '2030-01-05T15:00:00Z', '2030-01-05T16:00:00Z'
);

-- Direct exclusion constraint behavior (independent of RPCs).
DO $$
BEGIN
  BEGIN
    INSERT INTO appointments (
      account_id, contact_id, service_id, staff_id,
      starts_at, ends_at, blocked_starts_at, blocked_ends_at, timezone, status, source
    ) VALUES (
      current_setting('ci.account_a')::uuid, 'c0000000-0000-4000-8000-00000000000a',
      '51000000-0000-4000-8000-00000000000a', '52000000-0000-4000-8000-0000000000a1',
      '2030-01-04T15:30:00Z', '2030-01-04T16:30:00Z', '2030-01-04T15:30:00Z', '2030-01-04T16:30:00Z',
      'America/Bogota', 'confirmed', 'human'
    );
    RAISE EXCEPTION 'an overlapping appointment was inserted for the same staff';
  EXCEPTION WHEN exclusion_violation THEN NULL;
  END;

  INSERT INTO appointments (
    account_id, contact_id, service_id, staff_id,
    starts_at, ends_at, blocked_starts_at, blocked_ends_at, timezone, status, source
  ) VALUES (
    current_setting('ci.account_a')::uuid, 'c0000000-0000-4000-8000-00000000000a',
    '51000000-0000-4000-8000-00000000000a', '52000000-0000-4000-8000-0000000000a1',
    '2030-01-04T15:30:00Z', '2030-01-04T16:30:00Z', '2030-01-04T15:30:00Z', '2030-01-04T16:30:00Z',
    'America/Bogota', 'cancelled', 'human'
  );
  INSERT INTO appointments (
    account_id, contact_id, service_id, staff_id,
    starts_at, ends_at, blocked_starts_at, blocked_ends_at, timezone, status, source
  ) VALUES (
    current_setting('ci.account_a')::uuid, 'c0000000-0000-4000-8000-00000000000a',
    '51000000-0000-4000-8000-00000000000a', '52000000-0000-4000-8000-0000000000a2',
    '2030-01-04T15:00:00Z', '2030-01-04T16:00:00Z', '2030-01-04T15:00:00Z', '2030-01-04T16:00:00Z',
    'America/Bogota', 'confirmed', 'human'
  );
END;
$$;

SELECT set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_count INTEGER;
  v_id UUID;
BEGIN
  SELECT count(*) INTO v_count FROM appointments;
  IF v_count <> 3 THEN
    RAISE EXCEPTION 'account A saw % appointments (expected only its 3)', v_count;
  END IF;
  IF EXISTS (SELECT 1 FROM appointments WHERE id = '53000000-0000-4000-8000-00000000000b') THEN
    RAISE EXCEPTION 'account A saw account B appointment';
  END IF;
  SELECT count(*) INTO v_count FROM appointment_events;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account A saw % events (expected only its 1)', v_count;
  END IF;
  SELECT count(*) INTO v_count FROM appointment_reminders;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account A saw % reminders (expected only its 1)', v_count;
  END IF;

  SELECT count(*) INTO v_count FROM scheduling_settings WHERE account_id = current_setting('ci.account_b')::uuid;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'account A read account B scheduling_settings';
  END IF;

  INSERT INTO scheduling_services (account_id, name, duration_min)
  VALUES (current_setting('ci.account_a')::uuid, 'Servicio propio A', 30)
  RETURNING id INTO v_id;

  UPDATE scheduling_settings
  SET slot_interval_min = 20, reminder_offsets_min = ARRAY[1440, 120]
  WHERE account_id = current_setting('ci.account_a')::uuid;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account A admin could not update its scheduling_settings';
  END IF;

  BEGIN
    INSERT INTO scheduling_services (account_id, name, duration_min)
    VALUES (current_setting('ci.account_b')::uuid, 'Servicio cruzado', 30);
    RAISE EXCEPTION 'account A inserted a service into account B';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE scheduling_services
    SET account_id = current_setting('ci.account_b')::uuid
    WHERE id = '51000000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'account A moved a service to account B';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO appointments (
      account_id, contact_id, service_id, staff_id,
      starts_at, ends_at, blocked_starts_at, blocked_ends_at, timezone, status, source
    ) VALUES (
      current_setting('ci.account_a')::uuid, 'c0000000-0000-4000-8000-00000000000a',
      '51000000-0000-4000-8000-00000000000a', '52000000-0000-4000-8000-0000000000a1',
      '2030-02-01T15:00:00Z', '2030-02-01T16:00:00Z', '2030-02-01T15:00:00Z', '2030-02-01T16:00:00Z',
      'America/Bogota', 'confirmed', 'human'
    );
    RAISE EXCEPTION 'authenticated inserted an appointment directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE appointments SET notes = 'hacked' WHERE id = '53000000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'authenticated updated an appointment directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    DELETE FROM appointments WHERE id = '53000000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'authenticated deleted an appointment directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO appointment_events (account_id, appointment_id, event_type, actor_type)
    VALUES (current_setting('ci.account_a')::uuid, '53000000-0000-4000-8000-00000000000a', 'booked', 'system');
    RAISE EXCEPTION 'authenticated inserted an appointment event directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE appointment_reminders SET status = 'cancelled'
    WHERE appointment_id = '53000000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'authenticated updated an appointment reminder directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  SELECT count(*) INTO v_count FROM calendar_integrations;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account A saw % calendar integrations (expected only its 1)', v_count;
  END IF;
  IF EXISTS (SELECT 1 FROM calendar_integrations WHERE id = '54000000-0000-4000-8000-0000000000b1') THEN
    RAISE EXCEPTION 'account A saw account B calendar integration';
  END IF;
  SELECT count(*) INTO v_count FROM calendar_busy_blocks;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account A saw % busy blocks (expected only its 1)', v_count;
  END IF;
  IF EXISTS (SELECT 1 FROM calendar_busy_blocks WHERE external_event_id = 'evt-b-busy') THEN
    RAISE EXCEPTION 'account A saw account B busy block';
  END IF;

  BEGIN
    PERFORM access_token_enc FROM calendar_integrations;
    RAISE EXCEPTION 'authenticated read calendar access_token_enc';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM refresh_token_enc FROM calendar_integrations;
    RAISE EXCEPTION 'authenticated read calendar refresh_token_enc';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO calendar_integrations (account_id, staff_id, provider)
    VALUES (current_setting('ci.account_a')::uuid, '52000000-0000-4000-8000-0000000000a1', 'google');
    RAISE EXCEPTION 'authenticated inserted a calendar integration directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE calendar_integrations SET status = 'error'
    WHERE id = '54000000-0000-4000-8000-0000000000a1';
    RAISE EXCEPTION 'authenticated updated a calendar integration directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM calendar_integrations WHERE id = '54000000-0000-4000-8000-0000000000a1';
    RAISE EXCEPTION 'authenticated deleted a calendar integration directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO calendar_busy_blocks (account_id, integration_id, external_event_id, starts_at, ends_at)
    VALUES (
      current_setting('ci.account_a')::uuid, '54000000-0000-4000-8000-0000000000a1',
      'evt-injected', '2030-01-06T15:00:00Z', '2030-01-06T16:00:00Z'
    );
    RAISE EXCEPTION 'authenticated inserted a calendar busy block directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE calendar_busy_blocks SET ends_at = '2030-01-05T17:00:00Z'
    WHERE external_event_id = 'evt-a-busy';
    RAISE EXCEPTION 'authenticated updated a calendar busy block directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM calendar_busy_blocks WHERE external_event_id = 'evt-a-busy';
    RAISE EXCEPTION 'authenticated deleted a calendar busy block directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM public.scheduling_expire_stale_holds(current_setting('ci.account_a')::uuid, NULL, now());
    RAISE EXCEPTION 'authenticated executed scheduling_expire_stale_holds';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM public.scheduling_create_hold(
      current_setting('ci.account_a')::uuid,
      '51000000-0000-4000-8000-00000000000a',
      '52000000-0000-4000-8000-0000000000a1',
      '2030-01-05T15:00:00Z',
      'c0000000-0000-4000-8000-00000000000a',
      'd0000000-0000-4000-8000-00000000000a',
      'ai', NULL, now()
    );
    RAISE EXCEPTION 'authenticated executed scheduling_create_hold';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

SELECT set_config('request.jwt.claims', '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);

DO $$
DECLARE
  v_count INTEGER;
BEGIN
  SELECT count(*) INTO v_count FROM appointments;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account B saw % appointments (expected only its 1)', v_count;
  END IF;
  IF EXISTS (SELECT 1 FROM appointments WHERE id = '53000000-0000-4000-8000-00000000000a') THEN
    RAISE EXCEPTION 'account B saw account A appointment';
  END IF;
  SELECT count(*) INTO v_count FROM appointment_events;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account B saw % events (expected only its 1)', v_count;
  END IF;
  SELECT count(*) INTO v_count FROM appointment_reminders;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'account B saw account A appointment reminders';
  END IF;

  SELECT count(*) INTO v_count FROM calendar_integrations;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account B saw % calendar integrations (expected only its 1)', v_count;
  END IF;
  IF EXISTS (SELECT 1 FROM calendar_integrations WHERE id = '54000000-0000-4000-8000-0000000000a1') THEN
    RAISE EXCEPTION 'account B saw account A calendar integration';
  END IF;
  SELECT count(*) INTO v_count FROM calendar_busy_blocks;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account B saw % busy blocks (expected only its 1)', v_count;
  END IF;
  IF EXISTS (SELECT 1 FROM calendar_busy_blocks WHERE external_event_id = 'evt-a-busy') THEN
    RAISE EXCEPTION 'account B saw account A busy block';
  END IF;
  BEGIN
    PERFORM access_token_enc FROM calendar_integrations;
    RAISE EXCEPTION 'account B read calendar access_token_enc';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  UPDATE scheduling_services SET name = 'hacked'
  WHERE id = '51000000-0000-4000-8000-00000000000a';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'account B updated account A service';
  END IF;

  BEGIN
    INSERT INTO scheduling_services (account_id, name, duration_min)
    VALUES (current_setting('ci.account_a')::uuid, 'Servicio cruzado B', 30);
    RAISE EXCEPTION 'account B inserted a service into account A';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

-- Service-role RPC tenancy checks (cross-account ids rejected).
RESET ROLE;
SET LOCAL ROLE service_role;

DO $$
DECLARE
  v_ok BOOLEAN;
  v_err TEXT;
  v_start TIMESTAMPTZ := '2030-01-05T15:00:00Z';
BEGIN
  SELECT ok, error_code INTO v_ok, v_err FROM public.scheduling_create_hold(
    current_setting('ci.account_a')::uuid,
    '51000000-0000-4000-8000-00000000000b',
    '52000000-0000-4000-8000-0000000000a1',
    v_start, 'c0000000-0000-4000-8000-00000000000a',
    'd0000000-0000-4000-8000-00000000000a', 'ai', NULL, now()
  );
  IF v_ok OR v_err <> 'service_not_found' THEN
    RAISE EXCEPTION 'cross-tenant service was not rejected (ok=%, err=%)', v_ok, v_err;
  END IF;

  SELECT ok, error_code INTO v_ok, v_err FROM public.scheduling_create_hold(
    current_setting('ci.account_a')::uuid,
    '51000000-0000-4000-8000-00000000000a',
    '52000000-0000-4000-8000-0000000000b1',
    v_start, 'c0000000-0000-4000-8000-00000000000a',
    'd0000000-0000-4000-8000-00000000000a', 'ai', NULL, now()
  );
  IF v_ok OR v_err <> 'staff_not_found' THEN
    RAISE EXCEPTION 'cross-tenant staff was not rejected (ok=%, err=%)', v_ok, v_err;
  END IF;

  SELECT ok, error_code INTO v_ok, v_err FROM public.scheduling_create_hold(
    current_setting('ci.account_a')::uuid,
    '51000000-0000-4000-8000-00000000000a',
    '52000000-0000-4000-8000-0000000000a1',
    v_start, 'c0000000-0000-4000-8000-00000000000b',
    'd0000000-0000-4000-8000-00000000000a', 'ai', NULL, now()
  );
  IF v_ok OR v_err <> 'contact_not_found' THEN
    RAISE EXCEPTION 'cross-tenant contact was not rejected (ok=%, err=%)', v_ok, v_err;
  END IF;

  SELECT ok, error_code INTO v_ok, v_err FROM public.scheduling_create_hold(
    current_setting('ci.account_a')::uuid,
    '51000000-0000-4000-8000-00000000000a',
    '52000000-0000-4000-8000-0000000000a1',
    v_start, 'c0000000-0000-4000-8000-00000000000a',
    'd1000000-0000-4000-8000-00000000000b', 'ai', NULL, now()
  );
  IF v_ok OR v_err <> 'conversation_not_found' THEN
    RAISE EXCEPTION 'cross-tenant conversation was not rejected (ok=%, err=%)', v_ok, v_err;
  END IF;

  SELECT ok, error_code INTO v_ok, v_err FROM public.scheduling_cancel_appointment(
    current_setting('ci.account_a')::uuid,
    '53000000-0000-4000-8000-00000000000b',
    'human', NULL, NULL, NULL, now()
  );
  IF v_ok OR v_err <> 'not_found' THEN
    RAISE EXCEPTION 'cross-tenant cancel was not rejected (ok=%, err=%)', v_ok, v_err;
  END IF;

  SELECT ok, error_code INTO v_ok, v_err FROM public.scheduling_reschedule_appointment(
    current_setting('ci.account_a')::uuid,
    '53000000-0000-4000-8000-00000000000b',
    '52000000-0000-4000-8000-0000000000a1',
    v_start, 'human', NULL, NULL, now()
  );
  IF v_ok OR v_err <> 'not_found' THEN
    RAISE EXCEPTION 'cross-tenant reschedule was not rejected (ok=%, err=%)', v_ok, v_err;
  END IF;

  -- Calendar same-account triggers reject cross-tenant references.
  BEGIN
    INSERT INTO calendar_integrations (account_id, staff_id, provider)
    VALUES (
      current_setting('ci.account_a')::uuid,
      '52000000-0000-4000-8000-0000000000b1', 'google'
    );
    RAISE EXCEPTION 'cross-tenant calendar integration was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO calendar_busy_blocks (account_id, integration_id, external_event_id, starts_at, ends_at)
    VALUES (
      current_setting('ci.account_a')::uuid,
      '54000000-0000-4000-8000-0000000000b1',
      'evt-cross', '2030-01-07T15:00:00Z', '2030-01-07T16:00:00Z'
    );
    RAISE EXCEPTION 'cross-tenant calendar busy block was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- 100: deposit CHECK constraints + same-account triggers on
  -- payment_links.appointment_id / appointments.deposit_payment_link_id.
  BEGIN
    INSERT INTO scheduling_services (account_id, name, duration_min, deposit_required)
    VALUES (current_setting('ci.account_a')::uuid, 'Abono inválido', 30, true);
    RAISE EXCEPTION 'deposit_required without value was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO payment_links (
      account_id, contact_id, appointment_id, gateway_link_id, name, amount_cents
    ) VALUES (
      current_setting('ci.account_a')::uuid,
      'c0000000-0000-4000-8000-00000000000a',
      '53000000-0000-4000-8000-00000000000b',
      'gw-cross-appt', 'Abono cruzado', 100000
    );
    RAISE EXCEPTION 'payment link with cross-tenant appointment was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  INSERT INTO payment_links (
    id, account_id, contact_id, gateway_link_id, name, amount_cents
  ) VALUES (
    '55000000-0000-4000-8000-0000000000b1',
    current_setting('ci.account_b')::uuid,
    'c0000000-0000-4000-8000-00000000000b',
    'gw-b-deposit', 'Abono B', 100000
  );

  BEGIN
    INSERT INTO appointments (
      account_id, contact_id, service_id, staff_id,
      starts_at, ends_at, blocked_starts_at, blocked_ends_at, timezone,
      status, source, deposit_payment_link_id
    ) VALUES (
      current_setting('ci.account_a')::uuid,
      'c0000000-0000-4000-8000-00000000000a',
      '51000000-0000-4000-8000-00000000000a',
      '52000000-0000-4000-8000-0000000000a1',
      '2030-02-01T15:00:00Z', '2030-02-01T16:00:00Z',
      '2030-02-01T15:00:00Z', '2030-02-01T16:00:00Z',
      'America/Bogota', 'confirmed', 'human',
      '55000000-0000-4000-8000-0000000000b1'
    );
    RAISE EXCEPTION 'appointment with cross-tenant deposit link was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END;
$$;

-- ============================================================
-- CRM qualification (104) tenant/RLS/check checks
-- ============================================================
RESET ROLE;

INSERT INTO lead_qualifications (
  id, account_id, contact_id, conversation_id, score, temperature, reasons, suggestion
) VALUES (
  '61000000-0000-4000-8000-00000000000a',
  current_setting('ci.account_a')::uuid,
  'c0000000-0000-4000-8000-00000000000a',
  'd0000000-0000-4000-8000-00000000000a',
  85, 'lead_caliente', '["pidió precio"]'::jsonb, 'crear_deal'
), (
  '61000000-0000-4000-8000-00000000000b',
  current_setting('ci.account_b')::uuid,
  'c0000000-0000-4000-8000-00000000000b',
  'd1000000-0000-4000-8000-00000000000b',
  45, 'lead_tibio', '["consultó"]'::jsonb, 'actualizar_deal'
);

SELECT set_config('request.jwt.claims', '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_count INTEGER;
BEGIN
  SELECT count(*) INTO v_count FROM lead_qualifications;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account B saw % lead_qualifications (expected only its 1)', v_count;
  END IF;
  IF EXISTS (SELECT 1 FROM lead_qualifications WHERE id = '61000000-0000-4000-8000-00000000000a') THEN
    RAISE EXCEPTION 'account B saw account A lead qualification';
  END IF;

  BEGIN
    INSERT INTO lead_qualifications (account_id, contact_id, score, temperature, suggestion)
    VALUES (current_setting('ci.account_b')::uuid, 'c0000000-0000-4000-8000-00000000000b', 50, 'lead_tibio', 'tag');
    RAISE EXCEPTION 'an authenticated member inserted a lead qualification';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE lead_qualifications SET score = 10 WHERE id = '61000000-0000-4000-8000-00000000000b';
    RAISE EXCEPTION 'an authenticated member updated a lead qualification';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    DELETE FROM lead_qualifications WHERE id = '61000000-0000-4000-8000-00000000000b';
    RAISE EXCEPTION 'an authenticated member deleted a lead qualification';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

RESET ROLE;
SET LOCAL ROLE service_role;

DO $$
BEGIN
  BEGIN
    INSERT INTO lead_qualifications (account_id, contact_id, score, temperature, suggestion)
    VALUES (
      current_setting('ci.account_a')::uuid,
      'c0000000-0000-4000-8000-00000000000b',
      50, 'lead_tibio', 'tag'
    );
    RAISE EXCEPTION 'cross-tenant lead qualification was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO lead_qualifications (
      account_id, contact_id, conversation_id, score, temperature, suggestion
    ) VALUES (
      current_setting('ci.account_a')::uuid,
      'c0000000-0000-4000-8000-00000000000a',
      'd1000000-0000-4000-8000-00000000000b',
      50, 'lead_tibio', 'tag'
    );
    RAISE EXCEPTION 'cross-tenant lead qualification conversation was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    UPDATE deals SET lead_score = 101 WHERE title = 'own deal';
    RAISE EXCEPTION 'deal lead_score above 100 was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    UPDATE deals SET lead_temperature = 'lead_fuego' WHERE title = 'own deal';
    RAISE EXCEPTION 'invalid deal lead_temperature was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  UPDATE deals
  SET lead_score = 70, lead_temperature = 'lead_caliente', ai_qualified_at = now()
  WHERE title = 'own deal';
END;
$$;

-- ============================================================
-- Collections hardening (105) lifecycle/late payment checks
-- ============================================================
RESET ROLE;

INSERT INTO payment_links (
  id, account_id, contact_id, gateway_link_id, name, amount_cents
) VALUES (
  '55000000-0000-4000-8000-0000000000a2',
  current_setting('ci.account_a')::uuid,
  'c0000000-0000-4000-8000-00000000000a',
  'gw-a-105', 'Link A 105', 100000
);

SELECT set_config('request.jwt.claims', '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_count INTEGER;
BEGIN
  UPDATE payment_links
  SET status = 'cancelled', cancelled_at = now()
  WHERE id = '55000000-0000-4000-8000-0000000000a2';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'account B cancelled account A payment link';
  END IF;
END;
$$;

RESET ROLE;
SET LOCAL ROLE service_role;

DO $$
DECLARE
  v_status TEXT;
  v_expires TIMESTAMPTZ;
BEGIN
  SELECT status, expires_at INTO v_status, v_expires
  FROM payment_links
  WHERE id = '55000000-0000-4000-8000-0000000000a2';
  IF v_status <> 'open' THEN
    RAISE EXCEPTION 'cross-tenant payment link status changed';
  END IF;
  IF v_expires IS NULL THEN
    RAISE EXCEPTION 'payment_links.expires_at default is missing';
  END IF;
END;
$$;

RESET ROLE;

-- ============================================================
-- Pricing Free + Business hybrid + BYOK gating (106)
-- ============================================================
INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
  ('f2000000-0000-4000-8000-000000000001', 'free-106@ci.test', '{"plan":"free"}'::jsonb),
  ('f2000000-0000-4000-8000-000000000002', 'business-106@ci.test', '{"plan":"business"}'::jsonb);

SET LOCAL ROLE service_role;

DO $$
DECLARE
  v_free_account UUID;
  v_business_account UUID;
  v_starter_id UUID;
  v_pro_id UUID;
  v_again UUID;
  v_status TEXT;
  v_plan TEXT;
  v_trial_ends TIMESTAMPTZ;
  v_period_end TIMESTAMPTZ;
  v_count INTEGER;
BEGIN
  SELECT account_id INTO v_free_account
  FROM profiles WHERE user_id = 'f2000000-0000-4000-8000-000000000001';
  SELECT account_id INTO v_business_account
  FROM profiles WHERE user_id = 'f2000000-0000-4000-8000-000000000002';
  IF v_free_account IS NULL OR v_business_account IS NULL THEN
    RAISE EXCEPTION '106 signup accounts were not created';
  END IF;

  -- Free signup trigger -> active rolling subscription, no trial.
  SELECT status, plan_id, trial_ends_at, current_period_end
    INTO v_status, v_plan, v_trial_ends, v_period_end
  FROM subscriptions WHERE account_id = v_free_account;
  IF v_status <> 'active' OR v_plan <> 'free' OR v_trial_ends IS NOT NULL THEN
    RAISE EXCEPTION 'free signup did not create active free subscription (status=%, plan=%, trial=%)',
      v_status, v_plan, v_trial_ends;
  END IF;
  IF v_period_end < now() + interval '27 days' THEN
    RAISE EXCEPTION 'free subscription period is not ~1 month';
  END IF;

  -- Idempotent start_trial for an account that already has a live sub.
  v_again := public.start_trial(v_free_account, 'free');
  IF v_again IS NULL THEN
    RAISE EXCEPTION 'idempotent start_trial returned null';
  END IF;
  SELECT count(*) INTO v_count FROM subscriptions WHERE account_id = v_free_account;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'start_trial was not idempotent (count=%)', v_count;
  END IF;

  -- Free module access: crm_ai only.
  IF NOT public.account_has_module(v_free_account, 'crm_ai')
     OR public.account_has_module(v_free_account, 'collections')
     OR public.account_has_module(v_free_account, 'dian') THEN
    RAISE EXCEPTION 'free module gating is wrong';
  END IF;

  -- Starter trial = 15 days from catalog.
  v_starter_id := public.start_trial(current_setting('ci.account_a')::uuid, 'starter');
  SELECT status, trial_ends_at INTO v_status, v_trial_ends
  FROM subscriptions WHERE id = v_starter_id;
  IF v_status <> 'trialing' OR v_trial_ends < now() + interval '14 days'
     OR v_trial_ends > now() + interval '16 days' THEN
    RAISE EXCEPTION 'starter trial is not 15 days (status=%, trial=%)', v_status, v_trial_ends;
  END IF;

  -- Pro trial = 20 days from catalog.
  v_pro_id := public.start_trial(current_setting('ci.account_b')::uuid, 'pro');
  SELECT status, trial_ends_at INTO v_status, v_trial_ends
  FROM subscriptions WHERE id = v_pro_id;
  IF v_status <> 'trialing' OR v_trial_ends < now() + interval '19 days'
     OR v_trial_ends > now() + interval '21 days' THEN
    RAISE EXCEPTION 'pro trial is not 20 days (status=%, trial=%)', v_status, v_trial_ends;
  END IF;

  -- Unknown plan still raises.
  BEGIN
    PERFORM public.start_trial(current_setting('ci.account_a')::uuid, 'nope');
    RAISE EXCEPTION 'unknown plan did not raise';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'plan desconocido%' THEN RAISE; END IF;
  END;

  -- BYOK only Business; cross-account Business does not enable starter/free.
  IF public.account_allows_byok(v_free_account) THEN
    RAISE EXCEPTION 'free account allows BYOK';
  END IF;
  IF public.account_allows_byok(current_setting('ci.account_a')::uuid) THEN
    RAISE EXCEPTION 'starter account allows BYOK';
  END IF;
  IF public.account_allows_byok(current_setting('ci.account_b')::uuid) THEN
    RAISE EXCEPTION 'pro account allows BYOK';
  END IF;
  IF NOT public.account_allows_byok(v_business_account) THEN
    RAISE EXCEPTION 'business trial does not allow BYOK';
  END IF;

  -- billing_invoices.plan_id FK accepts valid plan and rejects unknown.
  INSERT INTO billing_invoices (
    id, account_id, subscription_id, number, amount_cop, status,
    period_start, period_end, due_date, plan_id
  ) VALUES (
    'f3000000-0000-4000-8000-000000000001',
    current_setting('ci.account_a')::uuid, v_starter_id,
    'SUB-106-TEST-1', 90000, 'open',
    current_date, current_date + 30, current_date + 5, 'starter'
  );
  BEGIN
    INSERT INTO billing_invoices (
      account_id, subscription_id, number, amount_cop, status,
      period_start, period_end, due_date, plan_id
    ) VALUES (
      current_setting('ci.account_a')::uuid, v_starter_id,
      'SUB-106-TEST-2', 90000, 'open',
      current_date, current_date + 30, current_date + 5, 'nope'
    );
    RAISE EXCEPTION 'billing_invoices.plan_id accepted an unknown plan';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
END;
$$;

-- Authenticated cannot execute account_allows_byok (service_role only).
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  BEGIN
    PERFORM public.account_allows_byok(current_setting('ci.account_a')::uuid);
    RAISE EXCEPTION 'authenticated executed account_allows_byok';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

RESET ROLE;

-- ============================================================
-- Seat management cross-tenant isolation (107)
-- ============================================================
INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
  ('a2000000-0000-4000-8000-000000000001', 'seat-a-107@ci.test', '{"plan":"business"}'::jsonb),
  ('b2000000-0000-4000-8000-000000000002', 'seat-b-107@ci.test', '{"plan":"business"}'::jsonb);

SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_a UUID;
  v_b UUID;
BEGIN
  SELECT account_id INTO v_a FROM profiles
  WHERE user_id = 'a2000000-0000-4000-8000-000000000001';
  SELECT account_id INTO v_b FROM profiles
  WHERE user_id = 'b2000000-0000-4000-8000-000000000002';
  IF v_a IS NULL OR v_b IS NULL THEN
    RAISE EXCEPTION '107 cross-tenant fixtures missing accounts';
  END IF;
  PERFORM set_config('ci.seat_a', v_a::text, true);
  PERFORM set_config('ci.seat_b', v_b::text, true);
  PERFORM set_config('ci.seat_a_initial',
    (SELECT seats::text FROM subscriptions WHERE account_id = v_a), true);
END;
$$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"b2000000-0000-4000-8000-000000000002","role":"authenticated"}', true);

DO $$
DECLARE
  v_a UUID := current_setting('ci.seat_a')::uuid;
BEGIN
  -- B no puede leer el estado de asientos de A.
  BEGIN
    PERFORM 1 FROM public.account_seat_state(v_a);
    RAISE EXCEPTION 'account B read account A seat state';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- B no puede ejecutar el helper interno.
  BEGIN
    PERFORM public.account_seat_limit(v_a);
    RAISE EXCEPTION 'authenticated executed account_seat_limit';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Cambiar asientos solo afecta la cuenta propia de B.
  PERFORM public.set_business_seats(3);

  -- B (Business, ahora 3 asientos) puede reservar 2 invitaciones pero no 3.
  PERFORM 1 FROM public.create_account_invitation(
    'agent'::account_role_enum, 'B pending 1', now() + interval '7 days', 'hash-b-1'
  );
  PERFORM 1 FROM public.create_account_invitation(
    'agent'::account_role_enum, 'B pending 2', now() + interval '7 days', 'hash-b-2'
  );
  BEGIN
    PERFORM 1 FROM public.create_account_invitation(
      'agent'::account_role_enum, 'B overflow', now() + interval '7 days', 'hash-b-3'
    );
    RAISE EXCEPTION 'account B exceeded its own seat limit';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'seat_limit_reached%' THEN RAISE; END IF;
  END;
END;
$$;

RESET ROLE;
SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_a UUID := current_setting('ci.seat_a')::uuid;
  v_b UUID := current_setting('ci.seat_b')::uuid;
  v_a_seats INTEGER;
  v_invites_a INTEGER;
BEGIN
  SELECT seats INTO v_a_seats FROM subscriptions WHERE account_id = v_a;
  IF v_a_seats <> current_setting('ci.seat_a_initial')::integer THEN
    RAISE EXCEPTION 'account B changed account A seats';
  END IF;
  SELECT count(*) INTO v_invites_a FROM account_invitations WHERE account_id = v_a;
  IF v_invites_a <> 0 THEN
    RAISE EXCEPTION 'account B created an invitation in account A';
  END IF;
  IF (SELECT seats FROM subscriptions WHERE account_id = v_b) <> 3 THEN
    RAISE EXCEPTION 'account B seats update did not persist';
  END IF;
END;
$$;
RESET ROLE;

-- ============================================================
-- Annual billing interval (111)
-- ============================================================
SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_account UUID := current_setting('ci.account_a')::uuid;
  v_sub_id UUID;
  v_session_id UUID;
  v_interval TEXT;
BEGIN
  SELECT id INTO v_sub_id FROM subscriptions WHERE account_id = v_account LIMIT 1;
  IF v_sub_id IS NULL THEN
    RAISE EXCEPTION '111 fixture missing subscription';
  END IF;
  SELECT billing_interval INTO v_interval FROM subscriptions WHERE id = v_sub_id;
  IF v_interval <> 'monthly' THEN
    RAISE EXCEPTION 'subscription billing_interval default is not monthly: %', v_interval;
  END IF;
  UPDATE subscriptions SET billing_interval = 'yearly' WHERE id = v_sub_id;
  IF (SELECT billing_interval FROM subscriptions WHERE id = v_sub_id) <> 'yearly' THEN
    RAISE EXCEPTION 'subscription billing_interval update to yearly failed';
  END IF;
  BEGIN
    UPDATE subscriptions SET billing_interval = 'weekly' WHERE id = v_sub_id;
    RAISE EXCEPTION 'subscriptions billing_interval check accepted an invalid value';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  SELECT billing_interval INTO v_interval FROM billing_invoices
  WHERE id = 'f3000000-0000-4000-8000-000000000001';
  IF v_interval <> 'monthly' THEN
    RAISE EXCEPTION 'billing_invoices billing_interval default is not monthly: %', v_interval;
  END IF;
  UPDATE billing_invoices SET billing_interval = 'yearly'
  WHERE id = 'f3000000-0000-4000-8000-000000000001';
  BEGIN
    UPDATE billing_invoices SET billing_interval = 'weekly'
    WHERE id = 'f3000000-0000-4000-8000-000000000001';
    RAISE EXCEPTION 'billing_invoices billing_interval check accepted an invalid value';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  INSERT INTO checkout_sessions (account_id, plan_id, payment_source_id, status)
  VALUES (v_account, 'starter', 'src-111-test', 'pending')
  RETURNING id INTO v_session_id;
  SELECT billing_interval INTO v_interval FROM checkout_sessions WHERE id = v_session_id;
  IF v_interval <> 'monthly' THEN
    RAISE EXCEPTION 'checkout_sessions billing_interval default is not monthly: %', v_interval;
  END IF;
  UPDATE checkout_sessions SET billing_interval = 'yearly' WHERE id = v_session_id;
  BEGIN
    UPDATE checkout_sessions SET billing_interval = 'weekly' WHERE id = v_session_id;
    RAISE EXCEPTION 'checkout_sessions billing_interval check accepted an invalid value';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END;
$$;
RESET ROLE;

-- ============================================================
-- Feature flags + entitlements (112)
-- ============================================================
SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_account UUID := current_setting('ci.account_a')::uuid;
  v_count INTEGER;
BEGIN
  INSERT INTO public.account_feature_overrides (account_id, feature_key, enabled, reason)
  VALUES (v_account, 'scheduling', true, '112 tenant check')
  ON CONFLICT (account_id, feature_key) DO UPDATE SET enabled = EXCLUDED.enabled;

  IF NOT public.account_has_feature(v_account, 'scheduling') THEN
    RAISE EXCEPTION 'active override did not grant the feature in tenant fixture';
  END IF;

  SELECT count(*) INTO v_count
  FROM public.feature_flag_audit
  WHERE entity = 'account_override'
    AND entity_key = v_account::text || ':scheduling'
    AND action = 'insert';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account override insert was not audited in tenant fixture (count=%)', v_count;
  END IF;
END;
$$;

SET LOCAL ROLE authenticated;
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}',
  true
);
DO $$
DECLARE
  v_account UUID := current_setting('ci.account_a')::uuid;
BEGIN
  BEGIN
    PERFORM 1 FROM public.feature_flags LIMIT 1;
    RAISE EXCEPTION 'account B read feature_flags directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM public.feature_flag_rules LIMIT 1;
    RAISE EXCEPTION 'account B read feature_flag_rules directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM public.account_feature_overrides LIMIT 1;
    RAISE EXCEPTION 'account B read account_feature_overrides directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.account_feature_overrides (account_id, feature_key, enabled)
    VALUES (v_account, 'parser', true);
    RAISE EXCEPTION 'account B inserted an account feature override';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM public.account_has_feature(v_account, 'scheduling');
    RAISE EXCEPTION 'account B executed account_has_feature';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;
RESET ROLE;

-- ============================================================
-- Manual payments (113) tenant/RLS checks
-- ============================================================
SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_a UUID := current_setting('ci.account_a')::uuid;
  v_b UUID := current_setting('ci.account_b')::uuid;
BEGIN
  INSERT INTO public.account_bank_accounts (
    id, account_id, label, bank_name, account_type, account_number,
    id_type, id_number, holder_name, bre_b_key, is_default
  ) VALUES
    (
      '71000000-0000-4000-8000-00000000000a', v_a, 'Ahorros A', 'Bancolombia',
      'savings', '1234567890', 'cc', '1020304050', 'Comercio A', 'bre-b-a', true
    ),
    (
      '71000000-0000-4000-8000-00000000000b', v_b, 'Ahorros B', 'Davivienda',
      'checking', '9876543210', 'nit', '900123456', 'Comercio B', null, true
    );

  INSERT INTO public.manual_payment_requests (
    id, account_id, contact_id, conversation_id, bank_account_id,
    bank_account_snapshot, amount_cents, concept, status, request_id
  ) VALUES
    (
      '72000000-0000-4000-8000-00000000000a', v_a,
      'c0000000-0000-4000-8000-00000000000a',
      'd0000000-0000-4000-8000-00000000000a',
      '71000000-0000-4000-8000-00000000000a',
      '{"label":"Ahorros A","accountNumber":"1234567890"}'::jsonb,
      5000000, 'Cobro A', 'pending',
      '73000000-0000-4000-8000-00000000000a'
    ),
    (
      '72000000-0000-4000-8000-00000000000b', v_b,
      'c0000000-0000-4000-8000-00000000000b',
      'd1000000-0000-4000-8000-00000000000b',
      '71000000-0000-4000-8000-00000000000b',
      '{"label":"Ahorros B","accountNumber":"9876543210"}'::jsonb,
      3000000, 'Cobro B', 'pending',
      '73000000-0000-4000-8000-00000000000b'
    );

  INSERT INTO public.parser_documents (
    id, account_id, source_channel, input_kind, status, purpose,
    payment_request_id, storage_path
  ) VALUES (
    '74000000-0000-4000-8000-00000000000a', v_a, 'whatsapp_media', 'image',
    'needs_review', 'payment_receipt',
    '72000000-0000-4000-8000-00000000000a',
    'chat-media/account-' || v_a::text || '/inbound/receipt-a.jpg'
  ), (
    '74000000-0000-4000-8000-00000000000b', v_b, 'whatsapp_media', 'image',
    'needs_review', 'payment_receipt',
    '72000000-0000-4000-8000-00000000000b',
    'chat-media/account-' || v_b::text || '/inbound/receipt-b.jpg'
  );

  INSERT INTO public.manual_payment_receipts (
    id, account_id, payment_request_id, parser_document_id, status
  ) VALUES
    (
      '75000000-0000-4000-8000-00000000000a', v_a,
      '72000000-0000-4000-8000-00000000000a',
      '74000000-0000-4000-8000-00000000000a', 'needs_review'
    ),
    (
      '75000000-0000-4000-8000-00000000000b', v_b,
      '72000000-0000-4000-8000-00000000000b',
      '74000000-0000-4000-8000-00000000000b', 'needs_review'
    );
END;
$$;

SET LOCAL ROLE authenticated;
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}',
  true
);
DO $$
DECLARE
  v_count INTEGER;
BEGIN
  SELECT count(*) INTO v_count FROM public.account_bank_accounts;
  IF v_count <> 1 OR EXISTS (
    SELECT 1 FROM public.account_bank_accounts
    WHERE id = '71000000-0000-4000-8000-00000000000a'
  ) THEN
    RAISE EXCEPTION 'account B saw account A bank accounts (count=%)', v_count;
  END IF;

  SELECT count(*) INTO v_count FROM public.manual_payment_requests;
  IF v_count <> 1 OR EXISTS (
    SELECT 1 FROM public.manual_payment_requests
    WHERE id = '72000000-0000-4000-8000-00000000000a'
  ) THEN
    RAISE EXCEPTION 'account B saw account A manual payment requests (count=%)', v_count;
  END IF;

  SELECT count(*) INTO v_count FROM public.manual_payment_receipts;
  IF v_count <> 1 OR EXISTS (
    SELECT 1 FROM public.manual_payment_receipts
    WHERE id = '75000000-0000-4000-8000-00000000000a'
  ) THEN
    RAISE EXCEPTION 'account B saw account A manual payment receipts (count=%)', v_count;
  END IF;

  BEGIN
    INSERT INTO public.account_bank_accounts (
      account_id, label, bank_name, account_type, account_number,
      id_type, id_number, holder_name
    ) VALUES (
      current_setting('ci.account_b')::uuid, 'Propia', 'Banco', 'savings',
      '11112222', 'cc', '12345678', 'Titular'
    );
    RAISE EXCEPTION 'an authenticated member inserted a bank account';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE public.account_bank_accounts SET label = 'hacked'
    WHERE id = '71000000-0000-4000-8000-00000000000b';
    RAISE EXCEPTION 'an authenticated member updated a bank account';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    DELETE FROM public.account_bank_accounts
    WHERE id = '71000000-0000-4000-8000-00000000000b';
    RAISE EXCEPTION 'an authenticated member deleted a bank account';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE public.manual_payment_requests SET status = 'confirmed'
    WHERE id = '72000000-0000-4000-8000-00000000000b';
    RAISE EXCEPTION 'an authenticated member updated a manual payment request';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE public.manual_payment_receipts SET status = 'confirmed'
    WHERE id = '75000000-0000-4000-8000-00000000000b';
    RAISE EXCEPTION 'an authenticated member updated a manual payment receipt';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

RESET ROLE;

ROLLBACK;
