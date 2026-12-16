-- Functional SQL checks for the parser core (101).
-- Run with psql against a freshly migrated local/CI DB:
--   docker exec -i "$db" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < supabase/ci/parser-checks.sql
-- Everything runs in one transaction and rolls back.

BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a3000000-0000-4000-8000-000000000001', 'parser-a@ci.test'),
  ('b3000000-0000-4000-8000-000000000002', 'parser-b@ci.test'),
  ('c3000000-0000-4000-8000-000000000003', 'parser-c@ci.test');

DO $$
DECLARE
  v_a UUID;
  v_b UUID;
  v_c UUID;
BEGIN
  SELECT account_id INTO v_a FROM profiles WHERE user_id = 'a3000000-0000-4000-8000-000000000001';
  SELECT account_id INTO v_b FROM profiles WHERE user_id = 'b3000000-0000-4000-8000-000000000002';
  SELECT account_id INTO v_c FROM profiles WHERE user_id = 'c3000000-0000-4000-8000-000000000003';
  IF v_a IS NULL OR v_b IS NULL OR v_c IS NULL THEN
    RAISE EXCEPTION 'signup trigger did not create parser test accounts';
  END IF;
  PERFORM set_config('ci.parser_account_a', v_a::text, true);
  PERFORM set_config('ci.parser_account_b', v_b::text, true);
  PERFORM set_config('ci.parser_account_c', v_c::text, true);

  INSERT INTO parser_documents (
    id, account_id, source_channel, input_kind, doc_type, status,
    storage_path, cufe, next_attempt_at
  ) VALUES
    (
      'a3100000-0000-4000-8000-00000000000a', v_a, 'web_upload', 'xml',
      'invoice', 'parsed', 'account-' || v_a::text || '/documents/a.xml',
      repeat('a', 64), now() - interval '1 hour'
    ),
    (
      'a3100000-0000-4000-8000-00000000000b', v_a, 'web_upload', 'pdf',
      'invoice', 'needs_review', 'account-' || v_a::text || '/documents/b.pdf',
      NULL, now() - interval '1 hour'
    ),
    (
      'b3100000-0000-4000-8000-00000000000a', v_b, 'web_upload', 'xml',
      'invoice', 'parsed', 'account-' || v_b::text || '/documents/b.xml',
      repeat('a', 64), now() - interval '1 hour'
    ),
    (
      'c3100000-0000-4000-8000-00000000000a', v_c, 'web_upload', 'xml',
      'invoice', 'parsed', 'account-' || v_c::text || '/documents/c.xml',
      NULL, now() - interval '1 hour'
    );

  INSERT INTO parser_document_lines (
    account_id, document_id, line_number, description, line_total
  ) VALUES
    (
      v_a, 'a3100000-0000-4000-8000-00000000000a', 1,
      'Linea A', 100.00
    ),
    (
      v_b, 'b3100000-0000-4000-8000-00000000000a', 1,
      'Linea B', 200.00
    );

  INSERT INTO parser_exports (
    id, account_id, format, file_name, storage_path, size_bytes, row_count, document_count
  ) VALUES
    (
      'a3200000-0000-4000-8000-00000000000a', v_a, 'csv', 'a.csv',
      'account-' || v_a::text || '/exports/a.csv', 10, 1, 1
    ),
    (
      'b3200000-0000-4000-8000-00000000000a', v_b, 'csv', 'b.csv',
      'account-' || v_b::text || '/exports/b.csv', 10, 1, 1
    );
END;
$$;

-- ============================================================
-- 1. RLS: authenticated sees only its account and cannot write
-- ============================================================
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"a3000000-0000-4000-8000-000000000001","role":"authenticated"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_count INTEGER;
  v_a UUID := current_setting('ci.parser_account_a')::uuid;
