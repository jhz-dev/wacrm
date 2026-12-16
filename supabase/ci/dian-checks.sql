-- Functional SQL checks for the DIAN core (102).
-- Run with psql against a freshly migrated local/CI DB:
--   docker exec -i "$db" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < supabase/ci/dian-checks.sql
-- Everything runs in one transaction and rolls back.

BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a4000000-0000-4000-8000-000000000001', 'dian-a@ci.test'),
  ('b4000000-0000-4000-8000-000000000002', 'dian-b@ci.test'),
  ('c4000000-0000-4000-8000-000000000003', 'dian-c@ci.test');

DO $$
DECLARE
  v_a UUID;
  v_b UUID;
  v_c UUID;
BEGIN
  SELECT account_id INTO v_a FROM profiles WHERE user_id = 'a4000000-0000-4000-8000-000000000001';
  SELECT account_id INTO v_b FROM profiles WHERE user_id = 'b4000000-0000-4000-8000-000000000002';
  SELECT account_id INTO v_c FROM profiles WHERE user_id = 'c4000000-0000-4000-8000-000000000003';
  IF v_a IS NULL OR v_b IS NULL OR v_c IS NULL THEN
    RAISE EXCEPTION 'signup trigger did not create dian test accounts';
  END IF;
  PERFORM set_config('ci.dian_account_a', v_a::text, true);
  PERFORM set_config('ci.dian_account_b', v_b::text, true);
  PERFORM set_config('ci.dian_account_c', v_c::text, true);

  INSERT INTO contacts (id, user_id, account_id, phone, name) VALUES
    ('c4000000-0000-4000-8000-00000000000a', 'a4000000-0000-4000-8000-000000000001', v_a, '15551000001', 'Cliente A'),
    ('c4000000-0000-4000-8000-00000000000b', 'b4000000-0000-4000-8000-000000000002', v_b, '15551000002', 'Cliente B');

  INSERT INTO dian_configs (
    id, account_id, provider, environment, status, legal_name, nit, dv,
    provider_token_enc, certificate_enc, certificate_password_enc
  ) VALUES
    (
      'a4100000-0000-4000-8000-0000000000a1', v_a, 'matias', 'test', 'validated',
      'Emisor A SAS', '900123456', '4', 'cipher-token-a', 'cipher-cert-a', 'cipher-pass-a'
    ),
    (
      'a4100000-0000-4000-8000-0000000000b1', v_b, 'matias', 'test', 'validated',
      'Emisor B SAS', '900654321', '7', 'cipher-token-b', 'cipher-cert-b', 'cipher-pass-b'
    );

  INSERT INTO dian_contact_profiles (
    account_id, contact_id, doc_type, doc_number, dv, municipality_code, address, email
  ) VALUES
    (v_a, 'c4000000-0000-4000-8000-00000000000a', '31', '900123456', '4', '11001', 'Calle 1 # 2-3', 'cliente-a@ci.test'),
    (v_b, 'c4000000-0000-4000-8000-00000000000b', '31', '900654321', '7', '11001', 'Calle 4 # 5-6', 'cliente-b@ci.test');

  INSERT INTO dian_invoices (
    id, account_id, document_type, status, contact_id, idempotency_key,
    subtotal_cents, iva_cents, tax_total_cents, total_cents
  ) VALUES
    (
      'a4200000-0000-4000-8000-00000000000a', v_a, 'invoice', 'draft',
      'c4000000-0000-4000-8000-00000000000a', 'dian-ci-a-1',
      10000, 1900, 1900, 11900
    ),
    (
      'b4200000-0000-4000-8000-00000000000b', v_b, 'invoice', 'draft',
      'c4000000-0000-4000-8000-00000000000b', 'dian-ci-b-1',
      10000, 1900, 1900, 11900
    ),
    (
      'c4200000-0000-4000-8000-00000000000c', v_c, 'invoice', 'draft',
      NULL, 'dian-ci-c-1',
      0, 0, 0, 0
    );

  INSERT INTO dian_invoice_items (
    account_id, invoice_id, line_number, description,
    quantity_micros, unit_price_cents, gross_cents,
    discount_cents, tax_base_cents, tax_type, tax_rate_bp, tax_cents, line_total_cents
  ) VALUES
    (
      v_a, 'a4200000-0000-4000-8000-00000000000a', 1, 'Servicio A',
      1000000, 10000, 10000, 0, 10000, 'iva', 1900, 1900, 11900
    ),
    (
      v_b, 'b4200000-0000-4000-8000-00000000000b', 1, 'Servicio B',
      1000000, 10000, 10000, 0, 10000, 'iva', 1900, 1900, 11900
    );

  INSERT INTO dian_events (account_id, invoice_id, event_type, provider_event_id) VALUES
    (v_a, 'a4200000-0000-4000-8000-00000000000a', 'webhook_received', 'evt-ci-a-1'),
    (v_b, 'b4200000-0000-4000-8000-00000000000b', 'webhook_received', 'evt-ci-b-1');
