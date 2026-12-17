-- Functional checks for migration 115 (starter template catalog).
-- Runs inside a transaction and rolls back: no fixture persists.
-- Invoke with psql, for example:
--   docker exec -i "$(docker ps --filter name=supabase_db_ --format '{{.Names}}' | head -n1)" \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/ci/template-catalog-checks.sql
BEGIN;

DO $$
DECLARE
  v_priv text;
BEGIN
  IF (SELECT COUNT(*) FROM public.template_catalog) <> 16 THEN
    RAISE EXCEPTION 'expected 16 seeded template_catalog rows, got %',
      (SELECT COUNT(*) FROM public.template_catalog);
  END IF;

  IF (SELECT COUNT(*) FROM public.template_catalog WHERE is_active) <> 16 THEN
    RAISE EXCEPTION 'expected 16 active template_catalog rows, got %',
      (SELECT COUNT(*) FROM public.template_catalog WHERE is_active);
  END IF;

  IF (SELECT COUNT(DISTINCT slug) FROM public.template_catalog) <> 4
     OR (SELECT COUNT(DISTINCT language) FROM public.template_catalog) <> 4 THEN
    RAISE EXCEPTION 'template_catalog seed must cover 4 slugs x 4 languages';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.template_catalog tc
    WHERE tc.category <> 'Utility'
       OR tc.header_type IS NOT NULL
       OR tc.header_content IS NOT NULL
       OR tc.footer_text IS NOT NULL
       OR tc.buttons IS NOT NULL
       OR tc.name !~ '^[a-z0-9_]+$'
       OR tc.slug !~ '^[a-z0-9_]+$'
       OR tc.name <> tc.slug
       OR tc.language NOT IN ('es_CO', 'en_US', 'pt_BR', 'ko')
       OR jsonb_typeof(tc.sample_values -> 'body') IS DISTINCT FROM 'array'
       OR tc.body_text NOT LIKE '%{{1}}%'
  ) THEN
    RAISE EXCEPTION 'template_catalog seed has invalid rows or constraints';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (VALUES
      ('appointment_reminder', 3),
      ('payment_reminder', 2),
      ('quote_followup', 2),
      ('order_ready', 2)
    ) AS expected(slug, sample_count)
    JOIN public.template_catalog tc ON tc.slug = expected.slug
    WHERE jsonb_array_length(tc.sample_values -> 'body') <> expected.sample_count
  ) THEN
    RAISE EXCEPTION 'template_catalog sample_values.body length does not match variables';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'set_updated_at'
      AND tgrelid = 'public.template_catalog'::regclass
  ) THEN
    RAISE EXCEPTION 'updated_at trigger is missing on template_catalog';
  END IF;

  -- RLS enabled with zero policies.
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'template_catalog'
      AND c.relrowsecurity
  ) THEN
    RAISE EXCEPTION 'template_catalog has RLS disabled';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'template_catalog'
  ) THEN
    RAISE EXCEPTION 'template_catalog must have zero client policies';
  END IF;

  -- anon/authenticated: no privileges; service_role: full DML.
  FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
    IF has_table_privilege('anon', 'public.template_catalog', v_priv)
       OR has_table_privilege('authenticated', 'public.template_catalog', v_priv) THEN
      RAISE EXCEPTION 'template_catalog grants % to anon/authenticated', v_priv;
    END IF;
    IF NOT has_table_privilege('service_role', 'public.template_catalog', v_priv) THEN
      RAISE EXCEPTION 'service_role lacks % on template_catalog', v_priv;
    END IF;
  END LOOP;
END;
$$;

SET LOCAL ROLE service_role;

DO $$
DECLARE
  v_count integer;
