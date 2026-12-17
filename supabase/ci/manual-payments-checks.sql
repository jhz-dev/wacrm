-- Functional SQL checks for migration 113 (manual bank transfers).
-- Runs inside a transaction and rolls back: no fixture persists.
-- Invoke with psql, for example:
--   docker exec -i "$(docker ps --filter name=supabase_db_ --format '{{.Names}}' | head -n1)" \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/ci/manual-payments-checks.sql
BEGIN;

INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
  ('a5000000-0000-4000-8000-000000000001', 'manual-a@ci.test', '{"plan":"starter"}'::jsonb),
  ('b5000000-0000-4000-8000-000000000002', 'manual-b@ci.test', '{"plan":"pro"}'::jsonb),
  ('d5000000-0000-4000-8000-000000000004', 'manual-owner@ci.test', '{"plan":"business"}'::jsonb),
  ('e5000000-0000-4000-8000-000000000005', 'manual-joiner@ci.test', NULL);

DO $$
DECLARE
  v_a UUID;
  v_b UUID;
  v_owner UUID;
  v_joiner UUID;
BEGIN
  SELECT account_id INTO v_a FROM profiles WHERE user_id = 'a5000000-0000-4000-8000-000000000001';
  SELECT account_id INTO v_b FROM profiles WHERE user_id = 'b5000000-0000-4000-8000-000000000002';
  SELECT account_id INTO v_owner FROM profiles WHERE user_id = 'd5000000-0000-4000-8000-000000000004';
  SELECT account_id INTO v_joiner FROM profiles WHERE user_id = 'e5000000-0000-4000-8000-000000000005';
  IF v_a IS NULL OR v_b IS NULL OR v_owner IS NULL OR v_joiner IS NULL THEN
    RAISE EXCEPTION 'manual-payments signup fixtures did not create accounts';
  END IF;
  PERFORM set_config('ci.mp_a', v_a::text, true);
  PERFORM set_config('ci.mp_b', v_b::text, true);
  PERFORM set_config('ci.mp_owner', v_owner::text, true);
  PERFORM set_config('ci.mp_joiner', v_joiner::text, true);

  INSERT INTO contacts (id, user_id, account_id, phone) VALUES
    ('c5000000-0000-4000-8000-00000000000a', 'a5000000-0000-4000-8000-000000000001', v_a, '15550000011'),
    ('c5000000-0000-4000-8000-00000000000b', 'b5000000-0000-4000-8000-000000000002', v_b, '15550000012');
  INSERT INTO conversations (id, user_id, account_id, contact_id) VALUES
    ('d5100000-0000-4000-8000-00000000000a', 'a5000000-0000-4000-8000-000000000001', v_a, 'c5000000-0000-4000-8000-00000000000a'),
    ('d5100000-0000-4000-8000-00000000000b', 'b5000000-0000-4000-8000-000000000002', v_b, 'c5000000-0000-4000-8000-00000000000b');
  INSERT INTO messages (id, conversation_id, sender_type, content_text) VALUES
    ('e5100000-0000-4000-8000-00000000000a', 'd5100000-0000-4000-8000-00000000000a', 'customer', 'hola'),
    ('e5100000-0000-4000-8000-00000000000b', 'd5100000-0000-4000-8000-00000000000b', 'customer', 'hola');
END;
$$;

-- ============================================================
-- 1. Schema / grants / constraints / seed checks (as service_role)
-- ============================================================
SET LOCAL ROLE service_role;

DO $$
DECLARE
  v_a UUID := current_setting('ci.mp_a')::uuid;
  v_b UUID := current_setting('ci.mp_b')::uuid;
  v_count INTEGER;
  v_expires TIMESTAMPTZ;
  v_purpose TEXT;