END;
$$;

-- ============================================================
-- 1. RLS: authenticated sees only its account, no writes, secrets hidden
-- ============================================================
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"a4000000-0000-4000-8000-000000000001","role":"authenticated"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_count INTEGER;
  v_secret TEXT;
  v_table TEXT;
  v_a UUID := current_setting('ci.dian_account_a')::uuid;
BEGIN
  SELECT count(*) INTO v_count FROM dian_configs;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account A saw % dian_configs (expected 1)', v_count;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM dian_configs WHERE account_id = v_a AND legal_name = 'Emisor A SAS') THEN
    RAISE EXCEPTION 'account A cannot read its own public dian_configs columns';
  END IF;

  SELECT count(*) INTO v_count FROM dian_contact_profiles;
  IF v_count <> 1 OR EXISTS (SELECT 1 FROM dian_contact_profiles WHERE account_id <> v_a) THEN
    RAISE EXCEPTION 'account A dian_contact_profiles isolation failed';
  END IF;

  SELECT count(*) INTO v_count FROM dian_invoices;
  IF v_count <> 1 OR EXISTS (SELECT 1 FROM dian_invoices WHERE account_id <> v_a) THEN
    RAISE EXCEPTION 'account A dian_invoices isolation failed';
  END IF;

  SELECT count(*) INTO v_count FROM dian_invoice_items;
  IF v_count <> 1 OR EXISTS (SELECT 1 FROM dian_invoice_items WHERE account_id <> v_a) THEN
    RAISE EXCEPTION 'account A dian_invoice_items isolation failed';
  END IF;

  SELECT count(*) INTO v_count FROM dian_events;
  IF v_count <> 1 OR EXISTS (SELECT 1 FROM dian_events WHERE account_id <> v_a) THEN
    RAISE EXCEPTION 'account A dian_events isolation failed';
  END IF;

  -- Secret ciphertext columns are not granted to authenticated.
  FOREACH v_secret IN ARRAY ARRAY[
    'provider_token_enc', 'provider_webhook_secret_enc', 'software_pin_enc',
    'certificate_enc', 'certificate_password_enc'
  ] LOOP
    BEGIN
      EXECUTE format('SELECT %I FROM dian_configs LIMIT 1', v_secret);
      RAISE EXCEPTION 'authenticated read dian_configs.%', v_secret;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  -- Outbox is internal: authenticated cannot read it.
  BEGIN
    PERFORM 1 FROM dian_outbox LIMIT 1;
    RAISE EXCEPTION 'authenticated read dian_outbox';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- No direct writes on any of the six tables.
  FOREACH v_table IN ARRAY ARRAY[
    'dian_configs', 'dian_contact_profiles', 'dian_invoices',
    'dian_invoice_items', 'dian_events', 'dian_outbox'
  ] LOOP
    BEGIN
      EXECUTE format(
        'INSERT INTO public.%I (account_id) VALUES (%L)',
        v_table, v_a
      );
      RAISE EXCEPTION 'authenticated inserted into %', v_table;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
      EXECUTE format('UPDATE public.%I SET account_id = account_id WHERE false', v_table);
      RAISE EXCEPTION 'authenticated updated %', v_table;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
      EXECUTE format('DELETE FROM public.%I WHERE false', v_table);
      RAISE EXCEPTION 'authenticated deleted from %', v_table;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  -- Internal RPCs are not executable by authenticated.
  BEGIN
    PERFORM public.dian_claim_outbox_job('auth-worker', 120);
    RAISE EXCEPTION 'authenticated executed dian_claim_outbox_job';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM public.dian_reap_expired_outbox(5);
    RAISE EXCEPTION 'authenticated executed dian_reap_expired_outbox';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM public.dian_confirm_invoice(
      v_a, 'a4200000-0000-4000-8000-00000000000a',
      'a4000000-0000-4000-8000-000000000001', 'ci-auth-confirm', 'issue_invoice'
    );
    RAISE EXCEPTION 'authenticated executed dian_confirm_invoice';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