BEGIN
  SELECT count(*) INTO v_count FROM parser_documents;
  IF v_count <> 2 THEN
    RAISE EXCEPTION 'account A saw % parser_documents (expected 2)', v_count;
  END IF;
  IF EXISTS (SELECT 1 FROM parser_documents WHERE id = 'b3100000-0000-4000-8000-00000000000a') THEN
    RAISE EXCEPTION 'account A saw account B parser_document';
  END IF;

  SELECT count(*) INTO v_count FROM parser_document_lines;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account A saw % parser_document_lines (expected 1)', v_count;
  END IF;
  IF EXISTS (SELECT 1 FROM parser_document_lines WHERE account_id <> v_a) THEN
    RAISE EXCEPTION 'account A saw another account parser_document_line';
  END IF;

  SELECT count(*) INTO v_count FROM parser_exports;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account A saw % parser_exports (expected 1)', v_count;
  END IF;
  IF EXISTS (SELECT 1 FROM parser_exports WHERE id = 'b3200000-0000-4000-8000-00000000000a') THEN
    RAISE EXCEPTION 'account A saw account B parser_export';
  END IF;

  BEGIN
    INSERT INTO parser_documents (
      account_id, source_channel, input_kind, storage_path
    ) VALUES (v_a, 'web_upload', 'xml', 'account-' || v_a::text || '/documents/x.xml');
    RAISE EXCEPTION 'authenticated inserted a parser_document directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE parser_documents SET status = 'failed'
    WHERE id = 'a3100000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'authenticated updated a parser_document directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM parser_documents WHERE id = 'a3100000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'authenticated deleted a parser_document directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO parser_document_lines (account_id, document_id, line_number)
    VALUES (v_a, 'a3100000-0000-4000-8000-00000000000a', 2);
    RAISE EXCEPTION 'authenticated inserted a parser_document_line directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE parser_document_lines SET description = 'hacked'
    WHERE document_id = 'a3100000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'authenticated updated a parser_document_line directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM parser_document_lines
    WHERE document_id = 'a3100000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'authenticated deleted a parser_document_line directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO parser_exports (
      account_id, format, file_name, storage_path
    ) VALUES (v_a, 'csv', 'x.csv', 'account-' || v_a::text || '/exports/x.csv');
    RAISE EXCEPTION 'authenticated inserted a parser_export directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE parser_exports SET file_name = 'hacked.csv'
    WHERE id = 'a3200000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'authenticated updated a parser_export directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM parser_exports WHERE id = 'a3200000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'authenticated deleted a parser_export directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM public.parser_claim_document('auth-worker', 180);
    RAISE EXCEPTION 'authenticated executed parser_claim_document';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM public.parser_reap_expired_leases(3);
    RAISE EXCEPTION 'authenticated executed parser_reap_expired_leases';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

SELECT set_config(
  'request.jwt.claims',
  '{"sub":"b3000000-0000-4000-8000-000000000002","role":"authenticated"}',
  true
);

DO $$
DECLARE
  v_count INTEGER;
BEGIN
  SELECT count(*) INTO v_count FROM parser_documents;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account B saw % parser_documents (expected 1)', v_count;
  END IF;
  IF EXISTS (SELECT 1 FROM parser_documents WHERE id = 'a3100000-0000-4000-8000-00000000000a') THEN
    RAISE EXCEPTION 'account B saw account A parser_document';
  END IF;
  SELECT count(*) INTO v_count FROM parser_document_lines;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account B saw % parser_document_lines (expected 1)', v_count;
  END IF;
  SELECT count(*) INTO v_count FROM parser_exports;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account B saw % parser_exports (expected 1)', v_count;
  END IF;

  BEGIN
    UPDATE parser_documents SET status = 'failed'
    WHERE id = 'b3100000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'account B updated a parser document directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

-- Anon has no privileges at all on parser tables.
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SET LOCAL ROLE anon;

DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM parser_documents LIMIT 1;
    RAISE EXCEPTION 'anon read parser_documents';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM parser_document_lines LIMIT 1;
    RAISE EXCEPTION 'anon read parser_document_lines';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM parser_exports LIMIT 1;
    RAISE EXCEPTION 'anon read parser_exports';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

-- ============================================================
-- 2. Service-role constraints, triggers, bucket and queue RPCs
-- ============================================================
RESET ROLE;
SELECT set_config('request.jwt.claims', '', true);

DO $$
DECLARE
  v_a UUID := current_setting('ci.parser_account_a')::uuid;
  v_b UUID := current_setting('ci.parser_account_b')::uuid;