BEGIN
  -- Feature flags seeded OFF.
  IF EXISTS (
    SELECT 1
    FROM (VALUES
      ('payments_bank_transfer_enabled'),
      ('payments_receipt_review_enabled')
    ) AS expected(key)
    LEFT JOIN public.feature_flags f ON f.key = expected.key
    WHERE f.key IS NULL OR f.default_enabled IS NOT FALSE OR f.status <> 'active'
  ) THEN
    RAISE EXCEPTION 'manual-payments feature flags are missing or not default-off';
  END IF;

  -- RLS enabled on all three tables.
  IF EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname IN (
        'account_bank_accounts', 'manual_payment_requests', 'manual_payment_receipts'
      )
      AND NOT c.relrowsecurity
  ) THEN
    RAISE EXCEPTION 'a manual-payments table has RLS disabled';
  END IF;

  -- parser_documents.purpose default is 'parser' and constrained.
  INSERT INTO public.parser_documents (
    id, account_id, source_channel, input_kind, status, storage_path
  ) VALUES (
    'f5100000-0000-4000-8000-00000000000a', v_a, 'web_upload', 'xml',
    'parsed', 'account-' || v_a::text || '/documents/default-purpose.xml'
  );
  SELECT purpose INTO v_purpose FROM public.parser_documents
  WHERE id = 'f5100000-0000-4000-8000-00000000000a';
  IF v_purpose <> 'parser' THEN
    RAISE EXCEPTION 'parser_documents.purpose default is not parser (%)', v_purpose;
  END IF;

  BEGIN
    UPDATE public.parser_documents SET purpose = 'other'
    WHERE id = 'f5100000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'invalid parser_documents.purpose was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Bank account validation checks.
  BEGIN
    INSERT INTO public.account_bank_accounts (
      account_id, label, bank_name, account_type, account_number,
      id_type, id_number, holder_name
    ) VALUES (v_a, 'Bad type', 'Banco', 'crypto', '123456', 'cc', '12345678', 'Titular');
    RAISE EXCEPTION 'invalid account_type was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.account_bank_accounts (
      account_id, label, bank_name, account_type, account_number,
      id_type, id_number, holder_name
    ) VALUES (v_a, 'Bad number', 'Banco', 'savings', '12ab56', 'cc', '12345678', 'Titular');
    RAISE EXCEPTION 'non-digit account_number was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.account_bank_accounts (
      account_id, label, bank_name, account_type, account_number,
      id_type, id_number, holder_name
    ) VALUES (v_a, 'Short number', 'Banco', 'savings', '123', 'cc', '12345678', 'Titular');
    RAISE EXCEPTION 'short account_number was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.account_bank_accounts (
      account_id, label, bank_name, account_type, account_number,
      id_type, id_number, holder_name
    ) VALUES (v_a, 'Bad id type', 'Banco', 'savings', '12345678', 'passport', '12345678', 'Titular');
    RAISE EXCEPTION 'invalid id_type was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.account_bank_accounts (
      account_id, label, bank_name, account_type, account_number,
      id_type, id_number, holder_name
    ) VALUES (v_a, 'Short id', 'Banco', 'savings', '12345678', 'cc', '1234', 'Titular');
    RAISE EXCEPTION 'short id_number was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.account_bank_accounts (
      account_id, label, bank_name, account_type, account_number,
      id_type, id_number, holder_name
    ) VALUES (v_a, 'Bad holder', 'Banco', 'savings', '12345678', 'cc', '12345678', 'X');
    RAISE EXCEPTION 'one-character holder_name was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.account_bank_accounts (
      account_id, label, bank_name, account_type, account_number,
      id_type, id_number, holder_name, bre_b_key
    ) VALUES (v_a, 'Bad bre-b', 'Banco', 'savings', '12345678', 'cc', '12345678', 'Titular', 'ab');
    RAISE EXCEPTION 'too-short bre_b_key was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Valid bank accounts A and B.
  INSERT INTO public.account_bank_accounts (
    id, account_id, label, bank_name, account_type, account_number,
    id_type, id_number, holder_name, bre_b_key, is_default
  ) VALUES (
    '71000000-0000-4000-8000-00000000000a', v_a, 'Ahorros A', 'Bancolombia',
    'savings', '1234567890', 'cc', '1020304050', 'Comercio A', 'bre-b-a', true
  );
  INSERT INTO public.account_bank_accounts (
    id, account_id, label, bank_name, account_type, account_number,
    id_type, id_number, holder_name, bre_b_key, is_default
  ) VALUES (
    '71000000-0000-4000-8000-00000000000b', v_b, 'Corriente B', 'Davivienda',
    'checking', '9876543210', 'nit', '900123456', 'Comercio B', NULL, true
  );

  -- Only one default per account.
  BEGIN
    INSERT INTO public.account_bank_accounts (
      account_id, label, bank_name, account_type, account_number,
      id_type, id_number, holder_name, is_default
    ) VALUES (
      v_a, 'Second default', 'Banco', 'savings', '22223333',
      'cc', '12345678', 'Comercio A', true
    );
    RAISE EXCEPTION 'second default bank account was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- Manual request constraints + defaults.
  BEGIN
    INSERT INTO public.manual_payment_requests (
      account_id, bank_account_snapshot, amount_cents, concept
    ) VALUES (v_a, '{}'::jsonb, 0, 'Zero');
    RAISE EXCEPTION 'zero amount request was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.manual_payment_requests (
      account_id, bank_account_snapshot, amount_cents, concept
    ) VALUES (v_a, '[]'::jsonb, 100000, 'Array snapshot');
    RAISE EXCEPTION 'non-object snapshot was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.manual_payment_requests (
      account_id, bank_account_snapshot, amount_cents, concept, status
    ) VALUES (v_a, '{}'::jsonb, 100000, 'Bad status', 'paid');
    RAISE EXCEPTION 'invalid request status was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  INSERT INTO public.manual_payment_requests (
    id, account_id, contact_id, conversation_id, bank_account_id,
    bank_account_snapshot, amount_cents, concept, status, request_id
  ) VALUES (
    '72000000-0000-4000-8000-00000000000a', v_a,
    'c5000000-0000-4000-8000-00000000000a',
    'd5100000-0000-4000-8000-00000000000a',
    '71000000-0000-4000-8000-00000000000a',
    '{"label":"Ahorros A","accountNumber":"1234567890"}'::jsonb,
    5000000, 'Cobro A', 'pending',
    '73000000-0000-4000-8000-00000000000a'
  )
  RETURNING expires_at INTO v_expires;
  IF v_expires < now() + interval '29 days' OR v_expires > now() + interval '31 days' THEN
    RAISE EXCEPTION 'manual_payment_requests.expires_at default is not ~30 days';
  END IF;

  INSERT INTO public.manual_payment_requests (
    id, account_id, contact_id, conversation_id, bank_account_id,
    bank_account_snapshot, amount_cents, concept, status, request_id
  ) VALUES (
    '72000000-0000-4000-8000-00000000000b', v_b,
    'c5000000-0000-4000-8000-00000000000b',
    'd5100000-0000-4000-8000-00000000000b',
    '71000000-0000-4000-8000-00000000000b',
    '{"label":"Corriente B","accountNumber":"9876543210"}'::jsonb,
    3000000, 'Cobro B', 'pending',
    '73000000-0000-4000-8000-00000000000b'
  );

  -- Idempotency unique key is per (account_id, request_id).
  BEGIN
    INSERT INTO public.manual_payment_requests (
      account_id, bank_account_snapshot, amount_cents, concept, request_id
    ) VALUES (
      v_a, '{}'::jsonb, 100000, 'Duplicate key',
      '73000000-0000-4000-8000-00000000000a'
    );
    RAISE EXCEPTION 'duplicate (account_id, request_id) was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- Same request_id in another account is allowed.
  INSERT INTO public.manual_payment_requests (
    account_id, bank_account_snapshot, amount_cents, concept, request_id
  ) VALUES (
    v_b, '{}'::jsonb, 100000, 'Other account key',
    '73000000-0000-4000-8000-00000000000a'
  );

  -- Receipt / parser document linkage and unique parser_document_id.
  INSERT INTO public.parser_documents (
    id, account_id, source_channel, input_kind, status, purpose,
    payment_request_id, contact_id, conversation_id, message_id, storage_path
  ) VALUES (
    '74000000-0000-4000-8000-00000000000a', v_a, 'whatsapp_media', 'image',
    'needs_review', 'payment_receipt',
    '72000000-0000-4000-8000-00000000000a',
    'c5000000-0000-4000-8000-00000000000a',
    'd5100000-0000-4000-8000-00000000000a',
    'e5100000-0000-4000-8000-00000000000a',
    'chat-media/account-' || v_a::text || '/inbound/receipt-a.jpg'
  );
  INSERT INTO public.parser_documents (
    id, account_id, source_channel, input_kind, status, purpose,
    payment_request_id, contact_id, conversation_id, message_id, storage_path
  ) VALUES (
    '74000000-0000-4000-8000-00000000000b', v_b, 'whatsapp_media', 'image',
    'needs_review', 'payment_receipt',
    '72000000-0000-4000-8000-00000000000b',
    'c5000000-0000-4000-8000-00000000000b',
    'd5100000-0000-4000-8000-00000000000b',
    'e5100000-0000-4000-8000-00000000000b',
    'chat-media/account-' || v_b::text || '/inbound/receipt-b.jpg'
  );

  INSERT INTO public.manual_payment_receipts (
    id, account_id, payment_request_id, parser_document_id, contact_id,
    conversation_id, message_id, status, extracted, match
  ) VALUES (
    '75000000-0000-4000-8000-00000000000a', v_a,
    '72000000-0000-4000-8000-00000000000a',
    '74000000-0000-4000-8000-00000000000a',
    'c5000000-0000-4000-8000-00000000000a',
    'd5100000-0000-4000-8000-00000000000a',
    'e5100000-0000-4000-8000-00000000000a',
    'needs_review', '{"amount":"50000"}'::jsonb, '{"amount_matches":true}'::jsonb
  );
  INSERT INTO public.manual_payment_receipts (
    id, account_id, payment_request_id, parser_document_id, status
  ) VALUES (
    '75000000-0000-4000-8000-00000000000b', v_b,
    '72000000-0000-4000-8000-00000000000b',
    '74000000-0000-4000-8000-00000000000b', 'processing'
  );

  BEGIN
    INSERT INTO public.manual_payment_receipts (
      account_id, payment_request_id, status
    ) VALUES (
      v_a, '72000000-0000-4000-8000-00000000000a', 'unknown'
    );
    RAISE EXCEPTION 'invalid receipt status was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.manual_payment_receipts (
      account_id, payment_request_id, parser_document_id
    ) VALUES (
      v_a, '72000000-0000-4000-8000-00000000000a',
      '74000000-0000-4000-8000-00000000000a'
    );
    RAISE EXCEPTION 'duplicate receipt parser_document_id was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- Deleting a request cascades its receipts (parser doc keeps row, link nulled).
  INSERT INTO public.manual_payment_requests (
    id, account_id, bank_account_snapshot, amount_cents, concept
  ) VALUES (
    '72000000-0000-4000-8000-0000000000ff', v_a, '{}'::jsonb, 1000, 'Cascade test'
  );
  INSERT INTO public.manual_payment_receipts (
    id, account_id, payment_request_id
  ) VALUES (
    '75000000-0000-4000-8000-0000000000ff', v_a,
    '72000000-0000-4000-8000-0000000000ff'
  );
  DELETE FROM public.manual_payment_requests
  WHERE id = '72000000-0000-4000-8000-0000000000ff';
  SELECT count(*) INTO v_count FROM public.manual_payment_receipts
  WHERE id = '75000000-0000-4000-8000-0000000000ff';
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'receipt did not cascade with request delete';
  END IF;