SELECT set_config(
  'request.jwt.claims',
  '{"sub":"b4000000-0000-4000-8000-000000000002","role":"authenticated"}',
  true
);

DO $$
DECLARE
  v_count INTEGER;
  v_b UUID := current_setting('ci.dian_account_b')::uuid;
BEGIN
  SELECT count(*) INTO v_count FROM dian_configs;
  IF v_count <> 1 OR NOT EXISTS (SELECT 1 FROM dian_configs WHERE account_id = v_b) THEN
    RAISE EXCEPTION 'account B dian_configs isolation failed';
  END IF;
  SELECT count(*) INTO v_count FROM dian_contact_profiles;
  IF v_count <> 1 OR EXISTS (SELECT 1 FROM dian_contact_profiles WHERE account_id <> v_b) THEN
    RAISE EXCEPTION 'account B dian_contact_profiles isolation failed';
  END IF;
  SELECT count(*) INTO v_count FROM dian_invoices;
  IF v_count <> 1 OR EXISTS (SELECT 1 FROM dian_invoices WHERE account_id <> v_b) THEN
    RAISE EXCEPTION 'account B dian_invoices isolation failed';
  END IF;
  SELECT count(*) INTO v_count FROM dian_invoice_items;
  IF v_count <> 1 OR EXISTS (SELECT 1 FROM dian_invoice_items WHERE account_id <> v_b) THEN
    RAISE EXCEPTION 'account B dian_invoice_items isolation failed';
  END IF;
  SELECT count(*) INTO v_count FROM dian_events;
  IF v_count <> 1 OR EXISTS (SELECT 1 FROM dian_events WHERE account_id <> v_b) THEN
    RAISE EXCEPTION 'account B dian_events isolation failed';
  END IF;
END;
$$;

-- Anon has no privileges at all on dian tables.
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SET LOCAL ROLE anon;

DO $$
DECLARE
  v_table TEXT;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'dian_configs', 'dian_contact_profiles', 'dian_invoices',
    'dian_invoice_items', 'dian_events', 'dian_outbox'
  ] LOOP
    BEGIN
      EXECUTE format('SELECT 1 FROM public.%I LIMIT 1', v_table);
      RAISE EXCEPTION 'anon read %', v_table;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
END;
$$;

-- ============================================================
-- 2. Service-role constraints, triggers, unique keys, bucket
-- ============================================================
RESET ROLE;
SELECT set_config('request.jwt.claims', '', true);

DO $$
DECLARE
  v_a UUID := current_setting('ci.dian_account_a')::uuid;
  v_b UUID := current_setting('ci.dian_account_b')::uuid;
  v_c UUID := current_setting('ci.dian_account_c')::uuid;