BEGIN
  -- Fixture insert (rolls back with the transaction).
  INSERT INTO public.template_catalog (
    slug, language, name, category, sort_order, is_active,
    header_type, header_content, body_text, footer_text, buttons, sample_values
  ) VALUES (
    'ci_template', 'es_CO', 'ci_template', 'Utility', 99, true,
    NULL, NULL, 'Hola {{1}}', NULL, NULL, '{"body":["Ana"]}'::jsonb
  );

  -- Unique (slug, language).
  BEGIN
    INSERT INTO public.template_catalog (
      slug, language, name, category, sort_order, is_active,
      header_type, header_content, body_text, footer_text, buttons, sample_values
    ) VALUES (
      'ci_template', 'es_CO', 'ci_template', 'Utility', 99, true,
      NULL, NULL, 'Hola {{1}}', NULL, NULL, '{"body":["Ana"]}'::jsonb
    );
    RAISE EXCEPTION 'duplicate (slug, language) was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- Check constraints: category, header_type, name regex, language.
  BEGIN
    INSERT INTO public.template_catalog (
      slug, language, name, category, sample_values, body_text
    ) VALUES (
      'ci_bad_category', 'es_CO', 'ci_bad_category', 'Authentication',
      '{"body":[]}'::jsonb, 'Hola'
    );
    RAISE EXCEPTION 'invalid category was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.template_catalog (
      slug, language, name, category, header_type, sample_values, body_text
    ) VALUES (
      'ci_bad_header', 'es_CO', 'ci_bad_header', 'Utility', 'image',
      '{"body":[]}'::jsonb, 'Hola'
    );
    RAISE EXCEPTION 'invalid header_type was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.template_catalog (
      slug, language, name, category, sample_values, body_text
    ) VALUES (
      'ci_bad_name', 'es_CO', 'Bad Name', 'Utility',
      '{"body":[]}'::jsonb, 'Hola'
    );
    RAISE EXCEPTION 'invalid name was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.template_catalog (
      slug, language, name, category, sample_values, body_text
    ) VALUES (
      'ci_bad_language', '   ', 'ci_bad_language', 'Utility',
      '{"body":[]}'::jsonb, 'Hola'
    );
    RAISE EXCEPTION 'blank language was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Idempotent upsert updates one row in place.
  INSERT INTO public.template_catalog (
    slug, language, name, category, sort_order, is_active,
    header_type, header_content, body_text, footer_text, buttons, sample_values
  ) VALUES (
    'ci_template', 'es_CO', 'ci_template', 'Utility', 99, true,
    NULL, NULL, 'Hola {{1}} actualizado', NULL, NULL, '{"body":["Ana"]}'::jsonb
  )
  ON CONFLICT (slug, language) DO UPDATE SET
    body_text = EXCLUDED.body_text,
    sample_values = EXCLUDED.sample_values;

  SELECT COUNT(*) INTO v_count
  FROM public.template_catalog
  WHERE slug = 'ci_template' AND language = 'es_CO';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'idempotent upsert created % rows', v_count;
  END IF;

  IF (SELECT body_text FROM public.template_catalog
      WHERE slug = 'ci_template' AND language = 'es_CO') <> 'Hola {{1}} actualizado' THEN
    RAISE EXCEPTION 'idempotent upsert did not update body_text';
  END IF;

  DELETE FROM public.template_catalog WHERE slug LIKE 'ci_%';
END;
$$;

RESET ROLE;
SET LOCAL ROLE authenticated;

DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM public.template_catalog LIMIT 1;
    RAISE EXCEPTION 'authenticated read template_catalog';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.template_catalog (
      slug, language, name, category, sample_values, body_text
    ) VALUES (
      'ci_should_fail', 'es_CO', 'ci_should_fail', 'Utility',
      '{"body":[]}'::jsonb, 'Hola'
    );
    RAISE EXCEPTION 'authenticated inserted into template_catalog';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.template_catalog WHERE false;
    RAISE EXCEPTION 'authenticated deleted from template_catalog';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

RESET ROLE;
SET LOCAL ROLE anon;

DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM public.template_catalog LIMIT 1;
    RAISE EXCEPTION 'anon read template_catalog';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

RESET ROLE;

ROLLBACK;