END;
$$;

-- ============================================================
-- 2. RLS: member SELECT own rows only; auth cannot write
-- ============================================================
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"a5000000-0000-4000-8000-000000000001","role":"authenticated"}',
  true
);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_a UUID := current_setting('ci.mp_a')::uuid;
  v_count INTEGER;
BEGIN
  SELECT count(*) INTO v_count FROM public.account_bank_accounts;
  IF v_count <> 1 OR EXISTS (
    SELECT 1 FROM public.account_bank_accounts
    WHERE id = '71000000-0000-4000-8000-00000000000b'
  ) THEN
    RAISE EXCEPTION 'account A saw foreign bank accounts (count=%)', v_count;
  END IF;

  SELECT count(*) INTO v_count FROM public.manual_payment_requests;
  IF v_count < 1 OR EXISTS (
    SELECT 1 FROM public.manual_payment_requests
    WHERE id = '72000000-0000-4000-8000-00000000000b'
  ) OR EXISTS (
    SELECT 1 FROM public.manual_payment_requests
    WHERE account_id <> v_a
  ) THEN
    RAISE EXCEPTION 'account A saw foreign manual payment requests';
  END IF;

  SELECT count(*) INTO v_count FROM public.manual_payment_receipts;
  IF v_count <> 1 OR EXISTS (
    SELECT 1 FROM public.manual_payment_receipts
    WHERE id = '75000000-0000-4000-8000-00000000000b'
  ) THEN
    RAISE EXCEPTION 'account A saw foreign manual payment receipts (count=%)', v_count;
  END IF;

  BEGIN
    INSERT INTO public.account_bank_accounts (
      account_id, label, bank_name, account_type, account_number,
      id_type, id_number, holder_name
    ) VALUES (v_a, 'Propia', 'Banco', 'savings', '11112222', 'cc', '12345678', 'Titular');
    RAISE EXCEPTION 'authenticated inserted a bank account';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.account_bank_accounts SET label = 'hacked'
    WHERE id = '71000000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'authenticated updated a bank account';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.account_bank_accounts
    WHERE id = '71000000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'authenticated deleted a bank account';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.manual_payment_requests (
      account_id, bank_account_snapshot, amount_cents, concept
    ) VALUES (v_a, '{}'::jsonb, 100000, 'Direct');
    RAISE EXCEPTION 'authenticated inserted a manual payment request';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.manual_payment_requests SET status = 'confirmed'
    WHERE id = '72000000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'authenticated updated a manual payment request';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.manual_payment_requests
    WHERE id = '72000000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'authenticated deleted a manual payment request';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.manual_payment_receipts (
      account_id, payment_request_id
    ) VALUES (v_a, '72000000-0000-4000-8000-00000000000a');
    RAISE EXCEPTION 'authenticated inserted a manual payment receipt';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.manual_payment_receipts SET status = 'confirmed'
    WHERE id = '75000000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'authenticated updated a manual payment receipt';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.manual_payment_receipts
    WHERE id = '75000000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'authenticated deleted a manual payment receipt';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