BEGIN
  -- idempotency_key unique per account (23505), allowed in another account.
  BEGIN
    INSERT INTO dian_invoices (account_id, idempotency_key)
    VALUES (v_a, 'dian-ci-a-1');
    RAISE EXCEPTION 'duplicate idempotency_key in the same account was inserted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  INSERT INTO dian_invoices (account_id, idempotency_key)
  VALUES (v_c, 'dian-ci-a-1');

  -- invoice number unique per account/document_type/prefix.
  UPDATE dian_invoices
  SET prefix = 'FE', number = 1
  WHERE id = 'a4200000-0000-4000-8000-00000000000a';
  BEGIN
    INSERT INTO dian_invoices (account_id, prefix, number, idempotency_key)
    VALUES (v_a, 'FE', 1, 'dian-ci-number-dup');
    RAISE EXCEPTION 'duplicate invoice number in the same account was inserted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- provider_document_id unique per provider (global partial unique).
  UPDATE dian_invoices
  SET provider = 'matias', provider_document_id = 'doc-ci-1'
  WHERE id = 'a4200000-0000-4000-8000-00000000000a';
  BEGIN
    UPDATE dian_invoices
    SET provider = 'matias', provider_document_id = 'doc-ci-1'
    WHERE id = 'b4200000-0000-4000-8000-00000000000b';
    RAISE EXCEPTION 'duplicate provider_document_id was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- provider_event_id unique per account; allowed in another account.
  BEGIN
    INSERT INTO dian_events (account_id, event_type, provider_event_id)
    VALUES (v_a, 'webhook_received', 'evt-ci-a-1');
    RAISE EXCEPTION 'duplicate provider_event_id in the same account was inserted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  INSERT INTO dian_events (account_id, event_type, provider_event_id)
  VALUES (v_b, 'webhook_received', 'evt-ci-a-1');

  -- outbox dedupe_key unique per account; allowed in another account.
  INSERT INTO dian_outbox (account_id, job_type, dedupe_key, status)
  VALUES (v_a, 'refresh_status', 'ci-dedupe-1', 'done');
  BEGIN
    INSERT INTO dian_outbox (account_id, job_type, dedupe_key, status)
    VALUES (v_a, 'refresh_status', 'ci-dedupe-1', 'done');
    RAISE EXCEPTION 'duplicate outbox dedupe_key in the same account was inserted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  INSERT INTO dian_outbox (account_id, job_type, dedupe_key, status)
  VALUES (v_b, 'refresh_status', 'ci-dedupe-1', 'done');

  -- Arithmetic CHECKs reject inconsistent invoice totals and item lines.
  BEGIN
    INSERT INTO dian_invoices (
      account_id, idempotency_key,
      subtotal_cents, iva_cents, tax_total_cents, total_cents
    ) VALUES (v_a, 'dian-ci-bad-total', 100, 0, 0, 50);
    RAISE EXCEPTION 'inconsistent invoice total was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO dian_invoice_items (
      account_id, invoice_id, line_number, description,
      quantity_micros, unit_price_cents, gross_cents,
      discount_cents, tax_base_cents, tax_type, tax_rate_bp, tax_cents, line_total_cents
    ) VALUES (
      v_a, 'a4200000-0000-4000-8000-00000000000a', 2, 'Bad line',
      1000000, 10000, 10000, 0, 10000, 'iva', 1900, 1900, 99999
    );
    RAISE EXCEPTION 'inconsistent invoice item line was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO dian_invoice_items (
      account_id, invoice_id, line_number, description,
      quantity_micros, unit_price_cents, gross_cents,
      discount_cents, tax_base_cents, tax_type, tax_rate_bp, tax_cents, line_total_cents
    ) VALUES (
      v_a, 'a4200000-0000-4000-8000-00000000000a', 2, 'Exempt with rate',
      1000000, 10000, 10000, 0, 10000, 'excluded', 1900, 0, 10000
    );
    RAISE EXCEPTION 'excluded item with non-zero rate was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Cross-account triggers reject item/event/outbox/profile pointing at another account.
  BEGIN
    INSERT INTO dian_invoice_items (
      account_id, invoice_id, line_number, description,
      quantity_micros, unit_price_cents, gross_cents,
      discount_cents, tax_base_cents, tax_type, tax_rate_bp, tax_cents, line_total_cents
    ) VALUES (
      v_a, 'b4200000-0000-4000-8000-00000000000b', 2, 'Cross',
      1000000, 10000, 10000, 0, 10000, 'iva', 1900, 1900, 11900
    );
    RAISE EXCEPTION 'cross-account dian invoice item was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO dian_events (account_id, invoice_id, event_type)
    VALUES (v_a, 'b4200000-0000-4000-8000-00000000000b', 'webhook_received');
    RAISE EXCEPTION 'cross-account dian event was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO dian_outbox (account_id, invoice_id, job_type)
    VALUES (v_a, 'b4200000-0000-4000-8000-00000000000b', 'refresh_status');
    RAISE EXCEPTION 'cross-account dian outbox row was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO dian_contact_profiles (account_id, contact_id, doc_number)
    VALUES (v_a, 'c4000000-0000-4000-8000-00000000000b', '900654321');
    RAISE EXCEPTION 'cross-account dian contact profile was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Bucket private + no client storage policies.
  IF NOT EXISTS (
    SELECT 1 FROM storage.buckets
    WHERE id = 'dian-documents' AND public = FALSE AND file_size_limit = 10485760
      AND allowed_mime_types @> ARRAY['application/xml', 'text/xml', 'application/pdf']::text[]
  ) THEN
    RAISE EXCEPTION 'dian-documents bucket is missing or not private';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND (coalesce(qual, '') ILIKE '%dian-documents%'
        OR coalesce(with_check, '') ILIKE '%dian-documents%')
      AND roles && ARRAY['public', 'anon', 'authenticated']::name[]
  ) THEN
    RAISE EXCEPTION 'dian-documents bucket has a client storage policy';
  END IF;

  -- Invitation target for the redeem_invitation data-guard test below.
  INSERT INTO account_invitations (
    account_id, token_hash, role, created_by_user_id, expires_at
  ) VALUES (
    v_b, 'dian-ci-invite-token-hash', 'agent',
    'b4000000-0000-4000-8000-000000000002', now() + interval '1 day'
  );