BEGIN
  -- same cufe within the same account is unique.
  BEGIN
    INSERT INTO parser_documents (
      account_id, source_channel, input_kind, storage_path, cufe
    ) VALUES (
      v_a, 'web_upload', 'xml',
      'account-' || v_a::text || '/documents/dup.xml', repeat('a', 64)
    );
    RAISE EXCEPTION 'duplicate cufe in the same account was inserted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- same cufe in another account is allowed (B already has it).
  IF NOT EXISTS (
    SELECT 1 FROM parser_documents
    WHERE account_id = v_b AND cufe = repeat('a', 64)
  ) THEN
    RAISE EXCEPTION 'same cufe in another account should be allowed';
  END IF;

  -- cross-account line trigger rejects both directions.
  BEGIN
    INSERT INTO parser_document_lines (
      account_id, document_id, line_number, description
    ) VALUES (
      v_a, 'b3100000-0000-4000-8000-00000000000a', 2, 'cross'
    );
    RAISE EXCEPTION 'cross-account parser line was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO parser_document_lines (
      account_id, document_id, line_number, description
    ) VALUES (
      v_b, 'a3100000-0000-4000-8000-00000000000a', 2, 'cross'
    );
    RAISE EXCEPTION 'cross-account parser line (B->A) was inserted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- bucket exists private and has no client storage policies.
  IF NOT EXISTS (
    SELECT 1 FROM storage.buckets
    WHERE id = 'parser-documents' AND public = FALSE AND file_size_limit = 20971520
  ) THEN
    RAISE EXCEPTION 'parser-documents bucket is missing or not private';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND (coalesce(qual, '') ILIKE '%parser-documents%'
        OR coalesce(with_check, '') ILIKE '%parser-documents%')
      AND roles && ARRAY['public', 'anon', 'authenticated']::name[]
  ) THEN
    RAISE EXCEPTION 'parser-documents bucket has a client storage policy';
  END IF;

  -- queue fixtures.
  INSERT INTO parser_documents (
    id, account_id, source_channel, input_kind, status, storage_path,
    next_attempt_at, created_at
  ) VALUES
    (
      'd3100000-0000-4000-8000-000000000001', v_a, 'web_upload', 'xml',
      'queued', 'account-' || v_a::text || '/documents/q1.xml',
      now() - interval '3 minutes', now() - interval '3 minutes'
    ),
    (
      'd3100000-0000-4000-8000-000000000002', v_a, 'web_upload', 'xml',
      'queued', 'account-' || v_a::text || '/documents/q2.xml',
      now() - interval '2 minutes', now() - interval '2 minutes'
    ),
    (
      'd3100000-0000-4000-8000-000000000003', v_a, 'web_upload', 'xml',
      'queued', 'account-' || v_a::text || '/documents/q3.xml',
      now() + interval '1 hour', now()
    ),
    (
      'd3100000-0000-4000-8000-000000000004', v_a, 'web_upload', 'xml',
      'processing', 'account-' || v_a::text || '/documents/q4.xml',
      now(), now() - interval '4 minutes'
    ),
    (
      'd3100000-0000-4000-8000-000000000005', v_a, 'web_upload', 'xml',
      'processing', 'account-' || v_a::text || '/documents/q5.xml',
      now(), now() - interval '5 minutes'
    ),
    (
      'd3100000-0000-4000-8000-000000000006', v_a, 'web_upload', 'xml',
      'processing', 'account-' || v_a::text || '/documents/q6.xml',
      now(), now() - interval '6 minutes'
    );

  UPDATE parser_documents
  SET attempts = 1, locked_at = now() - interval '10 minutes',
      locked_by = 'dead-worker', lease_until = now() - interval '1 minute'
  WHERE id = 'd3100000-0000-4000-8000-000000000004';

  UPDATE parser_documents
  SET attempts = 3, locked_at = now() - interval '10 minutes',
      locked_by = 'dead-worker-3', lease_until = now() - interval '1 minute'
  WHERE id = 'd3100000-0000-4000-8000-000000000005';

  UPDATE parser_documents
  SET attempts = 1, locked_at = now() - interval '10 minutes',
      locked_by = 'alive-worker', lease_until = now() + interval '5 minutes'
  WHERE id = 'd3100000-0000-4000-8000-000000000006';

  -- redeem_invitation data-guard: account C has a parser document.
  INSERT INTO account_invitations (
    account_id, token_hash, role, created_by_user_id, expires_at
  ) VALUES (
    v_b,
    'parser-ci-invite-token-hash',
    'agent',
    'b3000000-0000-4000-8000-000000000002',
    now() + interval '1 day'
  );
END;
$$;

SET LOCAL ROLE service_role;

DO $$
DECLARE
  v_id UUID;
  v_status TEXT;
  v_attempts INTEGER;
  v_locked_by TEXT;
  v_lease TIMESTAMPTZ;
  v_count INTEGER;