-- Anon has no access at all.
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SET LOCAL ROLE anon;
DO $$
DECLARE
  v_table TEXT;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'account_bank_accounts', 'manual_payment_requests', 'manual_payment_receipts'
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
-- 3. redeem_invitation data-guard includes manual payments tables
-- ============================================================
RESET ROLE;
SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_joiner UUID := current_setting('ci.mp_joiner')::uuid;
BEGIN
  INSERT INTO public.account_bank_accounts (
    account_id, label, bank_name, account_type, account_number,
    id_type, id_number, holder_name
  ) VALUES (
    v_joiner, 'Datos del joiner', 'Banco', 'savings', '55556666',
    'cc', '12345678', 'Joiner'
  );
END;
$$;

SET LOCAL ROLE authenticated;
SELECT set_config(
  'request.jwt.claims',
  '{"sub":"d5000000-0000-4000-8000-000000000004","role":"authenticated"}',
  true
);
DO $$
BEGIN
  PERFORM 1 FROM public.create_account_invitation(
    'agent'::account_role_enum, 'manual guard', now() + interval '7 days',
    'hash-manual-guard'
  );
END;
$$;

SELECT set_config(
  'request.jwt.claims',
  '{"sub":"e5000000-0000-4000-8000-000000000005","role":"authenticated"}',
  true
);
DO $$
BEGIN
  BEGIN
    PERFORM public.redeem_invitation('hash-manual-guard');
    RAISE EXCEPTION 'redeem_invitation ignored manual payment data in the old account';
  EXCEPTION WHEN unique_violation THEN
    IF SQLERRM NOT LIKE '%already contains data%' THEN RAISE; END IF;
  END;
END;
$$;

RESET ROLE;
ROLLBACK;