END;
$$;

SET LOCAL ROLE service_role;

DO $$
DECLARE
  v_a UUID := current_setting('ci.dian_account_a')::uuid;
  v_b UUID := current_setting('ci.dian_account_b')::uuid;
  v_id UUID;
  v_status TEXT;
  v_attempts INTEGER;
  v_locked_by TEXT;
  v_lease TIMESTAMPTZ;
  v_count INTEGER;
  v_ok BOOLEAN;
  v_error TEXT;
  v_result_status TEXT;
  v_before BIGINT;
  v_after BIGINT;
BEGIN
  -- Outbox queue fixtures.
  INSERT INTO dian_outbox (
    id, account_id, job_type, status, attempts, max_attempts,
    next_attempt_at, locked_at, locked_by, lease_until, created_at
  ) VALUES
    (
      'd4100000-0000-4000-8000-000000000001', v_a, 'refresh_status', 'pending',
      0, 5, now() - interval '3 minutes', NULL, NULL, NULL, now() - interval '3 minutes'
    ),
    (
      'd4100000-0000-4000-8000-000000000002', v_a, 'refresh_status', 'pending',
      0, 5, now() - interval '2 minutes', NULL, NULL, NULL, now() - interval '2 minutes'
    ),
    (
      'd4100000-0000-4000-8000-000000000003', v_a, 'refresh_status', 'pending',
      0, 5, now() + interval '1 hour', NULL, NULL, NULL, now()
    ),
    (
      'd4100000-0000-4000-8000-000000000004', v_a, 'refresh_status', 'processing',
      1, 5, now(), now() - interval '10 minutes', 'dead-worker', now() - interval '1 minute',
      now() - interval '4 minutes'
    ),
    (
      'd4100000-0000-4000-8000-000000000005', v_a, 'refresh_status', 'processing',
      5, 5, now(), now() - interval '10 minutes', 'dead-worker-5', now() - interval '1 minute',
      now() - interval '5 minutes'
    ),
    (
      'd4100000-0000-4000-8000-000000000006', v_a, 'refresh_status', 'processing',
      1, 5, now(), now() - interval '10 minutes', 'alive-worker', now() + interval '5 minutes',
      now() - interval '6 minutes'
    );

  -- worker-1 claims the oldest due pending job.
  SELECT id, status, attempts, locked_by, lease_until
    INTO v_id, v_status, v_attempts, v_locked_by, v_lease
  FROM public.dian_claim_outbox_job('worker-1', 120)
  LIMIT 1;
  IF v_id <> 'd4100000-0000-4000-8000-000000000001'
     OR v_status <> 'processing'
     OR v_attempts <> 1
     OR v_locked_by <> 'worker-1'
     OR v_lease <= now() THEN
    RAISE EXCEPTION 'first dian outbox claim wrong: id=% status=% attempts=% locked_by=% lease=%',
      v_id, v_status, v_attempts, v_locked_by, v_lease;
  END IF;

  -- worker-2 must get a different job.
  SELECT id, attempts, locked_by
    INTO v_id, v_attempts, v_locked_by
  FROM public.dian_claim_outbox_job('worker-2', 120)
  LIMIT 1;
  IF v_id <> 'd4100000-0000-4000-8000-000000000002'
     OR v_attempts <> 1
     OR v_locked_by <> 'worker-2' THEN
    RAISE EXCEPTION 'second dian outbox claim wrong: id=% attempts=% locked_by=%',
      v_id, v_attempts, v_locked_by;
  END IF;

  -- worker-3 reclaims an expired lease with attempts < max_attempts.
  SELECT id, status, attempts, locked_by
    INTO v_id, v_status, v_attempts, v_locked_by
  FROM public.dian_claim_outbox_job('worker-3', 120)
  LIMIT 1;
  IF v_id <> 'd4100000-0000-4000-8000-000000000004'
     OR v_status <> 'processing'
     OR v_attempts <> 2
     OR v_locked_by <> 'worker-3' THEN
    RAISE EXCEPTION 'dian expired lease reclaim wrong: id=% status=% attempts=% locked_by=%',
      v_id, v_status, v_attempts, v_locked_by;
  END IF;

  -- Future next_attempt_at, active lease and attempts >= max are not claimed.
  SELECT count(*) INTO v_count FROM public.dian_claim_outbox_job('worker-4', 120);
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'dian claim took % non-eligible job(s)', v_count;
  END IF;
  IF (SELECT status FROM dian_outbox WHERE id = 'd4100000-0000-4000-8000-000000000003') <> 'pending' THEN
    RAISE EXCEPTION 'future dian outbox job was claimed';
  END IF;
  IF (SELECT locked_by FROM dian_outbox WHERE id = 'd4100000-0000-4000-8000-000000000006') <> 'alive-worker' THEN
    RAISE EXCEPTION 'active dian outbox lease was stolen';
  END IF;
  IF (SELECT status FROM dian_outbox WHERE id = 'd4100000-0000-4000-8000-000000000005') <> 'processing' THEN
    RAISE EXCEPTION 'attempts>=max expired lease should stay processing until reap';
  END IF;

  -- Reap marks only expired attempts >= max as failed lease_expired.
  SELECT public.dian_reap_expired_outbox(5) INTO v_count;
  IF v_count < 1 THEN
    RAISE EXCEPTION 'dian reap_expired_outbox did not mark any job';
  END IF;
  IF (SELECT status FROM dian_outbox WHERE id = 'd4100000-0000-4000-8000-000000000005') <> 'failed'
     OR (SELECT last_error_code FROM dian_outbox WHERE id = 'd4100000-0000-4000-8000-000000000005') <> 'lease_expired' THEN
    RAISE EXCEPTION 'expired max-attempts dian outbox job was not reaped';
  END IF;
  IF (SELECT status FROM dian_outbox WHERE id = 'd4100000-0000-4000-8000-000000000004') <> 'processing' THEN
    RAISE EXCEPTION 'reap touched a reclaimed dian outbox job';
  END IF;

  -- Atomic confirm: draft → queued + single issue outbox job; replay is idempotent.
  SELECT ok, error_code, status
    INTO v_ok, v_error, v_result_status
  FROM public.dian_confirm_invoice(
    v_a, 'a4200000-0000-4000-8000-00000000000a',
    'a4000000-0000-4000-8000-000000000001', 'confirm-ci-1', 'issue_invoice'
  );
  IF v_ok IS NOT TRUE OR v_error IS NOT NULL OR v_result_status <> 'queued' THEN
    RAISE EXCEPTION 'dian_confirm_invoice first call failed: ok=% err=% status=%',
      v_ok, v_error, v_result_status;
  END IF;
  IF (SELECT status FROM dian_invoices WHERE id = 'a4200000-0000-4000-8000-00000000000a') <> 'queued'
     OR (SELECT confirmed_at IS NULL FROM dian_invoices WHERE id = 'a4200000-0000-4000-8000-00000000000a') THEN
    RAISE EXCEPTION 'dian_confirm_invoice did not update the invoice';
  END IF;
  SELECT count(*) INTO v_count FROM dian_outbox
  WHERE account_id = v_a
    AND invoice_id = 'a4200000-0000-4000-8000-00000000000a'
    AND job_type = 'issue_invoice'
    AND dedupe_key = 'issue:a4200000-0000-4000-8000-00000000000a';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'dian_confirm_invoice created % issue jobs (expected 1)', v_count;
  END IF;

  SELECT ok, error_code, status
    INTO v_ok, v_error, v_result_status
  FROM public.dian_confirm_invoice(
    v_a, 'a4200000-0000-4000-8000-00000000000a',
    'a4000000-0000-4000-8000-000000000001', 'confirm-ci-1', 'issue_invoice'
  );
  IF v_ok IS NOT TRUE OR v_result_status <> 'queued' THEN
    RAISE EXCEPTION 'dian_confirm_invoice replay failed: ok=% status=%', v_ok, v_result_status;
  END IF;
  SELECT count(*) INTO v_count FROM dian_outbox
  WHERE account_id = v_a
    AND invoice_id = 'a4200000-0000-4000-8000-00000000000a';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'dian_confirm_invoice replay duplicated outbox jobs (%)', v_count;
  END IF;

  SELECT ok, error_code, status
    INTO v_ok, v_error, v_result_status
  FROM public.dian_confirm_invoice(
    v_a, 'a4200000-0000-4000-8000-00000000000a',
    'a4000000-0000-4000-8000-000000000001', 'confirm-ci-1', 'issue_credit_note'
  );
  IF v_ok IS NOT FALSE OR v_error <> 'invalid_job_type' THEN
    RAISE EXCEPTION 'dian_confirm_invoice accepted a mismatched job type: ok=% err=%', v_ok, v_error;
  END IF;

  UPDATE dian_invoices SET status = 'cancelled', cancelled_at = now()
  WHERE id = 'b4200000-0000-4000-8000-00000000000b';
  SELECT ok, error_code, status
    INTO v_ok, v_error, v_result_status
  FROM public.dian_confirm_invoice(
    v_b, 'b4200000-0000-4000-8000-00000000000b',
    'b4000000-0000-4000-8000-000000000002', 'confirm-ci-b', 'issue_invoice'
  );
  IF v_ok IS NOT FALSE OR v_error <> 'invalid_status' THEN
    RAISE EXCEPTION 'dian_confirm_invoice accepted a cancelled invoice: ok=% err=%', v_ok, v_error;
  END IF;

  -- Metering: accepted invoice increments usage once; NC and repeated updates do not.
  INSERT INTO dian_invoices (
    id, account_id, status, cufe, idempotency_key,
    subtotal_cents, iva_cents, tax_total_cents, total_cents
  ) VALUES
    (
      'a4300000-0000-4000-8000-000000000001', v_a, 'submitted', repeat('c', 96),
      'dian-ci-meter-1', 10000, 1900, 1900, 11900
    ),
    (
      'a4300000-0000-4000-8000-000000000002', v_a, 'submitted', repeat('d', 96),
      'dian-ci-meter-2', 10000, 1900, 1900, 11900
    ),
    (
      'a4300000-0000-4000-8000-000000000003', v_a, 'submitted', repeat('e', 96),
      'dian-ci-meter-nc', 10000, 1900, 1900, 11900
    );
  UPDATE dian_invoices
  SET document_type = 'credit_note',
      referred_invoice_id = 'a4300000-0000-4000-8000-000000000001',
      referred_cufe = repeat('c', 96),
      credit_note_reason = 'Nota crédito de prueba'
  WHERE id = 'a4300000-0000-4000-8000-000000000003';

  SELECT coalesce(sum(used), 0) INTO v_before
  FROM usage_counters
  WHERE account_id = v_a AND metric = 'invoices_dian';

  UPDATE dian_invoices
  SET status = 'accepted', accepted_at = now()
  WHERE id = 'a4300000-0000-4000-8000-000000000001';
  SELECT coalesce(sum(used), 0) INTO v_after
  FROM usage_counters
  WHERE account_id = v_a AND metric = 'invoices_dian';
  IF v_after <> v_before + 1 THEN
    RAISE EXCEPTION 'accepted invoice did not meter invoices_dian once (before=% after=%)', v_before, v_after;
  END IF;

  UPDATE dian_invoices
  SET status = 'accepted', updated_at = now()
  WHERE id = 'a4300000-0000-4000-8000-000000000001';
  SELECT coalesce(sum(used), 0) INTO v_after
  FROM usage_counters
  WHERE account_id = v_a AND metric = 'invoices_dian';
  IF v_after <> v_before + 1 THEN
    RAISE EXCEPTION 'repeated accepted update double-metered (before=% after=%)', v_before, v_after;
  END IF;

  UPDATE dian_invoices
  SET status = 'accepted', accepted_at = now()
  WHERE id = 'a4300000-0000-4000-8000-000000000003';
  SELECT coalesce(sum(used), 0) INTO v_after
  FROM usage_counters
  WHERE account_id = v_a AND metric = 'invoices_dian';
  IF v_after <> v_before + 1 THEN
    RAISE EXCEPTION 'credit note acceptance metered invoices_dian (before=% after=%)', v_before, v_after;
  END IF;

  UPDATE dian_invoices
  SET status = 'accepted', accepted_at = now()
  WHERE id = 'a4300000-0000-4000-8000-000000000002';
  SELECT coalesce(sum(used), 0) INTO v_after
  FROM usage_counters
  WHERE account_id = v_a AND metric = 'invoices_dian';
  IF v_after <> v_before + 2 THEN
    RAISE EXCEPTION 'second accepted invoice did not meter once (before=% after=%)', v_before, v_after;
  END IF;

  RAISE NOTICE 'dian queue/confirm/metering functional checks passed';
END;
$$;

-- ============================================================
-- 3. redeem_invitation data-guard rejects account with dian rows
-- ============================================================
RESET ROLE;
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"c4000000-0000-4000-8000-000000000003","role":"authenticated"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
BEGIN
  BEGIN
    PERFORM public.redeem_invitation('dian-ci-invite-token-hash');
    RAISE EXCEPTION 'account with dian rows redeemed an invitation';
  EXCEPTION
    WHEN unique_violation THEN
      IF SQLERRM NOT ILIKE '%already contains data%' THEN
        RAISE EXCEPTION 'redeem_invitation failed for unexpected reason: %', SQLERRM;
      END IF;
  END;
  RAISE NOTICE 'dian redeem_invitation guard passed';
END;
$$;

ROLLBACK;