BEGIN
  -- worker-1 claims the oldest due queued doc (q1).
  SELECT id, status, attempts, locked_by, lease_until
    INTO v_id, v_status, v_attempts, v_locked_by, v_lease
  FROM public.parser_claim_document('worker-1', 180)
  LIMIT 1;
  IF v_id <> 'd3100000-0000-4000-8000-000000000001'
     OR v_status <> 'processing'
     OR v_attempts <> 1
     OR v_locked_by <> 'worker-1'
     OR v_lease <= now() THEN
    RAISE EXCEPTION 'first claim wrong: id=% status=% attempts=% locked_by=% lease=%',
      v_id, v_status, v_attempts, v_locked_by, v_lease;
  END IF;

  -- worker-2 must not get the same document (next due q2).
  SELECT id, attempts, locked_by
    INTO v_id, v_attempts, v_locked_by
  FROM public.parser_claim_document('worker-2', 180)
  LIMIT 1;
  IF v_id <> 'd3100000-0000-4000-8000-000000000002'
     OR v_id = 'd3100000-0000-4000-8000-000000000001'
     OR v_attempts <> 1
     OR v_locked_by <> 'worker-2' THEN
    RAISE EXCEPTION 'second claim wrong: id=% attempts=% locked_by=%', v_id, v_attempts, v_locked_by;
  END IF;

  -- worker-3 reclaims expired lease with attempts < 3 (q4 -> attempts=2).
  SELECT id, status, attempts, locked_by
    INTO v_id, v_status, v_attempts, v_locked_by
  FROM public.parser_claim_document('worker-3', 180)
  LIMIT 1;
  IF v_id <> 'd3100000-0000-4000-8000-000000000004'
     OR v_status <> 'processing'
     OR v_attempts <> 2
     OR v_locked_by <> 'worker-3' THEN
    RAISE EXCEPTION 'expired lease reclaim wrong: id=% status=% attempts=% locked_by=%',
      v_id, v_status, v_attempts, v_locked_by;
  END IF;

  -- future next_attempt_at, active lease and attempts>=3 are not claimed.
  SELECT count(*) INTO v_count FROM public.parser_claim_document('worker-4', 180);
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'claim took % non-eligible document(s)', v_count;
  END IF;

  IF (SELECT status FROM parser_documents WHERE id = 'd3100000-0000-4000-8000-000000000003') <> 'queued' THEN
    RAISE EXCEPTION 'future next_attempt_at document was claimed';
  END IF;
  IF (SELECT locked_by FROM parser_documents WHERE id = 'd3100000-0000-4000-8000-000000000006') <> 'alive-worker' THEN
    RAISE EXCEPTION 'active lease document was stolen';
  END IF;
  IF (SELECT status FROM parser_documents WHERE id = 'd3100000-0000-4000-8000-000000000005') <> 'processing' THEN
    RAISE EXCEPTION 'attempts>=3 expired lease should stay processing until reap';
  END IF;

  -- reap marks only expired attempts>=max as failed lease_expired.
  SELECT public.parser_reap_expired_leases(3) INTO v_count;
  IF v_count < 1 THEN
    RAISE EXCEPTION 'reap_expired_leases did not mark any document';
  END IF;
  IF (SELECT status FROM parser_documents WHERE id = 'd3100000-0000-4000-8000-000000000005') <> 'failed'
     OR (SELECT error_code FROM parser_documents WHERE id = 'd3100000-0000-4000-8000-000000000005') <> 'lease_expired' THEN
    RAISE EXCEPTION 'attempts>=3 expired lease was not reaped as failed lease_expired';
  END IF;
  IF (SELECT status FROM parser_documents WHERE id = 'd3100000-0000-4000-8000-000000000004') <> 'processing' THEN
    RAISE EXCEPTION 'reap touched a non-expired/reclaimed lease';
  END IF;

  RAISE NOTICE 'parser queue functional checks passed';
END;
$$;

-- ============================================================
-- 3. redeem_invitation data-guard rejects account with parser rows
-- ============================================================
RESET ROLE;
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"c3000000-0000-4000-8000-000000000003","role":"authenticated"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
BEGIN
  BEGIN
    PERFORM public.redeem_invitation('parser-ci-invite-token-hash');
    RAISE EXCEPTION 'account with parser_documents redeemed an invitation';
  EXCEPTION
    WHEN unique_violation THEN
      IF SQLERRM NOT ILIKE '%already contains data%' THEN
        RAISE EXCEPTION 'redeem_invitation failed for unexpected reason: %', SQLERRM;
      END IF;
  END;
  RAISE NOTICE 'parser redeem_invitation guard passed';
END;
$$;

ROLLBACK;
