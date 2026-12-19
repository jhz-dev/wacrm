-- Post-migration assertions for the CI job in
-- `.github/workflows/migrations.yml`.
--
-- `supabase db reset` already fails on any statement Postgres rejects,
-- so this is not about syntax. It's about the quieter failure: a
-- migration that applies cleanly and does nothing. Every DDL statement
-- in this repo is guarded with IF NOT EXISTS / ON CONFLICT so the files
-- can be re-run safely, and that same guard turns a typo'd object name
-- into a silent no-op with a green checkmark.
--
-- Keep this thin. It is a smoke test for "did the migrations actually
-- build the schema", not a spec of it — asserting every column here
-- would just be the migrations restated in a second place, drifting.
DO $$
BEGIN
  -- The core tables, from 001.
  IF to_regclass('public.messages') IS NULL THEN
    RAISE EXCEPTION 'public.messages is missing — migrations did not apply';
  END IF;
  IF to_regclass('public.whatsapp_config') IS NULL THEN
    RAISE EXCEPTION 'public.whatsapp_config is missing — migrations did not apply';
  END IF;

  -- Supabase provides the storage schema; migrations 016/020/023 write
  -- to it. If it is absent the bucket migrations silently accomplish
  -- nothing, which is precisely the case a plain "no errors" run hides.
  IF to_regclass('storage.buckets') IS NULL THEN
    RAISE EXCEPTION
      'storage.buckets is missing — the storage schema was not available when the bucket migrations ran';
  END IF;

  -- Buckets are UPSERTed, so their absence means the INSERT never ran.
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'chat-media') THEN
    RAISE EXCEPTION 'the chat-media bucket row was not created (migration 023)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'flow-media') THEN
    RAISE EXCEPTION 'the flow-media bucket row was not created (migration 016)';
  END IF;

  -- Account scoping (017) is load-bearing for every RLS policy.
  IF to_regclass('public.accounts') IS NULL THEN
    RAISE EXCEPTION 'public.accounts is missing — migration 017 did not apply';
  END IF;

  -- The BSUID index (040) is the only thing stopping a username-only
  -- WhatsApp sender from forking a new contact per inbound message. A
  -- typo in its name would apply cleanly and guarantee nothing.
  IF to_regclass('public.idx_contacts_account_wa_user_id') IS NULL THEN
    RAISE EXCEPTION
      'idx_contacts_account_wa_user_id is missing — migration 040 did not apply';
  END IF;

  -- 041 repairs create_broadcast_with_recipients, which 037/038 shipped
  -- with an ambiguous bare `RETURNING id, contact_id` (SQLSTATE 42702 on
  -- first call — plpgsql resolves names at execution, not CREATE, so a
  -- plain replay can't catch it). Assert the qualified form is what's
  -- actually installed.
  IF pg_get_functiondef(
       'public.create_broadcast_with_recipients(uuid,uuid,text,text,text,integer,uuid[],jsonb)'::regprocedure
     ) NOT LIKE '%RETURNING id, broadcast_recipients.contact_id%' THEN
    RAISE EXCEPTION
      'create_broadcast_with_recipients still has the ambiguous RETURNING — migration 041 did not apply';
  END IF;

  IF to_regprocedure(
       'public.create_broadcast_with_recipients(uuid,uuid,text,text,text,integer,uuid[],jsonb[])'
     ) IS NOT NULL THEN
    RAISE EXCEPTION
      'the JSONB[] overload of create_broadcast_with_recipients still exists — migration 049 did not apply';
  END IF;

  -- The failure-reason columns (042) are only ever written by the
  -- status webhook, which uses an untyped update — a missing column
  -- there is a runtime PostgREST error on every failed send, not a
  -- compile error.
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'messages'
      AND column_name IN ('error_code', 'error_title', 'error_details')
  ) <> 3 THEN
    RAISE EXCEPTION
      'messages.error_code/error_title/error_details are missing — migration 042 did not apply';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND cmd IN ('SELECT', 'ALL')
      AND (roles && ARRAY['public', 'anon']::name[])
      AND (qual LIKE '%avatars%' OR qual LIKE '%flow-media%' OR qual LIKE '%chat-media%')
  ) THEN
    RAISE EXCEPTION
      'a storage SELECT policy on avatars/flow-media/chat-media still applies to anon — migration 043 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects' AND cmd = 'SELECT'
      AND roles = ARRAY['authenticated']::name[]
      AND policyname IN (
        'Users can read their own avatar',
        'Members can read flow media',
        'Members can read chat media'
      )
  ) <> 3 THEN
    RAISE EXCEPTION
      'the scoped storage SELECT policies are missing — migration 043 did not apply';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM unnest(ARRAY[
      'public._bcast_bump(uuid,text,integer)',
      'public.recompute_broadcast_counts(uuid)',
      'public.claim_ai_reply_slot(uuid,integer)',
      'public.record_webhook_failure(uuid,integer)',
      'public.merge_duplicate_contacts()',
      'public.merge_duplicate_conversations()'
    ]::regprocedure[]) AS f(fn)
    WHERE has_function_privilege('anon', f.fn, 'EXECUTE')
       OR has_function_privilege('authenticated', f.fn, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f.fn, 'EXECUTE')
  ) THEN
    RAISE EXCEPTION
      'an internal SECURITY DEFINER function is still executable by anon/authenticated — migration 044 did not apply';
  END IF;

  -- 045 widens the automation_pending_executions status CHECK. It is a
  -- DROP + ADD by name, so a wrong constraint name would leave the old
  -- CHECK in place and every "wait for reply" park would be rejected at
  -- runtime, not at migration time.
  IF pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'automation_pending_executions_status_check')
     ) NOT LIKE '%awaiting_reply%' THEN
    RAISE EXCEPTION
      'automation_pending_executions_status_check does not allow awaiting_reply — migration 045 did not apply';
  END IF;
  IF to_regclass('public.idx_automation_pending_awaiting_reply') IS NULL THEN
    RAISE EXCEPTION
      'idx_automation_pending_awaiting_reply is missing — migration 045 did not apply';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND column_default LIKE '%uuid_generate_v%'
  ) THEN
    RAISE EXCEPTION
      'a public column default still calls uuid-ossp; use gen_random_uuid() so a fresh hosted db push does not hit 42883';
  END IF;

  IF to_regprocedure('public.dashboard_overview(integer,text)') IS NULL THEN
    RAISE EXCEPTION 'public.dashboard_overview(integer, text) is missing — migration 059 did not apply';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'messages_track_conversation_times') THEN
    RAISE EXCEPTION 'messages_track_conversation_times trigger is missing — migration 059 did not apply';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'conversations_stamp_closed_at')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'deals_stamp_closed_at') THEN
    RAISE EXCEPTION 'closed_at triggers are missing — migration 059 did not apply';
  END IF;
  IF has_function_privilege('anon', 'public.dashboard_overview(integer,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'anon can execute dashboard_overview — migration 059 grants are wrong';
  END IF;

  IF to_regprocedure('public.leave_account()') IS NULL THEN
    RAISE EXCEPTION 'public.leave_account() is missing — migration 061 did not apply';
  END IF;
  IF has_function_privilege('anon', 'public.leave_account()', 'EXECUTE') THEN
    RAISE EXCEPTION 'anon can execute leave_account — migration 061 grants are wrong';
  END IF;
  IF has_function_privilege('authenticated', 'public.detach_member_to_personal_account(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'authenticated can execute detach_member_to_personal_account — migration 061 grants are wrong';
  END IF;
  IF pg_get_functiondef('public.remove_account_member(uuid)'::regprocedure)
     NOT LIKE '%detach_member_to_personal_account%' THEN
    RAISE EXCEPTION 'remove_account_member does not use the shared detach helper — migration 061 did not apply';
  END IF;
  IF to_regprocedure('public.filter_contacts_by_tags(uuid[],text,integer,integer,text)') IS NULL THEN
    RAISE EXCEPTION 'public.filter_contacts_by_tags with p_phone_pattern is missing — migration 062 did not apply';
  END IF;
  IF to_regprocedure('public.filter_contacts_by_tags(uuid[],text,integer,integer)') IS NOT NULL THEN
    RAISE EXCEPTION 'the four-argument filter_contacts_by_tags still exists — migration 062 did not drop it';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contacts'
      AND column_name IN ('referral_source', 'referral_received_at')
  ) <> 2 THEN
    RAISE EXCEPTION 'contacts referral columns are missing — migration 063 did not apply';
  END IF;
  IF to_regclass('public.uq_automation_pending_wait_per_contact_step') IS NULL THEN
    RAISE EXCEPTION 'uq_automation_pending_wait_per_contact_step is missing — migration 065 did not apply';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'messages' AND policyname = 'messages_modify') THEN
    RAISE EXCEPTION 'messages_modify still exists — migration 066 did not apply';
  END IF;
  IF has_table_privilege('authenticated', 'public.whatsapp_config', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.whatsapp_config', 'INSERT') THEN
    RAISE EXCEPTION 'authenticated can still write whatsapp_config directly — migration 067 did not apply';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'deals_enforce_pipeline_account') THEN
    RAISE EXCEPTION 'deals_enforce_pipeline_account trigger is missing — migration 068 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM storage.buckets
    WHERE id IN ('avatars', 'flow-media', 'chat-media')
  ) <> 3 THEN
    RAISE EXCEPTION 'the avatars, flow-media and chat-media bucket rows are not all present';
  END IF;
  IF EXISTS (
    SELECT 1 FROM storage.buckets
    WHERE id IN ('avatars', 'flow-media', 'chat-media')
      AND public IS DISTINCT FROM FALSE
  ) THEN
    RAISE EXCEPTION 'a media bucket is still public — migration 069 did not apply';
  END IF;
  IF public.storage_media_proxy_url(
       'https://ci.example.supabase.co/storage/v1/object/public/chat-media/account-11111111-2222-3333-4444-555555555555/1700000000000-photo.png'
     ) IS DISTINCT FROM
       '/api/media/chat-media/account-11111111-2222-3333-4444-555555555555/1700000000000-photo.png'
     OR public.storage_media_proxy_url('https://cdn.example.com/photo.png')
       IS DISTINCT FROM 'https://cdn.example.com/photo.png' THEN
    RAISE EXCEPTION 'storage_media_proxy_url does not rewrite public bucket URLs — migration 069 did not apply';
  END IF;
  IF (
    SELECT COUNT(DISTINCT tgrelid) FROM pg_trigger
    WHERE tgname = 'normalize_storage_media_urls'
      AND tgrelid IN (
        'public.messages'::regclass,
        'public.profiles'::regclass,
        'public.message_templates'::regclass,
        'public.flow_nodes'::regclass
      )
  ) <> 4 THEN
    RAISE EXCEPTION 'normalize_storage_media_urls triggers are missing — migration 069 did not apply';
  END IF;
  IF (
    SELECT format_type(a.atttypid, a.atttypmod)
    FROM pg_attribute a
    WHERE a.attrelid = 'public.ai_knowledge_chunks'::regclass
      AND a.attname = 'embedding'
  ) IS DISTINCT FROM 'vector(4096)' THEN
    RAISE EXCEPTION 'ai_knowledge_chunks.embedding is not vector(4096) — migration 086 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'ai_knowledge_documents'
      AND column_name IN ('embedding_model', 'embedding_dims')
  ) <> 2 THEN
    RAISE EXCEPTION 'ai_knowledge_documents embedding metadata columns are missing — migration 086 did not apply';
  END IF;
  IF pg_get_functiondef(
       'public.match_ai_knowledge_semantic(uuid,text,integer)'::regprocedure
     ) NOT LIKE '%vector(4096)%' THEN
    RAISE EXCEPTION 'match_ai_knowledge_semantic is not vector(4096) — migration 086 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'conversations'
      AND column_name IN ('ai_summary', 'ai_summary_message_id', 'ai_summary_at')
  ) <> 3 THEN
    RAISE EXCEPTION 'conversations ai_summary columns are missing — migration 087 did not apply';
  END IF;
  IF to_regclass('public.ai_contact_memory') IS NULL THEN
    RAISE EXCEPTION 'public.ai_contact_memory is missing — migration 087 did not apply';
  END IF;
  IF to_regclass('public.idx_ai_contact_memory_account_contact_updated') IS NULL THEN
    RAISE EXCEPTION 'idx_ai_contact_memory_account_contact_updated is missing — migration 087 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'ai_contact_memory'
      AND policyname = 'ai_contact_memory_select' AND cmd = 'SELECT'
  ) THEN
    RAISE EXCEPTION 'ai_contact_memory SELECT policy is missing — migration 087 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'ai_contact_memory'
      AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
  ) THEN
    RAISE EXCEPTION 'ai_contact_memory has a client write policy — migration 087 must keep writes service_role-only';
  END IF;
  IF has_table_privilege('authenticated', 'public.ai_contact_memory', 'INSERT')
     OR has_table_privilege('authenticated', 'public.ai_contact_memory', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.ai_contact_memory', 'DELETE') THEN
    RAISE EXCEPTION 'authenticated can write ai_contact_memory directly — migration 087 grants are wrong';
  END IF;

  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'ai_knowledge_documents'
      AND column_name IN ('source', 'source_ref', 'status', 'reviewed_at')
  ) <> 4 THEN
    RAISE EXCEPTION 'ai_knowledge_documents onboarding metadata columns are missing — migration 088 did not apply';
  END IF;
  IF pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'ai_knowledge_documents_status_check')
     ) NOT LIKE '%needs_review%' THEN
    RAISE EXCEPTION
      'ai_knowledge_documents_status_check does not allow needs_review — migration 088 did not apply';
  END IF;
  IF pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'ai_knowledge_documents_source_check')
     ) NOT LIKE '%onboarding_description%' THEN
    RAISE EXCEPTION
      'ai_knowledge_documents_source_check does not allow onboarding sources — migration 088 did not apply';
  END IF;
  IF pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'ai_knowledge_documents_source_check')
     ) NOT LIKE '%''web''%' THEN
    RAISE EXCEPTION
      'ai_knowledge_documents_source_check does not allow web — migration 090 did not apply';
  END IF;
  IF pg_get_functiondef(
       'public.match_ai_knowledge_fts(uuid,text,integer)'::regprocedure
     ) NOT LIKE '%status = ''active''%'
     OR pg_get_functiondef(
       'public.match_ai_knowledge_semantic(uuid,text,integer)'::regprocedure
     ) NOT LIKE '%status = ''active''%' THEN
    RAISE EXCEPTION
      'knowledge retrieval RPCs do not filter documents by active status — migration 088 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM storage.buckets
    WHERE id = 'ai-knowledge' AND public IS NOT TRUE
  ) THEN
    RAISE EXCEPTION
      'the private ai-knowledge bucket is missing or public — migration 088 did not apply';
  END IF;
  IF pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'ai_configs_auto_reply_max_per_conversation_check')
     ) NOT LIKE '%200%' THEN
    RAISE EXCEPTION
      'ai_configs auto_reply_max_per_conversation CHECK is not 1..200 — migration 088 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'conversations'
      AND column_name = 'ai_disable_reason'
  ) <> 1 THEN
    RAISE EXCEPTION 'conversations.ai_disable_reason is missing — migration 088 did not apply';
  END IF;
  IF pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'conversations_ai_disable_reason_check')
     ) NOT LIKE '%quota%' THEN
    RAISE EXCEPTION
      'conversations_ai_disable_reason_check does not allow quota — migration 088 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'plans'
      AND column_name IN (
        'ai_conversations_mo',
        'ai_messages_mo',
        'ai_max_per_conversation'
      )
  ) <> 3 THEN
    RAISE EXCEPTION 'plans ai_* columns are missing — migration 089 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM plans
    WHERE id = 'starter'
      AND ai_conversations_mo = 30
      AND ai_messages_mo IS NULL
      AND ai_max_per_conversation = 10
  ) OR NOT EXISTS (
    SELECT 1 FROM plans
    WHERE id = 'pro'
      AND ai_conversations_mo = 100
      AND ai_messages_mo IS NULL
      AND ai_max_per_conversation = 10
  ) OR NOT EXISTS (
    SELECT 1 FROM plans
    WHERE id = 'business'
      AND ai_conversations_mo IS NULL
      AND ai_messages_mo = 10000
      AND ai_max_per_conversation = 10
  ) THEN
    RAISE EXCEPTION 'plans ai_* seed values are wrong — migration 092 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM plans
    WHERE id = 'business'
      AND price_cop_monthly = 249000
  ) THEN
    RAISE EXCEPTION
      'plans business monthly price is not 249000 COP — migration 096 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1 FROM plans
    WHERE id IN ('starter', 'pro')
      AND (
        (id = 'starter' AND price_cop_monthly <> 90000)
        OR (id = 'pro' AND price_cop_monthly <> 150000)
      )
  ) THEN
    RAISE EXCEPTION
      'starter/pro monthly prices changed unexpectedly — migration 096 must only update business';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'accounts'
      AND column_name = 'ai_max_per_conversation_override'
      AND data_type = 'integer'
      AND is_nullable = 'YES'
  ) <> 1 THEN
    RAISE EXCEPTION
      'accounts.ai_max_per_conversation_override is missing — migration 092 did not apply';
  END IF;
  IF pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'accounts_ai_max_per_conversation_override_check')
     ) NOT LIKE '%ai_max_per_conversation_override >= 1%'
     OR pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'accounts_ai_max_per_conversation_override_check')
     ) NOT LIKE '%<= 50%' THEN
    RAISE EXCEPTION
      'accounts_ai_max_per_conversation_override_check is not 1..50 — migration 092 did not apply';
  END IF;
  IF pg_get_functiondef(
       'public.claim_ai_reply_quota(uuid,uuid)'::regprocedure
     ) NOT LIKE '%ai_max_per_conversation_override%'
     OR pg_get_functiondef(
       'public.claim_ai_reply_quota(uuid,uuid)'::regprocedure
     ) NOT LIKE '%''business''%' THEN
    RAISE EXCEPTION
      'claim_ai_reply_quota is missing the Business per-conversation override — migration 092 did not apply';
  END IF;
  IF to_regclass('public.ai_conversation_usage') IS NULL THEN
    RAISE EXCEPTION 'public.ai_conversation_usage is missing — migration 089 did not apply';
  END IF;
  IF to_regclass('public.idx_ai_conversation_usage_account_period') IS NULL THEN
    RAISE EXCEPTION
      'idx_ai_conversation_usage_account_period is missing — migration 089 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'ai_conversation_usage'
      AND policyname = 'ai_conversation_usage_select' AND cmd = 'SELECT'
  ) THEN
    RAISE EXCEPTION
      'ai_conversation_usage SELECT policy is missing — migration 089 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'ai_conversation_usage'
      AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
  ) THEN
    RAISE EXCEPTION
      'ai_conversation_usage has a client write policy — migration 089 must keep writes service_role-only';
  END IF;
  IF has_table_privilege('authenticated', 'public.ai_conversation_usage', 'INSERT')
     OR has_table_privilege('authenticated', 'public.ai_conversation_usage', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.ai_conversation_usage', 'DELETE') THEN
    RAISE EXCEPTION
      'authenticated can write ai_conversation_usage directly — migration 089 grants are wrong';
  END IF;
  IF to_regprocedure('public.claim_ai_reply_quota(uuid,uuid)') IS NULL THEN
    RAISE EXCEPTION
      'public.claim_ai_reply_quota(uuid, uuid) is missing — migration 089 did not apply';
  END IF;
  IF to_regprocedure('public.release_ai_reply_quota(uuid,uuid,boolean)') IS NULL THEN
    RAISE EXCEPTION
      'public.release_ai_reply_quota(uuid, uuid, boolean) is missing — migration 089 did not apply';
  END IF;
  IF has_function_privilege('anon', 'public.claim_ai_reply_quota(uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.claim_ai_reply_quota(uuid,uuid)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.claim_ai_reply_quota(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION
      'claim_ai_reply_quota grants are wrong — only service_role may execute it';
  END IF;
  IF has_function_privilege('anon', 'public.release_ai_reply_quota(uuid,uuid,boolean)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.release_ai_reply_quota(uuid,uuid,boolean)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.release_ai_reply_quota(uuid,uuid,boolean)', 'EXECUTE') THEN
    RAISE EXCEPTION
      'release_ai_reply_quota grants are wrong — only service_role may execute it';
  END IF;
  IF pg_get_functiondef(
       'public.claim_ai_reply_quota(uuid,uuid)'::regprocedure
     ) NOT LIKE '%ai_disable_reason = ''quota''%'
     OR pg_get_functiondef(
       'public.claim_ai_reply_quota(uuid,uuid)'::regprocedure
     ) NOT LIKE '%c.account_id = p_account_id%' THEN
    RAISE EXCEPTION
      'claim_ai_reply_quota is missing quota disable or account scoping — migration 089 did not apply';
  END IF;
  IF pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'notifications_type_check')
     ) NOT LIKE '%ai_quota_exhausted%' THEN
    RAISE EXCEPTION
      'notifications_type_check does not allow ai_quota_exhausted — migration 089 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'ai_conversation_usage'
      AND column_name = 'replies'
      AND data_type = 'integer'
      AND is_nullable = 'NO'
      AND column_default = '0'
  ) <> 1 THEN
    RAISE EXCEPTION
      'ai_conversation_usage.replies is missing or not integer NOT NULL DEFAULT 0 — migration 091 did not apply';
  END IF;
  IF pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'ai_conversation_usage_replies_check')
     ) NOT LIKE '%replies >= 0%' THEN
    RAISE EXCEPTION
      'ai_conversation_usage_replies_check is missing — migration 091 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'conversations'
      AND column_name = 'ai_quota_paused_period'
      AND data_type = 'date'
  ) <> 1 THEN
    RAISE EXCEPTION
      'conversations.ai_quota_paused_period is missing — migration 091 did not apply';
  END IF;
  IF pg_get_functiondef(
       'public.claim_ai_reply_quota(uuid,uuid)'::regprocedure
     ) NOT LIKE '%ai_quota_paused_period%'
     OR pg_get_functiondef(
       'public.claim_ai_reply_quota(uuid,uuid)'::regprocedure
     ) NOT LIKE '%u.replies%'
     OR pg_get_functiondef(
       'public.claim_ai_reply_quota(uuid,uuid)'::regprocedure
     ) NOT LIKE '%ai_quota_paused_period = v_period%' THEN
    RAISE EXCEPTION
      'claim_ai_reply_quota is missing monthly per-conversation replies or quota-pause period — migration 091 did not apply';
  END IF;
  IF pg_get_functiondef(
       'public.release_ai_reply_quota(uuid,uuid,boolean)'::regprocedure
     ) NOT LIKE '%SET replies = GREATEST(replies - 1, 0)%'
     OR pg_get_functiondef(
       'public.release_ai_reply_quota(uuid,uuid,boolean)'::regprocedure
     ) NOT LIKE '%AND replies <= 0%' THEN
    RAISE EXCEPTION
      'release_ai_reply_quota is missing monthly replies compensation — migration 091 did not apply';
  END IF;

  -- Migración 093: cuota mensual de conversaciones (inbound de cliente
  -- no-reacción), RLS SELECT-only, RPC atómica service_role y tipo de
  -- notificación nuevo.
  IF to_regclass('public.conversation_quota_usage') IS NULL THEN
    RAISE EXCEPTION
      'public.conversation_quota_usage is missing — migration 093 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'conversation_quota_usage'
      AND column_name = 'within_quota'
      AND data_type = 'boolean'
      AND is_nullable = 'NO'
  ) <> 1 THEN
    RAISE EXCEPTION
      'conversation_quota_usage.within_quota is missing or not boolean NOT NULL — migration 093 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.key_column_usage k
    JOIN information_schema.table_constraints c
      ON c.constraint_name = k.constraint_name
     AND c.table_schema = k.table_schema
    WHERE k.table_schema = 'public'
      AND k.table_name = 'conversation_quota_usage'
      AND c.constraint_type = 'PRIMARY KEY'
      AND k.column_name IN ('account_id', 'conversation_id', 'period')
  ) <> 3 THEN
    RAISE EXCEPTION
      'conversation_quota_usage primary key is missing columns — migration 093 did not apply';
  END IF;
  IF to_regclass('public.idx_conversation_quota_usage_account_period') IS NULL THEN
    RAISE EXCEPTION
      'idx_conversation_quota_usage_account_period is missing — migration 093 did not apply';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.conversation_quota_usage'::regclass) THEN
    RAISE EXCEPTION
      'conversation_quota_usage has RLS disabled — migration 093 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'conversation_quota_usage'
      AND policyname = 'conversation_quota_usage_select' AND cmd = 'SELECT'
  ) THEN
    RAISE EXCEPTION
      'conversation_quota_usage SELECT policy is missing — migration 093 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'conversation_quota_usage'
      AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
  ) THEN
    RAISE EXCEPTION
      'conversation_quota_usage has a client write policy — migration 093 must keep writes service_role-only';
  END IF;
  IF has_table_privilege('authenticated', 'public.conversation_quota_usage', 'INSERT')
     OR has_table_privilege('authenticated', 'public.conversation_quota_usage', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.conversation_quota_usage', 'DELETE') THEN
    RAISE EXCEPTION
      'authenticated can write conversation_quota_usage directly — migration 093 grants are wrong';
  END IF;
  IF NOT has_table_privilege('service_role', 'public.conversation_quota_usage', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.conversation_quota_usage', 'INSERT')
     OR NOT has_table_privilege('service_role', 'public.conversation_quota_usage', 'UPDATE')
     OR NOT has_table_privilege('service_role', 'public.conversation_quota_usage', 'DELETE') THEN
    RAISE EXCEPTION
      'service_role lacks privileges on conversation_quota_usage — migration 093 grants are wrong';
  END IF;
  IF to_regprocedure('public.record_inbound_conversation_usage(uuid,uuid)') IS NULL THEN
    RAISE EXCEPTION
      'public.record_inbound_conversation_usage(uuid, uuid) is missing — migration 093 did not apply';
  END IF;
  IF has_function_privilege('anon', 'public.record_inbound_conversation_usage(uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.record_inbound_conversation_usage(uuid,uuid)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.record_inbound_conversation_usage(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION
      'record_inbound_conversation_usage grants are wrong — only service_role may execute it';
  END IF;
  IF pg_get_functiondef(
       'public.record_inbound_conversation_usage(uuid,uuid)'::regprocedure
     ) NOT LIKE '%c.account_id = p_account_id%'
     OR pg_get_functiondef(
       'public.record_inbound_conversation_usage(uuid,uuid)'::regprocedure
     ) NOT LIKE '%conversation_quota_usage%'
     OR pg_get_functiondef(
       'public.record_inbound_conversation_usage(uuid,uuid)'::regprocedure
     ) NOT LIKE '%within_quota%'
     OR pg_get_functiondef(
       'public.record_inbound_conversation_usage(uuid,uuid)'::regprocedure
     ) NOT LIKE '%conversation_quota_exhausted%' THEN
    RAISE EXCEPTION
      'record_inbound_conversation_usage is missing tenancy/quota/notification logic — migration 093 did not apply';
  END IF;
  IF pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'notifications_type_check')
     ) NOT LIKE '%conversation_quota_exhausted%' THEN
    RAISE EXCEPTION
      'notifications_type_check does not allow conversation_quota_exhausted — migration 093 did not apply';
  END IF;
  IF pg_get_functiondef(
       'public.record_inbound_conversation_usage(uuid,uuid)'::regprocedure
     ) NOT LIKE '%Conversation limit reached%'
     OR pg_get_functiondef(
       'public.record_inbound_conversation_usage(uuid,uuid)'::regprocedure
     ) NOT LIKE '%You can still receive messages%'
     OR pg_get_functiondef(
       'public.record_inbound_conversation_usage(uuid,uuid)'::regprocedure
     ) NOT LIKE '%Conversations already counted this month keep working.%' THEN
    RAISE EXCEPTION
      'record_inbound_conversation_usage is missing the over-limit send-block notification copy — migration 109 did not apply';
  END IF;

  -- Migración 094: paquetes one-time de conversaciones IA (catálogo
  -- configurable + ledger + consumo plan→pack + grant idempotente).
  IF to_regclass('public.ai_addon_packs') IS NULL THEN
    RAISE EXCEPTION
      'public.ai_addon_packs is missing — migration 094 did not apply';
  END IF;
  IF to_regclass('public.ai_addon_purchases') IS NULL THEN
    RAISE EXCEPTION
      'public.ai_addon_purchases is missing — migration 094 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ai_addon_packs
    WHERE id = 'ai_conv_10'
      AND quantity = 10
      AND price_cop = 30000
      AND is_active = true
      AND metric = 'ai_conversations'
  ) THEN
    RAISE EXCEPTION
      'ai_addon_packs seed ai_conv_10 is missing or wrong — migration 094 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'ai_addon_packs'
      AND column_name IN (
        'id', 'name', 'description', 'metric', 'quantity', 'price_cop',
        'is_active', 'sort_order', 'created_at', 'updated_at'
      )
  ) <> 10 THEN
    RAISE EXCEPTION
      'ai_addon_packs columns are missing — migration 094 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'ai_addon_purchases'
      AND column_name IN (
        'id', 'account_id', 'pack_id', 'quantity', 'amount_cop', 'period',
        'expires_at', 'status', 'remaining', 'payment_source_id',
        'gateway_reference', 'gateway_transaction_id', 'invoice_id',
        'failure_code', 'attempts', 'session_expires_at', 'created_at',
        'paid_at', 'updated_at'
      )
  ) <> 19 THEN
    RAISE EXCEPTION
      'ai_addon_purchases columns are missing — migration 094 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'ai_conversation_usage'
      AND column_name IN ('source', 'pack_purchase_id')
  ) <> 2 THEN
    RAISE EXCEPTION
      'ai_conversation_usage source/pack_purchase_id are missing — migration 094 did not apply';
  END IF;
  IF pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'ai_conversation_usage_source_check')
     ) NOT LIKE '%pack%'
     OR pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'ai_conversation_usage_source_check')
     ) NOT LIKE '%plan%' THEN
    RAISE EXCEPTION
      'ai_conversation_usage_source_check is missing — migration 094 did not apply';
  END IF;
  IF pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'ai_addon_purchases_status_check')
     ) NOT LIKE '%pending%'
     OR pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'ai_addon_purchases_status_check')
     ) NOT LIKE '%failed%'
     OR pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'ai_addon_purchases_remaining_check')
     ) NOT LIKE '%remaining%'
     OR pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'ai_addon_purchases_remaining_check')
     ) NOT LIKE '%quantity%' THEN
    RAISE EXCEPTION
      'ai_addon_purchases checks are missing — migration 094 did not apply';
  END IF;
  IF to_regclass('public.idx_ai_addon_purchases_account_period') IS NULL THEN
    RAISE EXCEPTION
      'idx_ai_addon_purchases_account_period is missing — migration 094 did not apply';
  END IF;
  IF to_regclass('public.uq_ai_addon_purchases_pending') IS NULL THEN
    RAISE EXCEPTION
      'uq_ai_addon_purchases_pending is missing — migration 094 did not apply';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.ai_addon_packs'::regclass)
     OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.ai_addon_purchases'::regclass) THEN
    RAISE EXCEPTION
      'ai_addon_packs/ai_addon_purchases have RLS disabled — migration 094 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'ai_addon_packs'
      AND policyname = 'ai_addon_packs_read_active' AND cmd = 'SELECT'
  ) THEN
    RAISE EXCEPTION
      'ai_addon_packs SELECT policy is missing — migration 094 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'ai_addon_packs'
      AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
  ) THEN
    RAISE EXCEPTION
      'ai_addon_packs has a client write policy — migration 094 must keep writes service_role-only';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'ai_addon_purchases'
      AND policyname = 'ai_addon_purchases_select' AND cmd = 'SELECT'
  ) THEN
    RAISE EXCEPTION
      'ai_addon_purchases SELECT policy is missing — migration 094 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'ai_addon_purchases'
      AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
  ) THEN
    RAISE EXCEPTION
      'ai_addon_purchases has a client write policy — migration 094 must keep writes service_role-only';
  END IF;
  IF NOT has_table_privilege('authenticated', 'public.ai_addon_packs', 'SELECT')
     OR has_table_privilege('authenticated', 'public.ai_addon_packs', 'INSERT')
     OR has_table_privilege('authenticated', 'public.ai_addon_packs', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.ai_addon_packs', 'DELETE') THEN
    RAISE EXCEPTION
      'authenticated grants on ai_addon_packs are wrong — migration 094 did not apply';
  END IF;
  IF NOT has_table_privilege('authenticated', 'public.ai_addon_purchases', 'SELECT')
     OR has_table_privilege('authenticated', 'public.ai_addon_purchases', 'INSERT')
     OR has_table_privilege('authenticated', 'public.ai_addon_purchases', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.ai_addon_purchases', 'DELETE') THEN
    RAISE EXCEPTION
      'authenticated grants on ai_addon_purchases are wrong — migration 094 did not apply';
  END IF;
  IF NOT has_table_privilege('service_role', 'public.ai_addon_packs', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.ai_addon_packs', 'INSERT')
     OR NOT has_table_privilege('service_role', 'public.ai_addon_packs', 'UPDATE')
     OR NOT has_table_privilege('service_role', 'public.ai_addon_purchases', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.ai_addon_purchases', 'INSERT')
     OR NOT has_table_privilege('service_role', 'public.ai_addon_purchases', 'UPDATE') THEN
    RAISE EXCEPTION
      'service_role lacks privileges on ai_addon tables — migration 094 did not apply';
  END IF;
  IF pg_get_functiondef(
       'public.claim_ai_reply_quota(uuid,uuid)'::regprocedure
     ) NOT LIKE '%ai_addon_purchases%'
     OR pg_get_functiondef(
       'public.claim_ai_reply_quota(uuid,uuid)'::regprocedure
     ) NOT LIKE '%remaining > 0%'
     OR pg_get_functiondef(
       'public.claim_ai_reply_quota(uuid,uuid)'::regprocedure
     ) NOT LIKE '%pack_purchase_id%'
     OR pg_get_functiondef(
       'public.claim_ai_reply_quota(uuid,uuid)'::regprocedure
     ) NOT LIKE '%v_plan_conversations_used%'
     OR pg_get_functiondef(
       'public.claim_ai_reply_quota(uuid,uuid)'::regprocedure
     ) NOT LIKE '%v_quota_paused_period <= v_period%' THEN
    RAISE EXCEPTION
      'claim_ai_reply_quota is missing plan→pack consumption or pause re-evaluation — migration 094 did not apply';
  END IF;
  IF pg_get_functiondef(
       'public.release_ai_reply_quota(uuid,uuid,boolean)'::regprocedure
     ) NOT LIKE '%ai_addon_purchases%'
     OR pg_get_functiondef(
       'public.release_ai_reply_quota(uuid,uuid,boolean)'::regprocedure
     ) NOT LIKE '%LEAST(quantity, remaining + 1)%'
     OR pg_get_functiondef(
       'public.release_ai_reply_quota(uuid,uuid,boolean)'::regprocedure
     ) NOT LIKE '%pack_purchase_id%' THEN
    RAISE EXCEPTION
      'release_ai_reply_quota is missing pack refund — migration 094 did not apply';
  END IF;
  IF to_regprocedure('public.grant_ai_addon_purchase(uuid,uuid,text)') IS NULL THEN
    RAISE EXCEPTION
      'public.grant_ai_addon_purchase(uuid, uuid, text) is missing — migration 094 did not apply';
  END IF;
  IF has_function_privilege('anon', 'public.grant_ai_addon_purchase(uuid,uuid,text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.grant_ai_addon_purchase(uuid,uuid,text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.grant_ai_addon_purchase(uuid,uuid,text)', 'EXECUTE') THEN
    RAISE EXCEPTION
      'grant_ai_addon_purchase grants are wrong — only service_role may execute it';
  END IF;
  IF pg_get_functiondef(
       'public.grant_ai_addon_purchase(uuid,uuid,text)'::regprocedure
     ) NOT LIKE '%status = ''pending''%'
     OR pg_get_functiondef(
       'public.grant_ai_addon_purchase(uuid,uuid,text)'::regprocedure
     ) NOT LIKE '%remaining = quantity%'
     OR pg_get_functiondef(
       'public.grant_ai_addon_purchase(uuid,uuid,text)'::regprocedure
     ) NOT LIKE '%RETURN FOUND%' THEN
    RAISE EXCEPTION
      'grant_ai_addon_purchase is missing idempotent pending→paid logic — migration 094 did not apply';
  END IF;
  IF pg_get_functiondef(
       'public.redeem_invitation(text)'::regprocedure
     ) NOT LIKE '%ai_addon_purchases%' THEN
    RAISE EXCEPTION
      'redeem_invitation is missing ai_addon_purchases in the data guard — migration 094 did not apply';
  END IF;

  -- Migration 110: AI pack term = 1 month from payment (no purchase-period
  -- tie for claim/release; grant starts expiry at payment time).
  IF NOT EXISTS (
    SELECT 1 FROM ai_addon_packs
    WHERE id = 'ai_conv_10'
      AND description = '10 conversaciones adicionales con IA, válidas por 1 mes desde la fecha de compra.'
  ) THEN
    RAISE EXCEPTION
      'ai_addon_packs ai_conv_10 description is missing the 1-month term — migration 110 did not apply';
  END IF;
  IF pg_get_functiondef(
       'public.grant_ai_addon_purchase(uuid,uuid,text)'::regprocedure
     ) NOT LIKE '%paid_at = now()%'
     OR pg_get_functiondef(
       'public.grant_ai_addon_purchase(uuid,uuid,text)'::regprocedure
     ) NOT LIKE '%expires_at = now() + interval ''1 month''%'
     OR pg_get_functiondef(
       'public.grant_ai_addon_purchase(uuid,uuid,text)'::regprocedure
     ) LIKE '%AND expires_at > now()%' THEN
    RAISE EXCEPTION
      'grant_ai_addon_purchase is missing paid_at + 1-month expiry semantics — migration 110 did not apply';
  END IF;
  IF pg_get_functiondef(
       'public.claim_ai_reply_quota(uuid,uuid)'::regprocedure
     ) NOT LIKE '%p.expires_at > now()%'
     OR pg_get_functiondef(
       'public.claim_ai_reply_quota(uuid,uuid)'::regprocedure
     ) NOT LIKE '%p.remaining > 0%'
     OR pg_get_functiondef(
       'public.claim_ai_reply_quota(uuid,uuid)'::regprocedure
     ) LIKE '%p.period = v_period%' THEN
    RAISE EXCEPTION
      'claim_ai_reply_quota still ties pack eligibility to purchase period or lacks expiry check — migration 110 did not apply';
  END IF;
  IF pg_get_functiondef(
       'public.release_ai_reply_quota(uuid,uuid,boolean)'::regprocedure
     ) NOT LIKE '%AND expires_at > now()%'
     OR pg_get_functiondef(
       'public.release_ai_reply_quota(uuid,uuid,boolean)'::regprocedure
     ) LIKE '%status = ''paid''%period = v_period%' THEN
    RAISE EXCEPTION
      'release_ai_reply_quota still ties pack refund to purchase period or lacks expiry check — migration 110 did not apply';
  END IF;

  -- 095: attribution/cost columns on ai_usage_log + legacy KB invalidation.
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'ai_usage_log'
      AND column_name IN (
        'source',
        'provider_used',
        'fallback_used',
        'cost_usd',
        'cost_cop',
        'usd_cop_rate'
      )
  ) <> 6 THEN
    RAISE EXCEPTION
      'ai_usage_log attribution/cost columns are missing — migration 095 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'ai_usage_log'
      AND column_name = 'fallback_used'
      AND is_nullable = 'NO'
      AND column_default LIKE '%false%'
  ) THEN
    RAISE EXCEPTION
      'ai_usage_log.fallback_used must be NOT NULL DEFAULT false — migration 095 did not apply';
  END IF;
  IF pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'ai_usage_log_source_check')
     ) NOT LIKE '%platform%'
     OR pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'ai_usage_log_source_check')
     ) NOT LIKE '%byok%' THEN
    RAISE EXCEPTION
      'ai_usage_log_source_check does not allow platform/byok — migration 095 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.ai_knowledge_documents
    WHERE embedding_model = 'qwen3-embedding'
       OR (
         embedding_dims = 4096
         AND embedding_model IS DISTINCT FROM 'text-embedding-3-small'
       )
  ) THEN
    RAISE EXCEPTION
      'legacy qwen3-embedding documents are still marked embedded — migration 095 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.ai_knowledge_chunks c
    JOIN public.ai_knowledge_documents d ON d.id = c.document_id
    WHERE c.embedding IS NOT NULL
      AND (
        d.embedding_model = 'qwen3-embedding'
        OR (
          d.embedding_dims = 4096
          AND d.embedding_model IS DISTINCT FROM 'text-embedding-3-small'
        )
      )
  ) THEN
    RAISE EXCEPTION
      'legacy qwen3-embedding chunks still have embeddings — migration 095 did not apply';
  END IF;

  -- 097: scheduling core schema, exclusion constraint, RLS/grants, RPCs.
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'btree_gist') THEN
    RAISE EXCEPTION 'extension btree_gist is missing — migration 097 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(ARRAY[
      'public.scheduling_settings',
      'public.scheduling_services',
      'public.scheduling_staff',
      'public.scheduling_service_staff',
      'public.scheduling_availability_rules',
      'public.scheduling_time_off',
      'public.appointments',
      'public.appointment_events',
      'public.appointment_reminders'
    ]) AS t(name)
    WHERE to_regclass(t.name) IS NULL
  ) THEN
    RAISE EXCEPTION 'a scheduling core table is missing — migration 097 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'appointments_no_overlap'
      AND conrelid = 'public.appointments'::regclass
  ) THEN
    RAISE EXCEPTION 'appointments_no_overlap constraint is missing — migration 097 did not apply';
  END IF;
  IF (
    SELECT lower(pg_get_constraintdef(oid))
    FROM pg_constraint
    WHERE conname = 'appointments_no_overlap'
      AND conrelid = 'public.appointments'::regclass
  ) NOT LIKE '%exclude using gist%'
    OR (
      SELECT lower(pg_get_constraintdef(oid))
      FROM pg_constraint
      WHERE conname = 'appointments_no_overlap'
        AND conrelid = 'public.appointments'::regclass
    ) NOT LIKE '%tstzrange(blocked_starts_at, blocked_ends_at%'
    OR (
      SELECT pg_get_constraintdef(oid)
      FROM pg_constraint
      WHERE conname = 'appointments_no_overlap'
        AND conrelid = 'public.appointments'::regclass
    ) NOT LIKE '%held%'
    OR (
      SELECT pg_get_constraintdef(oid)
      FROM pg_constraint
      WHERE conname = 'appointments_no_overlap'
        AND conrelid = 'public.appointments'::regclass
    ) NOT LIKE '%pending_payment%'
    OR (
      SELECT pg_get_constraintdef(oid)
      FROM pg_constraint
      WHERE conname = 'appointments_no_overlap'
        AND conrelid = 'public.appointments'::regclass
    ) NOT LIKE '%confirmed%' THEN
    RAISE EXCEPTION 'appointments_no_overlap does not match the expected gist/tstzrange predicate — migration 097 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'appointment_reminders_appointment_offset_key'
      AND conrelid = 'public.appointment_reminders'::regclass
  ) THEN
    RAISE EXCEPTION 'appointment_reminders unique(appointment, offset) is missing — migration 097 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'appointment_reminders_status_check'
      AND conrelid = 'public.appointment_reminders'::regclass
      AND pg_get_constraintdef(oid) ILIKE '%failed%'
  ) THEN
    RAISE EXCEPTION 'appointment_reminders status check lacks failed — migration 098 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(ARRAY[
      'public.uq_appointments_account_idempotency',
      'public.idx_appointments_account_staff_starts',
      'public.idx_appointments_holds_expiry',
      'public.uq_appointment_events_account_idempotency',
      'public.idx_appointment_events_calendar_outbox',
      'public.idx_appointment_reminders_drain'
    ]) AS i(name)
    WHERE to_regclass(i.name) IS NULL
  ) THEN
    RAISE EXCEPTION 'a scheduling core index is missing — migration 097 did not apply';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'scheduling_staff_same_account')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'scheduling_service_staff_same_account') THEN
    RAISE EXCEPTION 'scheduling same-account triggers are missing — migration 097 did not apply';
  END IF;

  DECLARE
    v_tbl text;
    v_catalog text[] := ARRAY[
      'scheduling_settings', 'scheduling_services', 'scheduling_staff',
      'scheduling_service_staff', 'scheduling_availability_rules', 'scheduling_time_off'
    ];
    v_tx text[] := ARRAY['appointments', 'appointment_events', 'appointment_reminders'];
    v_all text[] := v_catalog || v_tx;
    v_rpcs regprocedure[] := ARRAY[
      'public.scheduling_expire_stale_holds(uuid,uuid,timestamptz)'::regprocedure,
      'public.scheduling_create_hold(uuid,uuid,uuid,timestamptz,uuid,uuid,text,uuid,timestamptz)'::regprocedure,
      'public.scheduling_book_appointment(uuid,uuid,uuid,uuid,uuid,timestamptz,uuid,text,text,uuid,timestamptz)'::regprocedure,
      'public.scheduling_reschedule_appointment(uuid,uuid,uuid,timestamptz,text,uuid,uuid,timestamptz)'::regprocedure,
      'public.scheduling_cancel_appointment(uuid,uuid,text,uuid,text,uuid,timestamptz)'::regprocedure
    ];
  BEGIN
    FOREACH v_tbl IN ARRAY v_all LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = v_tbl AND c.relrowsecurity
      ) THEN
        RAISE EXCEPTION 'RLS is not enabled on % — migration 097 did not apply', v_tbl;
      END IF;
      IF has_table_privilege('anon', format('public.%I', v_tbl), 'SELECT')
         OR has_table_privilege('anon', format('public.%I', v_tbl), 'INSERT')
         OR has_table_privilege('anon', format('public.%I', v_tbl), 'UPDATE')
         OR has_table_privilege('anon', format('public.%I', v_tbl), 'DELETE') THEN
        RAISE EXCEPTION 'anon has privileges on % — migration 097 grants are wrong', v_tbl;
      END IF;
      IF NOT has_table_privilege('authenticated', format('public.%I', v_tbl), 'SELECT') THEN
        RAISE EXCEPTION 'authenticated cannot SELECT % — migration 097 grants are wrong', v_tbl;
      END IF;
      IF NOT has_table_privilege('service_role', format('public.%I', v_tbl), 'SELECT')
         OR NOT has_table_privilege('service_role', format('public.%I', v_tbl), 'INSERT')
         OR NOT has_table_privilege('service_role', format('public.%I', v_tbl), 'UPDATE')
         OR NOT has_table_privilege('service_role', format('public.%I', v_tbl), 'DELETE') THEN
        RAISE EXCEPTION 'service_role lacks privileges on % — migration 097 grants are wrong', v_tbl;
      END IF;
    END LOOP;

    FOREACH v_tbl IN ARRAY v_catalog LOOP
      IF has_table_privilege('authenticated', format('public.%I', v_tbl), 'INSERT') IS NOT TRUE
         OR has_table_privilege('authenticated', format('public.%I', v_tbl), 'UPDATE') IS NOT TRUE
         OR has_table_privilege('authenticated', format('public.%I', v_tbl), 'DELETE') IS NOT TRUE THEN
        RAISE EXCEPTION 'authenticated lacks catalog write grants on % — migration 097 did not apply', v_tbl;
      END IF;
      IF (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = v_tbl) <> 4 THEN
        RAISE EXCEPTION 'catalog table % does not have its 4 RLS policies — migration 097 did not apply', v_tbl;
      END IF;
    END LOOP;

    FOREACH v_tbl IN ARRAY v_tx LOOP
      IF has_table_privilege('authenticated', format('public.%I', v_tbl), 'INSERT')
         OR has_table_privilege('authenticated', format('public.%I', v_tbl), 'UPDATE')
         OR has_table_privilege('authenticated', format('public.%I', v_tbl), 'DELETE') THEN
        RAISE EXCEPTION 'authenticated can write % directly — migration 097 must keep writes service_role-only', v_tbl;
      END IF;
      IF EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = v_tbl
          AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
      ) THEN
        RAISE EXCEPTION '% has a client write policy — migration 097 must keep writes service_role-only', v_tbl;
      END IF;
    END LOOP;

    IF EXISTS (
      SELECT 1 FROM unnest(v_rpcs) AS f(fn)
      WHERE NOT (SELECT prosecdef FROM pg_proc WHERE oid = f.fn)
    ) THEN
      RAISE EXCEPTION 'a scheduling RPC is not SECURITY DEFINER — migration 097 did not apply';
    END IF;
    IF EXISTS (
      SELECT 1 FROM unnest(v_rpcs) AS f(fn)
      WHERE has_function_privilege('anon', f.fn, 'EXECUTE')
         OR has_function_privilege('authenticated', f.fn, 'EXECUTE')
         OR NOT has_function_privilege('service_role', f.fn, 'EXECUTE')
    ) THEN
      RAISE EXCEPTION 'scheduling RPC grants are wrong — only service_role may execute them';
    END IF;
    IF pg_get_functiondef('public.scheduling_create_hold(uuid,uuid,uuid,timestamptz,uuid,uuid,text,uuid,timestamptz)'::regprocedure)
         NOT LIKE '%slot_taken%'
       OR pg_get_functiondef('public.scheduling_book_appointment(uuid,uuid,uuid,uuid,uuid,timestamptz,uuid,text,text,uuid,timestamptz)'::regprocedure)
         NOT LIKE '%appointment_reminders%'
       OR pg_get_functiondef('public.scheduling_reschedule_appointment(uuid,uuid,uuid,timestamptz,text,uuid,uuid,timestamptz)'::regprocedure)
         NOT LIKE '%rescheduled%'
       OR pg_get_functiondef('public.scheduling_cancel_appointment(uuid,uuid,text,uuid,text,uuid,timestamptz)'::regprocedure)
         NOT LIKE '%already_cancelled%'
       OR pg_get_functiondef('public.scheduling_expire_stale_holds(uuid,uuid,timestamptz)'::regprocedure)
         NOT LIKE '%expired%'
       OR pg_get_functiondef('public.scheduling_expire_stale_holds(uuid,uuid,timestamptz)'::regprocedure)
         NOT LIKE '%appointment_reminders%' THEN
      RAISE EXCEPTION 'a scheduling RPC body is missing expected logic — migration 097/098 did not apply';
    END IF;
    IF EXISTS (
      SELECT 1 FROM unnest(ARRAY[
        'scheduling_settings', 'scheduling_services', 'scheduling_staff',
        'scheduling_service_staff', 'scheduling_availability_rules',
        'scheduling_time_off', 'appointments', 'appointment_events',
        'appointment_reminders', 'calendar_integrations', 'calendar_busy_blocks'
      ]) AS t(name)
      WHERE lower(pg_get_functiondef('public.redeem_invitation(text)'::regprocedure))
        NOT LIKE '%from ' || t.name || ' where account_id = v_old_account_id%'
    ) THEN
      RAISE EXCEPTION 'redeem_invitation data-guard is missing a scheduling/calendar table — migrations 097/099 did not apply';
    END IF;
  END;

  -- 099: Google Calendar integrations + busy blocks (S5).
  DECLARE
    v_cal_tbl text;
  BEGIN
    IF EXISTS (
      SELECT 1 FROM unnest(ARRAY[
        'public.calendar_integrations',
        'public.calendar_busy_blocks'
      ]) AS t(name)
      WHERE to_regclass(t.name) IS NULL
    ) THEN
      RAISE EXCEPTION 'a scheduling calendar table is missing — migration 099 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'calendar_integrations_account_staff_provider_key'
        AND conrelid = 'public.calendar_integrations'::regclass
    ) THEN
      RAISE EXCEPTION 'calendar_integrations unique(account, staff, provider) is missing — migration 099 did not apply';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'calendar_busy_blocks_integration_event_key'
        AND conrelid = 'public.calendar_busy_blocks'::regclass
    ) THEN
      RAISE EXCEPTION 'calendar_busy_blocks unique(integration, external_event) is missing — migration 099 did not apply';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.calendar_integrations'::regclass
        AND contype = 'c'
        AND pg_get_constraintdef(oid) ILIKE '%needs_reauth%'
        AND pg_get_constraintdef(oid) ILIKE '%revoked%'
        AND pg_get_constraintdef(oid) ILIKE '%error%'
    ) THEN
      RAISE EXCEPTION 'calendar_integrations status check is missing expected states — migration 099 did not apply';
    END IF;
    IF EXISTS (
      SELECT 1 FROM unnest(ARRAY[
        'public.idx_calendar_integrations_account_staff',
        'public.idx_calendar_integrations_watch_expiry',
        'public.idx_calendar_integrations_connected_sync',
        'public.idx_calendar_busy_blocks_account_starts',
        'public.idx_calendar_busy_blocks_integration_starts'
      ]) AS i(name)
      WHERE to_regclass(i.name) IS NULL
    ) THEN
      RAISE EXCEPTION 'a scheduling calendar index is missing — migration 099 did not apply';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'calendar_integrations_same_account')
       OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'calendar_busy_blocks_same_account') THEN
      RAISE EXCEPTION 'calendar same-account triggers are missing — migration 099 did not apply';
    END IF;

    FOREACH v_cal_tbl IN ARRAY ARRAY[
      'calendar_integrations', 'calendar_busy_blocks'
    ] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = v_cal_tbl AND c.relrowsecurity
      ) THEN
        RAISE EXCEPTION 'RLS is not enabled on % — migration 099 did not apply', v_cal_tbl;
      END IF;
      IF has_table_privilege('anon', format('public.%I', v_cal_tbl), 'SELECT')
         OR has_table_privilege('anon', format('public.%I', v_cal_tbl), 'INSERT')
         OR has_table_privilege('anon', format('public.%I', v_cal_tbl), 'UPDATE')
         OR has_table_privilege('anon', format('public.%I', v_cal_tbl), 'DELETE') THEN
        RAISE EXCEPTION 'anon has privileges on % — migration 099 grants are wrong', v_cal_tbl;
      END IF;
      IF has_table_privilege('authenticated', format('public.%I', v_cal_tbl), 'INSERT')
         OR has_table_privilege('authenticated', format('public.%I', v_cal_tbl), 'UPDATE')
         OR has_table_privilege('authenticated', format('public.%I', v_cal_tbl), 'DELETE') THEN
        RAISE EXCEPTION 'authenticated can write % directly — migration 099 must keep writes service_role-only', v_cal_tbl;
      END IF;
      IF EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = v_cal_tbl
          AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
      ) THEN
        RAISE EXCEPTION '% has a client write policy — migration 099 must keep writes service_role-only', v_cal_tbl;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = v_cal_tbl AND cmd = 'SELECT'
      ) THEN
        RAISE EXCEPTION '% is missing its member SELECT policy — migration 099 did not apply', v_cal_tbl;
      END IF;
      IF NOT has_table_privilege('service_role', format('public.%I', v_cal_tbl), 'SELECT')
         OR NOT has_table_privilege('service_role', format('public.%I', v_cal_tbl), 'INSERT')
         OR NOT has_table_privilege('service_role', format('public.%I', v_cal_tbl), 'UPDATE')
         OR NOT has_table_privilege('service_role', format('public.%I', v_cal_tbl), 'DELETE') THEN
        RAISE EXCEPTION 'service_role lacks privileges on % — migration 099 grants are wrong', v_cal_tbl;
      END IF;
    END LOOP;

    IF NOT has_column_privilege('authenticated', 'public.calendar_integrations', 'status', 'SELECT')
       OR NOT has_column_privilege('authenticated', 'public.calendar_integrations', 'staff_id', 'SELECT')
       OR NOT has_column_privilege('authenticated', 'public.calendar_busy_blocks', 'starts_at', 'SELECT') THEN
      RAISE EXCEPTION 'authenticated lacks safe column grants on calendar tables — migration 099 did not apply';
    END IF;
    IF has_column_privilege('authenticated', 'public.calendar_integrations', 'access_token_enc', 'SELECT')
       OR has_column_privilege('authenticated', 'public.calendar_integrations', 'refresh_token_enc', 'SELECT')
       OR has_column_privilege('authenticated', 'public.calendar_integrations', 'watch_token_hash', 'SELECT')
       OR has_column_privilege('authenticated', 'public.calendar_integrations', 'sync_token', 'SELECT') THEN
      RAISE EXCEPTION 'authenticated can read calendar secrets — migration 099 column grants are wrong';
    END IF;
    IF pg_get_functiondef('public.scheduling_staff_calendar_blocked(uuid,uuid,timestamptz)'::regprocedure)
         NOT LIKE '%calendar_integrations%'
       OR pg_get_functiondef('public.scheduling_busy_block_conflict(uuid,uuid,timestamptz,timestamptz)'::regprocedure)
         NOT LIKE '%calendar_busy_blocks%' THEN
      RAISE EXCEPTION 'calendar fail-closed helper functions lost their table references';
    END IF;
  END;

  -- 100: deposit configuration, appointment deposit fields, ledger link.
  DECLARE
    v_col record;
    v_dep_checks int;
  BEGIN
    IF EXISTS (
      SELECT 1 FROM unnest(ARRAY[
        'scheduling_settings.deposit_hold_minutes',
        'scheduling_services.deposit_required',
        'scheduling_services.deposit_type',
        'scheduling_services.deposit_value',
        'appointments.deposit_amount_cents',
        'appointments.deposit_payment_link_id',
        'appointments.deposit_paid_at',
        'payment_links.appointment_id'
      ]) AS c(col)
      WHERE NOT EXISTS (
        SELECT 1 FROM information_schema.columns ic
        WHERE ic.table_schema = 'public'
          AND ic.table_name = split_part(c.col, '.', 1)
          AND ic.column_name = split_part(c.col, '.', 2)
      )
    ) THEN
      RAISE EXCEPTION 'a scheduling deposit column is missing — migration 100 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'scheduling_settings_deposit_hold_minutes_check'
        AND conrelid = 'public.scheduling_settings'::regclass
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'scheduling_services_deposit_config_check'
        AND conrelid = 'public.scheduling_services'::regclass
        AND pg_get_constraintdef(oid) ILIKE '%percent%'
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'appointments_deposit_amount_positive_check'
        AND conrelid = 'public.appointments'::regclass
    ) THEN
      RAISE EXCEPTION 'a scheduling deposit CHECK constraint is missing — migration 100 did not apply';
    END IF;

    IF to_regclass('public.idx_payment_links_account_appointment') IS NULL THEN
      RAISE EXCEPTION 'idx_payment_links_account_appointment is missing — migration 100 did not apply';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'appointments_deposit_link_same_account')
       OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'payment_links_appointment_same_account') THEN
      RAISE EXCEPTION 'scheduling deposit same-account triggers are missing — migration 100 did not apply';
    END IF;

    IF pg_get_functiondef('public.scheduling_book_appointment(uuid,uuid,uuid,uuid,uuid,timestamptz,uuid,text,text,uuid,timestamptz)'::regprocedure)
         NOT LIKE '%pending_payment%'
       OR pg_get_functiondef('public.scheduling_book_appointment(uuid,uuid,uuid,uuid,uuid,timestamptz,uuid,text,text,uuid,timestamptz)'::regprocedure)
         NOT LIKE '%deposit_amount_cents%'
       OR pg_get_functiondef('public.scheduling_book_appointment(uuid,uuid,uuid,uuid,uuid,timestamptz,uuid,text,text,uuid,timestamptz)'::regprocedure)
         NOT LIKE '%deposit_unavailable%'
       OR pg_get_functiondef('public.scheduling_expire_stale_holds(uuid,uuid,timestamptz)'::regprocedure)
         NOT LIKE '%deposit_timeout%' THEN
      RAISE EXCEPTION 'scheduling deposit RPC logic is missing — migration 100 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'notifications_type_check'
        AND conrelid = 'public.notifications'::regclass
        AND pg_get_constraintdef(oid) ILIKE '%scheduling_deposit_paid%'
        AND pg_get_constraintdef(oid) ILIKE '%scheduling_deposit_late%'
    ) THEN
      RAISE EXCEPTION 'notifications type check lacks scheduling deposit types — migration 100 did not apply';
    END IF;
  END;

  -- 101: parser module core (documents, lines, exports, bucket, queue RPCs).
  DECLARE
    v_parser_tbl text;
  BEGIN
    IF EXISTS (
      SELECT 1 FROM unnest(ARRAY[
        'public.parser_documents',
        'public.parser_document_lines',
        'public.parser_exports'
      ]) AS t(name)
      WHERE to_regclass(t.name) IS NULL
    ) THEN
      RAISE EXCEPTION 'a parser table is missing — migration 101 did not apply';
    END IF;

    FOREACH v_parser_tbl IN ARRAY ARRAY[
      'parser_documents', 'parser_document_lines', 'parser_exports'
    ] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = v_parser_tbl AND c.relrowsecurity
      ) THEN
        RAISE EXCEPTION 'RLS is not enabled on % — migration 101 did not apply', v_parser_tbl;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = v_parser_tbl AND cmd = 'SELECT'
          AND qual ILIKE '%is_account_member(account_id)%'
      ) THEN
        RAISE EXCEPTION '% is missing its member SELECT policy — migration 101 did not apply', v_parser_tbl;
      END IF;
      IF EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = v_parser_tbl
          AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
      ) THEN
        RAISE EXCEPTION '% has a client write policy — migration 101 must keep writes service_role-only', v_parser_tbl;
      END IF;
      IF has_table_privilege('anon', format('public.%I', v_parser_tbl), 'SELECT')
         OR has_table_privilege('anon', format('public.%I', v_parser_tbl), 'INSERT')
         OR has_table_privilege('anon', format('public.%I', v_parser_tbl), 'UPDATE')
         OR has_table_privilege('anon', format('public.%I', v_parser_tbl), 'DELETE') THEN
        RAISE EXCEPTION 'anon has privileges on % — migration 101 grants are wrong', v_parser_tbl;
      END IF;
      IF NOT has_table_privilege('authenticated', format('public.%I', v_parser_tbl), 'SELECT') THEN
        RAISE EXCEPTION 'authenticated lacks SELECT on % — migration 101 grants are wrong', v_parser_tbl;
      END IF;
      IF has_table_privilege('authenticated', format('public.%I', v_parser_tbl), 'INSERT')
         OR has_table_privilege('authenticated', format('public.%I', v_parser_tbl), 'UPDATE')
         OR has_table_privilege('authenticated', format('public.%I', v_parser_tbl), 'DELETE') THEN
        RAISE EXCEPTION 'authenticated can write % directly — migration 101 must keep writes service_role-only', v_parser_tbl;
      END IF;
      IF NOT has_table_privilege('service_role', format('public.%I', v_parser_tbl), 'SELECT')
         OR NOT has_table_privilege('service_role', format('public.%I', v_parser_tbl), 'INSERT')
         OR NOT has_table_privilege('service_role', format('public.%I', v_parser_tbl), 'UPDATE')
         OR NOT has_table_privilege('service_role', format('public.%I', v_parser_tbl), 'DELETE') THEN
        RAISE EXCEPTION 'service_role lacks privileges on % — migration 101 grants are wrong', v_parser_tbl;
      END IF;
    END LOOP;

    IF EXISTS (
      SELECT 1 FROM unnest(ARRAY[
        'public.idx_parser_documents_account_created',
        'public.idx_parser_documents_account_status',
        'public.idx_parser_documents_queue',
        'public.uq_parser_documents_account_cufe',
        'public.uq_parser_documents_account_message',
        'public.idx_parser_documents_account_sha256',
        'public.idx_parser_document_lines_account_doc',
        'public.idx_parser_exports_account_created'
      ]) AS i(name)
      WHERE to_regclass(i.name) IS NULL
    ) THEN
      RAISE EXCEPTION 'a parser index is missing — migration 101 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'set_updated_at'
        AND tgrelid = 'public.parser_documents'::regclass
    ) THEN
      RAISE EXCEPTION 'parser_documents updated_at trigger is missing — migration 101 did not apply';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'parser_document_lines_same_account'
        AND tgrelid = 'public.parser_document_lines'::regclass
    ) THEN
      RAISE EXCEPTION 'parser_document_lines same-account trigger is missing — migration 101 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM storage.buckets
      WHERE id = 'parser-documents' AND public = FALSE
        AND file_size_limit = 20971520
        AND allowed_mime_types @> ARRAY[
          'application/xml', 'text/xml', 'application/zip',
          'application/x-zip-compressed', 'application/pdf',
          'image/jpeg', 'image/png', 'image/webp', 'text/csv',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        ]::text[]
    ) THEN
      RAISE EXCEPTION 'parser-documents private bucket is missing or misconfigured — migration 101 did not apply';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'storage' AND tablename = 'objects'
        AND (coalesce(qual, '') ILIKE '%parser-documents%'
          OR coalesce(with_check, '') ILIKE '%parser-documents%')
        AND roles && ARRAY['public', 'anon', 'authenticated']::name[]
    ) THEN
      RAISE EXCEPTION 'storage.objects has a client policy for parser-documents — migration 101 must keep it service-role only';
    END IF;

    IF to_regprocedure('public.parser_claim_document(text,integer)') IS NULL THEN
      RAISE EXCEPTION 'parser_claim_document(text,integer) is missing — migration 101 did not apply';
    END IF;
    IF to_regprocedure('public.parser_reap_expired_leases(integer)') IS NULL THEN
      RAISE EXCEPTION 'parser_reap_expired_leases(integer) is missing — migration 101 did not apply';
    END IF;
    IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.parser_claim_document(text,integer)'::regprocedure)
       OR NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.parser_reap_expired_leases(integer)'::regprocedure) THEN
      RAISE EXCEPTION 'a parser queue RPC is not SECURITY DEFINER — migration 101 did not apply';
    END IF;
    IF has_function_privilege('anon', 'public.parser_claim_document(text,integer)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.parser_claim_document(text,integer)', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.parser_claim_document(text,integer)', 'EXECUTE')
       OR has_function_privilege('anon', 'public.parser_reap_expired_leases(integer)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.parser_reap_expired_leases(integer)', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.parser_reap_expired_leases(integer)', 'EXECUTE') THEN
      RAISE EXCEPTION 'parser queue RPC grants are wrong — only service_role may execute them';
    END IF;
    IF pg_get_functiondef('public.parser_claim_document(text,integer)'::regprocedure) NOT ILIKE '%skip locked%'
       OR pg_get_functiondef('public.parser_claim_document(text,integer)'::regprocedure) NOT ILIKE '%lease_until%'
       OR pg_get_functiondef('public.parser_reap_expired_leases(integer)'::regprocedure) NOT ILIKE '%lease_expired%' THEN
      RAISE EXCEPTION 'parser queue RPC bodies lost expected logic — migration 101 did not apply';
    END IF;

    IF EXISTS (
      SELECT 1 FROM unnest(ARRAY[
        'parser_documents', 'parser_document_lines', 'parser_exports'
      ]) AS t(name)
      WHERE lower(pg_get_functiondef('public.redeem_invitation(text)'::regprocedure))
        NOT LIKE '%from ' || t.name || ' where account_id = v_old_account_id%'
    ) THEN
      RAISE EXCEPTION 'redeem_invitation data-guard is missing a parser table — migration 101 did not apply';
    END IF;
  END;

  -- 102: dian invoicing core (6 tables, RLS/column grants, bucket, RPCs, metering).
  DECLARE
    v_dian_tbl text;
    v_dian_secret text;
  BEGIN
    IF EXISTS (
      SELECT 1 FROM unnest(ARRAY[
        'public.dian_configs',
        'public.dian_contact_profiles',
        'public.dian_invoices',
        'public.dian_invoice_items',
        'public.dian_events',
        'public.dian_outbox'
      ]) AS t(name)
      WHERE to_regclass(t.name) IS NULL
    ) THEN
      RAISE EXCEPTION 'a dian table is missing — migration 102 did not apply';
    END IF;

    FOREACH v_dian_tbl IN ARRAY ARRAY[
      'dian_configs', 'dian_contact_profiles', 'dian_invoices',
      'dian_invoice_items', 'dian_events', 'dian_outbox'
    ] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = v_dian_tbl AND c.relrowsecurity
      ) THEN
        RAISE EXCEPTION 'RLS is not enabled on % — migration 102 did not apply', v_dian_tbl;
      END IF;
      IF EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = v_dian_tbl
          AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
      ) THEN
        RAISE EXCEPTION '% has a client write policy — migration 102 must keep writes service_role-only', v_dian_tbl;
      END IF;
      IF has_table_privilege('anon', format('public.%I', v_dian_tbl), 'SELECT')
         OR has_table_privilege('anon', format('public.%I', v_dian_tbl), 'INSERT')
         OR has_table_privilege('anon', format('public.%I', v_dian_tbl), 'UPDATE')
         OR has_table_privilege('anon', format('public.%I', v_dian_tbl), 'DELETE') THEN
        RAISE EXCEPTION 'anon has privileges on % — migration 102 grants are wrong', v_dian_tbl;
      END IF;
      IF has_table_privilege('authenticated', format('public.%I', v_dian_tbl), 'INSERT')
         OR has_table_privilege('authenticated', format('public.%I', v_dian_tbl), 'UPDATE')
         OR has_table_privilege('authenticated', format('public.%I', v_dian_tbl), 'DELETE') THEN
        RAISE EXCEPTION 'authenticated can write % directly — migration 102 must keep writes service_role-only', v_dian_tbl;
      END IF;
      IF NOT has_table_privilege('service_role', format('public.%I', v_dian_tbl), 'SELECT')
         OR NOT has_table_privilege('service_role', format('public.%I', v_dian_tbl), 'INSERT')
         OR NOT has_table_privilege('service_role', format('public.%I', v_dian_tbl), 'UPDATE')
         OR NOT has_table_privilege('service_role', format('public.%I', v_dian_tbl), 'DELETE') THEN
        RAISE EXCEPTION 'service_role lacks privileges on % — migration 102 grants are wrong', v_dian_tbl;
      END IF;
    END LOOP;

    FOREACH v_dian_tbl IN ARRAY ARRAY[
      'dian_contact_profiles', 'dian_invoices', 'dian_invoice_items', 'dian_events'
    ] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = v_dian_tbl AND cmd = 'SELECT'
          AND qual ILIKE '%is_account_member(account_id)%'
      ) THEN
        RAISE EXCEPTION '% is missing its member SELECT policy — migration 102 did not apply', v_dian_tbl;
      END IF;
      IF NOT has_table_privilege('authenticated', format('public.%I', v_dian_tbl), 'SELECT') THEN
        RAISE EXCEPTION 'authenticated lacks SELECT on % — migration 102 grants are wrong', v_dian_tbl;
      END IF;
    END LOOP;

    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'dian_configs' AND cmd = 'SELECT'
        AND qual ILIKE '%is_account_member(account_id)%'
    ) THEN
      RAISE EXCEPTION 'dian_configs is missing its member SELECT policy — migration 102 did not apply';
    END IF;
    IF NOT has_column_privilege('authenticated', 'public.dian_configs', 'id', 'SELECT')
       OR NOT has_column_privilege('authenticated', 'public.dian_configs', 'status', 'SELECT')
       OR NOT has_column_privilege('authenticated', 'public.dian_configs', 'nit', 'SELECT') THEN
      RAISE EXCEPTION 'authenticated lacks safe-column SELECT on dian_configs — migration 102 grants are wrong';
    END IF;
    FOREACH v_dian_secret IN ARRAY ARRAY[
      'provider_token_enc', 'provider_webhook_secret_enc', 'software_pin_enc',
      'certificate_enc', 'certificate_password_enc'
    ] LOOP
      IF has_column_privilege('authenticated', 'public.dian_configs', v_dian_secret, 'SELECT') THEN
        RAISE EXCEPTION 'authenticated can read dian_configs.% — migration 102 column grants are wrong', v_dian_secret;
      END IF;
    END LOOP;

    IF has_table_privilege('authenticated', 'public.dian_outbox', 'SELECT') THEN
      RAISE EXCEPTION 'authenticated can read dian_outbox — migration 102 must keep it service_role-only';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'dian_outbox'
    ) THEN
      RAISE EXCEPTION 'dian_outbox has policies — migration 102 must keep it service_role-only';
    END IF;

    IF EXISTS (
      SELECT 1 FROM unnest(ARRAY[
        'public.idx_dian_configs_provider_ref',
        'public.uq_dian_configs_provider_ref',
        'public.idx_dian_contact_profiles_account',
        'public.uq_dian_invoices_account_idempotency',
        'public.uq_dian_invoices_account_number',
        'public.uq_dian_invoices_provider_doc',
        'public.idx_dian_invoices_account_created',
        'public.idx_dian_invoices_account_status',
        'public.idx_dian_invoices_account_contact',
        'public.idx_dian_invoices_referred',
        'public.idx_dian_invoices_pending',
        'public.idx_dian_invoice_items_account_invoice',
        'public.uq_dian_events_provider_event',
        'public.idx_dian_events_invoice',
        'public.idx_dian_events_unprocessed',
        'public.uq_dian_outbox_dedupe',
        'public.idx_dian_outbox_queue',
        'public.idx_dian_outbox_account_invoice_status'
      ]) AS i(name)
      WHERE to_regclass(i.name) IS NULL
    ) THEN
      RAISE EXCEPTION 'a dian index is missing — migration 102 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'set_updated_at' AND tgrelid = 'public.dian_configs'::regclass
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'set_updated_at' AND tgrelid = 'public.dian_contact_profiles'::regclass
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'set_updated_at' AND tgrelid = 'public.dian_invoices'::regclass
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'set_updated_at' AND tgrelid = 'public.dian_outbox'::regclass
    ) THEN
      RAISE EXCEPTION 'a dian updated_at trigger is missing — migration 102 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'dian_contact_profiles_same_account'
        AND tgrelid = 'public.dian_contact_profiles'::regclass
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'dian_invoice_items_same_account'
        AND tgrelid = 'public.dian_invoice_items'::regclass
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'dian_events_same_account'
        AND tgrelid = 'public.dian_events'::regclass
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'dian_outbox_same_account'
        AND tgrelid = 'public.dian_outbox'::regclass
    ) THEN
      RAISE EXCEPTION 'a dian same-account trigger is missing — migration 102 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'dian_invoices_meter_accepted'
        AND tgrelid = 'public.dian_invoices'::regclass
    ) THEN
      RAISE EXCEPTION 'dian accepted-invoice metering trigger is missing — migration 102 did not apply';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.dian_invoices'::regclass
        AND conname = 'dian_invoices_total_check'
    ) THEN
      RAISE EXCEPTION 'dian_invoices arithmetic CHECK is missing — migration 102 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM storage.buckets
      WHERE id = 'dian-documents' AND public = FALSE
        AND file_size_limit = 10485760
        AND allowed_mime_types @> ARRAY[
          'application/xml', 'text/xml', 'application/pdf'
        ]::text[]
    ) THEN
      RAISE EXCEPTION 'dian-documents private bucket is missing or misconfigured — migration 102 did not apply';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'storage' AND tablename = 'objects'
        AND (coalesce(qual, '') ILIKE '%dian-documents%'
          OR coalesce(with_check, '') ILIKE '%dian-documents%')
        AND roles && ARRAY['public', 'anon', 'authenticated']::name[]
    ) THEN
      RAISE EXCEPTION 'storage.objects has a client policy for dian-documents — migration 102 must keep it service-role only';
    END IF;

    IF to_regprocedure('public.dian_claim_outbox_job(text,integer)') IS NULL
       OR to_regprocedure('public.dian_reap_expired_outbox(integer)') IS NULL
       OR to_regprocedure('public.dian_confirm_invoice(uuid,uuid,uuid,text,text)') IS NULL THEN
      RAISE EXCEPTION 'a dian RPC is missing — migration 102 did not apply';
    END IF;
    IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.dian_claim_outbox_job(text,integer)'::regprocedure)
       OR NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.dian_reap_expired_outbox(integer)'::regprocedure)
       OR NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.dian_confirm_invoice(uuid,uuid,uuid,text,text)'::regprocedure) THEN
      RAISE EXCEPTION 'a dian RPC is not SECURITY DEFINER — migration 102 did not apply';
    END IF;
    IF has_function_privilege('anon', 'public.dian_claim_outbox_job(text,integer)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.dian_claim_outbox_job(text,integer)', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.dian_claim_outbox_job(text,integer)', 'EXECUTE')
       OR has_function_privilege('anon', 'public.dian_reap_expired_outbox(integer)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.dian_reap_expired_outbox(integer)', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.dian_reap_expired_outbox(integer)', 'EXECUTE')
       OR has_function_privilege('anon', 'public.dian_confirm_invoice(uuid,uuid,uuid,text,text)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.dian_confirm_invoice(uuid,uuid,uuid,text,text)', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.dian_confirm_invoice(uuid,uuid,uuid,text,text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'dian RPC grants are wrong — only service_role may execute them';
    END IF;
    IF pg_get_functiondef('public.dian_claim_outbox_job(text,integer)'::regprocedure) NOT ILIKE '%skip locked%'
       OR pg_get_functiondef('public.dian_claim_outbox_job(text,integer)'::regprocedure) NOT ILIKE '%lease_until%'
       OR pg_get_functiondef('public.dian_reap_expired_outbox(integer)'::regprocedure) NOT ILIKE '%lease_expired%'
       OR pg_get_functiondef('public.dian_confirm_invoice(uuid,uuid,uuid,text,text)'::regprocedure) NOT ILIKE '%issue:%' THEN
      RAISE EXCEPTION 'dian RPC bodies lost expected logic — migration 102 did not apply';
    END IF;

    IF EXISTS (
      SELECT 1 FROM unnest(ARRAY[
        'dian_configs', 'dian_contact_profiles', 'dian_invoices',
        'dian_invoice_items', 'dian_events', 'dian_outbox'
      ]) AS t(name)
      WHERE lower(pg_get_functiondef('public.redeem_invitation(text)'::regprocedure))
        NOT LIKE '%from ' || t.name || ' where account_id = v_old_account_id%'
    ) THEN
      RAISE EXCEPTION 'redeem_invitation data-guard is missing a dian table — migration 102 did not apply';
    END IF;
  END;

  -- 103: DIAN notification types (expand-only CHECK update).
  DECLARE
    v_dian_notif_type text;
  BEGIN
    FOREACH v_dian_notif_type IN ARRAY ARRAY[
      'dian_invoice_accepted', 'dian_invoice_rejected',
      'dian_invoice_failed', 'dian_invoice_uncertain'
    ] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'notifications_type_check'
          AND conrelid = 'public.notifications'::regclass
          AND pg_get_constraintdef(oid) ILIKE '%''' || v_dian_notif_type || '''%'
      ) THEN
        RAISE EXCEPTION 'notifications type check lacks % — migration 103 did not apply', v_dian_notif_type;
      END IF;
    END LOOP;
  END;

  -- 104: CRM qualification upgrades (structured fields + history).
  DECLARE
    v_crm_index text;
  BEGIN
    IF (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'deals'
        AND column_name IN ('lead_score', 'lead_temperature', 'ai_qualified_at')
    ) <> 3 THEN
      RAISE EXCEPTION 'deals qualification columns are missing — migration 104 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'deals_lead_score_range_check'
        AND conrelid = 'public.deals'::regclass
        AND pg_get_constraintdef(oid) ILIKE '%lead_score%'
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'deals_lead_temperature_check'
        AND conrelid = 'public.deals'::regclass
        AND pg_get_constraintdef(oid) ILIKE '%lead_caliente%'
    ) THEN
      RAISE EXCEPTION 'deals qualification CHECK constraints are missing — migration 104 did not apply';
    END IF;

    IF (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND (
        (table_name = 'pipelines' AND column_name = 'seed_key') OR
        (table_name = 'pipeline_stages' AND column_name = 'seed_key')
      )
    ) <> 2 THEN
      RAISE EXCEPTION 'default pipeline seed keys are missing — migration 104 did not apply';
    END IF;

    IF to_regclass('public.lead_qualifications') IS NULL THEN
      RAISE EXCEPTION 'lead_qualifications table is missing — migration 104 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'lead_qualifications' AND c.relrowsecurity
    ) THEN
      RAISE EXCEPTION 'RLS is not enabled on lead_qualifications — migration 104 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'lead_qualifications'
        AND cmd = 'SELECT' AND qual ILIKE '%is_account_member(account_id)%'
    ) THEN
      RAISE EXCEPTION 'lead_qualifications is missing its member SELECT policy — migration 104 did not apply';
    END IF;

    IF EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'lead_qualifications'
        AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
    ) THEN
      RAISE EXCEPTION 'lead_qualifications has a client write policy — migration 104 must keep writes service_role-only';
    END IF;

    IF has_table_privilege('anon', 'public.lead_qualifications', 'SELECT')
       OR has_table_privilege('anon', 'public.lead_qualifications', 'INSERT')
       OR has_table_privilege('anon', 'public.lead_qualifications', 'UPDATE')
       OR has_table_privilege('anon', 'public.lead_qualifications', 'DELETE') THEN
      RAISE EXCEPTION 'anon has privileges on lead_qualifications — migration 104 grants are wrong';
    END IF;
    IF NOT has_table_privilege('authenticated', 'public.lead_qualifications', 'SELECT')
       OR has_table_privilege('authenticated', 'public.lead_qualifications', 'INSERT')
       OR has_table_privilege('authenticated', 'public.lead_qualifications', 'UPDATE')
       OR has_table_privilege('authenticated', 'public.lead_qualifications', 'DELETE') THEN
      RAISE EXCEPTION 'authenticated privileges on lead_qualifications are wrong — migration 104 grants are wrong';
    END IF;
    IF NOT has_table_privilege('service_role', 'public.lead_qualifications', 'SELECT')
       OR NOT has_table_privilege('service_role', 'public.lead_qualifications', 'INSERT')
       OR NOT has_table_privilege('service_role', 'public.lead_qualifications', 'UPDATE')
       OR NOT has_table_privilege('service_role', 'public.lead_qualifications', 'DELETE') THEN
      RAISE EXCEPTION 'service_role lacks privileges on lead_qualifications — migration 104 grants are wrong';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'lead_qualifications_same_account'
        AND tgrelid = 'public.lead_qualifications'::regclass
    ) THEN
      RAISE EXCEPTION 'lead_qualifications same-account trigger is missing — migration 104 did not apply';
    END IF;

    FOREACH v_crm_index IN ARRAY ARRAY[
      'idx_deals_account_lead_temperature',
      'idx_lead_qualifications_account_contact_created',
      'idx_lead_qualifications_account_created',
      'idx_lead_qualifications_deal',
      'uq_pipelines_account_seed_key',
      'uq_pipeline_stages_seed_key'
    ] LOOP
      IF to_regclass('public.' || v_crm_index) IS NULL THEN
        RAISE EXCEPTION 'crm qualification index % is missing — migration 104 did not apply', v_crm_index;
      END IF;
    END LOOP;

    IF lower(pg_get_functiondef('public.redeem_invitation(text)'::regprocedure))
      NOT LIKE '%from lead_qualifications where account_id = v_old_account_id%' THEN
      RAISE EXCEPTION 'redeem_invitation data-guard is missing lead_qualifications — migration 104 did not apply';
    END IF;
  END;

  -- 105: collections hardening (link lifecycle columns + late-payment notification type).
  DECLARE
    v_collections_index text;
  BEGIN
    IF (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'payment_links'
        AND column_name IN ('expires_at', 'cancelled_at')
    ) <> 2 THEN
      RAISE EXCEPTION 'payment_links lifecycle columns are missing — migration 105 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'payment_links'
        AND column_name = 'expires_at'
        AND column_default ILIKE '%30 days%'
    ) THEN
      RAISE EXCEPTION 'payment_links.expires_at default is missing — migration 105 did not apply';
    END IF;

    FOREACH v_collections_index IN ARRAY ARRAY[
      'idx_payment_links_account_status_expires',
      'idx_payment_links_deal_status'
    ] LOOP
      IF to_regclass('public.' || v_collections_index) IS NULL THEN
        RAISE EXCEPTION 'collections index % is missing — migration 105 did not apply', v_collections_index;
      END IF;
    END LOOP;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'notifications_type_check'
        AND conrelid = 'public.notifications'::regclass
        AND pg_get_constraintdef(oid) ILIKE '%payment_link_late_paid%'
    ) THEN
      RAISE EXCEPTION 'notifications type check lacks payment_link_late_paid — migration 105 did not apply';
    END IF;
  END;

  -- 106: pricing Free + Business hybrid + BYOK only Business.
  DECLARE
  BEGIN
    IF (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'plans'
        AND column_name IN (
          'is_free', 'allow_byok', 'allow_ai_packs', 'trial_days',
          'included_seats', 'extra_seat_price_cop_monthly',
          'extra_seat_price_cop_yearly'
        )
    ) <> 7 THEN
      RAISE EXCEPTION 'plans pricing columns are missing — migration 106 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'billing_invoices'
        AND column_name = 'plan_id'
        AND data_type = 'text'
        AND is_nullable = 'YES'
    ) THEN
      RAISE EXCEPTION 'billing_invoices.plan_id is missing — migration 106 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM plans
      WHERE id = 'free'
        AND name = 'Free'
        AND price_cop_monthly = 0
        AND price_cop_yearly = 0
        AND modules = ARRAY['crm_ai']
        AND max_agents = 1
        AND max_conversations_mo = 50
        AND max_broadcasts_mo = 0
        AND is_active = true
        AND sort_order = 0
        AND is_free = true
        AND allow_byok = false
        AND allow_ai_packs = false
        AND trial_days = 0
        AND included_seats = 1
        AND extra_seat_price_cop_monthly IS NULL
        AND extra_seat_price_cop_yearly IS NULL
        AND ai_conversations_mo = 5
        AND ai_messages_mo IS NULL
        AND ai_max_per_conversation = 10
    ) THEN
      RAISE EXCEPTION 'free plan seed is wrong — migration 106 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM plans
      WHERE id = 'starter'
        AND price_cop_monthly = 90000
        AND price_cop_yearly = 990000
        AND modules = ARRAY['crm_ai','collections']
        AND max_agents = 2
        AND max_conversations_mo = 200
        AND max_broadcasts_mo = 0
        AND is_free = false
        AND allow_byok = false
        AND allow_ai_packs = true
        AND trial_days = 15
        AND included_seats = 2
        AND extra_seat_price_cop_monthly IS NULL
        AND extra_seat_price_cop_yearly IS NULL
        AND ai_conversations_mo = 30
        AND ai_messages_mo IS NULL
        AND ai_max_per_conversation = 10
    ) THEN
      RAISE EXCEPTION 'starter plan seed is wrong — migration 106 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM plans
      WHERE id = 'pro'
        AND price_cop_monthly = 150000
        AND price_cop_yearly = 1650000
        AND modules = ARRAY['crm_ai','collections','scheduling','broadcasts']
        AND max_agents = 5
        AND max_conversations_mo = 500
        AND max_broadcasts_mo = 20
        AND is_free = false
        AND allow_byok = false
        AND allow_ai_packs = true
        AND trial_days = 20
        AND included_seats = 5
        AND extra_seat_price_cop_monthly IS NULL
        AND extra_seat_price_cop_yearly IS NULL
        AND ai_conversations_mo = 100
        AND ai_messages_mo IS NULL
        AND ai_max_per_conversation = 10
    ) THEN
      RAISE EXCEPTION 'pro plan seed is wrong — migration 106 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM plans
      WHERE id = 'business'
        AND price_cop_monthly = 249000
        AND price_cop_yearly = 2739000
        AND modules = ARRAY['crm_ai','collections','scheduling','dian','parser','broadcasts']
        AND max_agents IS NULL
        AND max_conversations_mo IS NULL
        AND max_broadcasts_mo IS NULL
        AND is_free = false
        AND allow_byok = true
        AND allow_ai_packs = false
        AND trial_days = 20
        AND included_seats = 2
        AND extra_seat_price_cop_monthly = 69000
        AND extra_seat_price_cop_yearly = 759000
        AND ai_conversations_mo IS NULL
        AND ai_messages_mo = 10000
        AND ai_max_per_conversation = 10
    ) THEN
      RAISE EXCEPTION 'business plan seed is wrong — migration 106 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM information_schema.routines
      WHERE routine_schema = 'public'
        AND routine_name = 'account_allows_byok'
        AND security_type = 'DEFINER'
    ) THEN
      RAISE EXCEPTION 'account_allows_byok is missing — migration 106 did not apply';
    END IF;

    IF has_function_privilege('anon', 'public.account_allows_byok(uuid)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.account_allows_byok(uuid)', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.account_allows_byok(uuid)', 'EXECUTE') THEN
      RAISE EXCEPTION 'account_allows_byok grants are wrong — migration 106 did not apply';
    END IF;

    IF has_function_privilege('anon', 'public.start_trial(uuid,text)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.start_trial(uuid,text)', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.start_trial(uuid,text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'start_trial grants are wrong — migration 106 did not apply';
    END IF;

    IF pg_get_functiondef('public.start_trial(uuid,text)'::regprocedure) NOT ILIKE '%v_is_free%'
       OR pg_get_functiondef('public.start_trial(uuid,text)'::regprocedure) NOT ILIKE '%trial_days%' THEN
      RAISE EXCEPTION 'start_trial does not handle free plans/trial_days — migration 106 did not apply';
    END IF;

    -- Seat management (migration 107).
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'subscriptions' AND column_name = 'seats'
    ) OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'subscriptions' AND column_name = 'pending_plan_id'
    ) OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'subscriptions' AND column_name = 'pending_plan_at'
    ) OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'checkout_sessions' AND column_name = 'seats'
    ) OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'billing_invoices' AND column_name = 'seats'
    ) THEN
      RAISE EXCEPTION 'seat columns are missing — migration 107 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'subscriptions_seats_check'
        AND conrelid = 'public.subscriptions'::regclass
    ) THEN
      RAISE EXCEPTION 'subscriptions_seats_check is missing — migration 107 did not apply';
    END IF;

    IF (
      SELECT COUNT(*) FROM information_schema.routines
      WHERE routine_schema = 'public'
        AND routine_name IN (
          'account_seat_limit', 'account_seat_state',
          'create_account_invitation', 'set_business_seats',
          'schedule_free_downgrade', 'cancel_pending_free_downgrade',
          'apply_scheduled_downgrade'
        )
        AND security_type = 'DEFINER'
    ) <> 7 THEN
      RAISE EXCEPTION 'seat RPCs are missing — migration 107 did not apply';
    END IF;

    IF pg_get_functiondef('public.redeem_invitation(text)'::regprocedure) NOT ILIKE '%seat_limit_reached%'
       OR pg_get_functiondef('public.redeem_invitation(text)'::regprocedure) NOT ILIKE '%lead_qualifications%' THEN
      RAISE EXCEPTION 'redeem_invitation lacks seat revalidation/data-guard — migration 107 did not apply';
    END IF;

    IF pg_get_functiondef('public.account_seat_limit(uuid)'::regprocedure) NOT ILIKE '%max_agents%'
       OR pg_get_functiondef('public.account_seat_state(uuid)'::regprocedure) NOT ILIKE '%seats_used%' THEN
      RAISE EXCEPTION 'account seat helpers are incomplete — migration 107 did not apply';
    END IF;

    IF has_function_privilege('anon', 'public.account_seat_limit(uuid)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.account_seat_limit(uuid)', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.account_seat_limit(uuid)', 'EXECUTE') THEN
      RAISE EXCEPTION 'account_seat_limit grants are wrong — migration 107 did not apply';
    END IF;

    IF NOT has_function_privilege('authenticated', 'public.account_seat_state(uuid)', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.account_seat_state(uuid)', 'EXECUTE') THEN
      RAISE EXCEPTION 'account_seat_state grants are wrong — migration 107 did not apply';
    END IF;

    IF NOT has_function_privilege('authenticated', 'public.create_account_invitation(account_role_enum,text,timestamptz,text)', 'EXECUTE')
       OR NOT has_function_privilege('authenticated', 'public.set_business_seats(integer)', 'EXECUTE')
       OR NOT has_function_privilege('authenticated', 'public.schedule_free_downgrade()', 'EXECUTE')
       OR NOT has_function_privilege('authenticated', 'public.cancel_pending_free_downgrade()', 'EXECUTE') THEN
      RAISE EXCEPTION 'seat user RPC grants are wrong — migration 107 did not apply';
    END IF;

    IF has_function_privilege('anon', 'public.set_business_seats(integer)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.apply_scheduled_downgrade(uuid)', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.apply_scheduled_downgrade(uuid)', 'EXECUTE') THEN
      RAISE EXCEPTION 'seat downgrade RPC grants are wrong — migration 107 did not apply';
    END IF;

    IF NOT has_function_privilege('authenticated', 'public.redeem_invitation(text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'redeem_invitation grants are wrong — migration 107 did not apply';
    END IF;

    -- Single active session per user (migration 108).
    IF to_regclass('public.user_active_sessions') IS NULL THEN
      RAISE EXCEPTION 'public.user_active_sessions is missing — migration 108 did not apply';
    END IF;

    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.user_active_sessions'::regclass) THEN
      RAISE EXCEPTION 'RLS is not enabled on user_active_sessions — migration 108 did not apply';
    END IF;

    IF EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'user_active_sessions'
    ) THEN
      RAISE EXCEPTION 'user_active_sessions has client policies — migration 108 must keep it RPC-only';
    END IF;

    IF (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'user_active_sessions'
        AND column_name IN (
          'user_id', 'session_id', 'activated_at', 'updated_at',
          'last_seen_at', 'user_agent', 'ip_hash'
        )
    ) <> 7 THEN
      RAISE EXCEPTION 'user_active_sessions columns are missing — migration 108 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.user_active_sessions'::regclass
        AND contype = 'f'
        AND confrelid = 'auth.users'::regclass
        AND confdeltype = 'c'
    ) THEN
      RAISE EXCEPTION 'user_active_sessions auth.users cascade FK is missing — migration 108 did not apply';
    END IF;

    IF has_table_privilege('anon', 'public.user_active_sessions', 'SELECT')
       OR has_table_privilege('anon', 'public.user_active_sessions', 'INSERT')
       OR has_table_privilege('anon', 'public.user_active_sessions', 'UPDATE')
       OR has_table_privilege('anon', 'public.user_active_sessions', 'DELETE')
       OR has_table_privilege('authenticated', 'public.user_active_sessions', 'SELECT')
       OR has_table_privilege('authenticated', 'public.user_active_sessions', 'INSERT')
       OR has_table_privilege('authenticated', 'public.user_active_sessions', 'UPDATE')
       OR has_table_privilege('authenticated', 'public.user_active_sessions', 'DELETE') THEN
      RAISE EXCEPTION 'anon/authenticated have direct privileges on user_active_sessions — migration 108 grants are wrong';
    END IF;

    IF NOT has_table_privilege('service_role', 'public.user_active_sessions', 'SELECT')
       OR NOT has_table_privilege('service_role', 'public.user_active_sessions', 'INSERT')
       OR NOT has_table_privilege('service_role', 'public.user_active_sessions', 'UPDATE')
       OR NOT has_table_privilege('service_role', 'public.user_active_sessions', 'DELETE') THEN
      RAISE EXCEPTION 'service_role lacks privileges on user_active_sessions — migration 108 grants are wrong';
    END IF;

    IF (
      SELECT COUNT(*) FROM information_schema.routines
      WHERE routine_schema = 'public'
        AND routine_name IN (
          'activate_user_session', 'ensure_active_session', 'release_user_session'
        )
        AND security_type = 'DEFINER'
    ) <> 3 THEN
      RAISE EXCEPTION 'single-session RPCs are missing — migration 108 did not apply';
    END IF;

    IF pg_get_functiondef('public.activate_user_session()'::regprocedure) NOT ILIKE '%auth.uid()%'
       OR pg_get_functiondef('public.activate_user_session()'::regprocedure) NOT ILIKE '%auth.jwt()%'
       OR pg_get_functiondef('public.activate_user_session()'::regprocedure) NOT ILIKE '%on conflict%do update%'
       OR pg_get_functiondef('public.ensure_active_session()'::regprocedure) NOT ILIKE '%auth.uid()%'
       OR pg_get_functiondef('public.ensure_active_session()'::regprocedure) NOT ILIKE '%auth.jwt()%'
       OR pg_get_functiondef('public.ensure_active_session()'::regprocedure) NOT ILIKE '%on conflict%do nothing%'
       OR pg_get_functiondef('public.release_user_session()'::regprocedure) NOT ILIKE '%auth.uid()%'
       OR pg_get_functiondef('public.release_user_session()'::regprocedure) NOT ILIKE '%session_id%' THEN
      RAISE EXCEPTION 'single-session RPC bodies are incomplete — migration 108 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_proc p
      WHERE p.oid = 'public.activate_user_session()'::regprocedure
        AND EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) s WHERE s ILIKE 'search_path=%public%')
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_proc p
      WHERE p.oid = 'public.ensure_active_session()'::regprocedure
        AND EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) s WHERE s ILIKE 'search_path=%public%')
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_proc p
      WHERE p.oid = 'public.release_user_session()'::regprocedure
        AND EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) s WHERE s ILIKE 'search_path=%public%')
    ) THEN
      RAISE EXCEPTION 'single-session RPCs lack a pinned search_path — migration 108 did not apply';
    END IF;

    IF has_function_privilege('anon', 'public.activate_user_session()', 'EXECUTE')
       OR has_function_privilege('anon', 'public.ensure_active_session()', 'EXECUTE')
       OR has_function_privilege('anon', 'public.release_user_session()', 'EXECUTE')
       OR NOT has_function_privilege('authenticated', 'public.activate_user_session()', 'EXECUTE')
       OR NOT has_function_privilege('authenticated', 'public.ensure_active_session()', 'EXECUTE')
       OR NOT has_function_privilege('authenticated', 'public.release_user_session()', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.activate_user_session()', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.ensure_active_session()', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.release_user_session()', 'EXECUTE') THEN
      RAISE EXCEPTION 'single-session RPC grants are wrong — migration 108 did not apply';
    END IF;
  END;

  -- 111: annual billing (11× monthly) + billing_interval persistence.
  DECLARE
    v_interval_table text;
  BEGIN
    IF (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name IN ('subscriptions', 'checkout_sessions', 'billing_invoices')
        AND column_name = 'billing_interval'
        AND data_type = 'text'
        AND is_nullable = 'NO'
        AND column_default ILIKE '%monthly%'
    ) <> 3 THEN
      RAISE EXCEPTION 'billing_interval columns are missing — migration 111 did not apply';
    END IF;

    FOREACH v_interval_table IN ARRAY ARRAY[
      'subscriptions', 'checkout_sessions', 'billing_invoices'
    ] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = v_interval_table || '_billing_interval_check'
          AND conrelid = ('public.' || v_interval_table)::regclass
          AND pg_get_constraintdef(oid) ILIKE '%monthly%'
          AND pg_get_constraintdef(oid) ILIKE '%yearly%'
      ) THEN
        RAISE EXCEPTION 'billing_interval check is missing on % — migration 111 did not apply', v_interval_table;
      END IF;
    END LOOP;

    IF NOT EXISTS (
      SELECT 1 FROM plans
      WHERE id = 'starter' AND price_cop_yearly = 990000 AND price_cop_monthly = 90000
    ) OR NOT EXISTS (
      SELECT 1 FROM plans
      WHERE id = 'pro' AND price_cop_yearly = 1650000 AND price_cop_monthly = 150000
    ) OR NOT EXISTS (
      SELECT 1 FROM plans
      WHERE id = 'business'
        AND price_cop_yearly = 2739000
        AND price_cop_monthly = 249000
        AND extra_seat_price_cop_yearly = 759000
        AND extra_seat_price_cop_monthly = 69000
    ) OR NOT EXISTS (
      SELECT 1 FROM plans WHERE id = 'free' AND price_cop_yearly = 0
    ) THEN
      RAISE EXCEPTION 'annual billing prices are wrong — migration 111 did not apply';
    END IF;

    IF pg_get_functiondef('public.apply_scheduled_downgrade(uuid)'::regprocedure)
       NOT ILIKE '%billing_interval = ''monthly''%' THEN
      RAISE EXCEPTION 'apply_scheduled_downgrade does not reset billing_interval — migration 111 did not apply';
    END IF;
  END;

  -- 112: feature flags + entitlements (six private tables, RPCs, seed).
  DECLARE
    v_ff_tbl text;
  BEGIN
    IF EXISTS (
      SELECT 1 FROM unnest(ARRAY[
        'public.features',
        'public.plan_features',
        'public.account_feature_overrides',
        'public.feature_flags',
        'public.feature_flag_rules',
        'public.feature_flag_audit'
      ]) AS t(name)
      WHERE to_regclass(t.name) IS NULL
    ) THEN
      RAISE EXCEPTION 'a feature-flags table is missing — migration 112 did not apply';
    END IF;

    IF (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'features'
        AND column_name IN ('key', 'name', 'description', 'kind', 'created_at', 'updated_at')
    ) <> 6 OR (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'plan_features'
        AND column_name IN ('plan_id', 'feature_key', 'enabled', 'limit_value', 'created_at', 'updated_at')
    ) <> 6 OR (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'account_feature_overrides'
        AND column_name IN (
          'id', 'account_id', 'feature_key', 'enabled', 'limit_value',
          'reason', 'expires_at', 'granted_by', 'created_at', 'updated_at'
        )
    ) <> 10 OR (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'feature_flags'
        AND column_name IN (
          'key', 'name', 'description', 'default_enabled', 'status',
          'created_at', 'updated_at', 'updated_by'
        )
    ) <> 8 OR (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'feature_flag_rules'
        AND column_name IN (
          'id', 'flag_key', 'priority', 'subject_type', 'subject_id',
          'enabled', 'rollout_percentage', 'starts_at', 'ends_at',
          'created_at', 'updated_at'
        )
    ) <> 11 OR (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'feature_flag_audit'
        AND column_name IN (
          'id', 'entity', 'entity_key', 'action', 'actor_user_id',
          'before', 'after', 'created_at'
        )
    ) <> 8 THEN
      RAISE EXCEPTION 'feature-flags columns are missing — migration 112 did not apply';
    END IF;

    IF (
      SELECT COUNT(*) FROM pg_constraint
      WHERE conname IN (
        'features_kind_check',
        'feature_flags_status_check',
        'feature_flag_rules_subject_type_check',
        'feature_flag_rules_rollout_percentage_check',
        'feature_flag_rules_subject_coherence_check',
        'feature_flag_audit_entity_check',
        'feature_flag_audit_action_check',
        'account_feature_overrides_account_feature_key'
      )
    ) <> 8 THEN
      RAISE EXCEPTION 'feature-flags constraints are missing — migration 112 did not apply';
    END IF;

    IF to_regclass('public.idx_account_feature_overrides_account') IS NULL
       OR to_regclass('public.idx_feature_flag_rules_flag_key') IS NULL THEN
      RAISE EXCEPTION 'feature-flags indexes are missing — migration 112 did not apply';
    END IF;

    FOREACH v_ff_tbl IN ARRAY ARRAY[
      'features', 'plan_features', 'account_feature_overrides',
      'feature_flags', 'feature_flag_rules', 'feature_flag_audit'
    ] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = v_ff_tbl AND c.relrowsecurity
      ) THEN
        RAISE EXCEPTION 'RLS is not enabled on % — migration 112 did not apply', v_ff_tbl;
      END IF;
      IF EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = v_ff_tbl
      ) THEN
        RAISE EXCEPTION '% has client policies — migration 112 must keep it server-only', v_ff_tbl;
      END IF;
      IF has_table_privilege('anon', format('public.%I', v_ff_tbl), 'SELECT')
         OR has_table_privilege('anon', format('public.%I', v_ff_tbl), 'INSERT')
         OR has_table_privilege('anon', format('public.%I', v_ff_tbl), 'UPDATE')
         OR has_table_privilege('anon', format('public.%I', v_ff_tbl), 'DELETE')
         OR has_table_privilege('authenticated', format('public.%I', v_ff_tbl), 'SELECT')
         OR has_table_privilege('authenticated', format('public.%I', v_ff_tbl), 'INSERT')
         OR has_table_privilege('authenticated', format('public.%I', v_ff_tbl), 'UPDATE')
         OR has_table_privilege('authenticated', format('public.%I', v_ff_tbl), 'DELETE') THEN
        RAISE EXCEPTION 'anon/authenticated have privileges on % — migration 112 grants are wrong', v_ff_tbl;
      END IF;
      IF NOT has_table_privilege('service_role', format('public.%I', v_ff_tbl), 'SELECT')
         OR NOT has_table_privilege('service_role', format('public.%I', v_ff_tbl), 'INSERT')
         OR NOT has_table_privilege('service_role', format('public.%I', v_ff_tbl), 'UPDATE')
         OR NOT has_table_privilege('service_role', format('public.%I', v_ff_tbl), 'DELETE') THEN
        RAISE EXCEPTION 'service_role lacks privileges on % — migration 112 grants are wrong', v_ff_tbl;
      END IF;
    END LOOP;

    FOREACH v_ff_tbl IN ARRAY ARRAY[
      'features', 'plan_features', 'account_feature_overrides',
      'feature_flags', 'feature_flag_rules'
    ] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'set_updated_at'
          AND tgrelid = format('public.%I', v_ff_tbl)::regclass
      ) THEN
        RAISE EXCEPTION 'updated_at trigger is missing on % — migration 112 did not apply', v_ff_tbl;
      END IF;
    END LOOP;

    IF NOT EXISTS (
      SELECT 1 FROM pg_proc
      WHERE oid = 'public.feature_flag_audit_trigger()'::regprocedure
        AND prosecdef
        AND EXISTS (
          SELECT 1 FROM unnest(coalesce(proconfig, ARRAY[]::text[])) s
          WHERE s ILIKE 'search_path=%public%'
        )
    ) THEN
      RAISE EXCEPTION 'feature_flag_audit_trigger is missing or not hardened — migration 112 did not apply';
    END IF;

    IF (
      SELECT COUNT(DISTINCT tgrelid) FROM pg_trigger
      WHERE tgname = 'feature_flag_audit'
        AND tgrelid IN (
          'public.feature_flags'::regclass,
          'public.feature_flag_rules'::regclass,
          'public.plan_features'::regclass,
          'public.account_feature_overrides'::regclass
        )
    ) <> 4 THEN
      RAISE EXCEPTION 'feature-flag audit triggers are missing — migration 112 did not apply';
    END IF;

    IF to_regprocedure('public.account_has_feature(uuid,text)') IS NULL
       OR to_regprocedure('public.account_has_module(uuid,text)') IS NULL THEN
      RAISE EXCEPTION 'feature-flags RPCs are missing — migration 112 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_proc
      WHERE oid = 'public.account_has_feature(uuid,text)'::regprocedure
        AND prosecdef AND provolatile = 's'
        AND EXISTS (
          SELECT 1 FROM unnest(coalesce(proconfig, ARRAY[]::text[])) s
          WHERE s ILIKE 'search_path=%public%'
        )
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_proc
      WHERE oid = 'public.account_has_module(uuid,text)'::regprocedure
        AND prosecdef AND provolatile = 's'
        AND EXISTS (
          SELECT 1 FROM unnest(coalesce(proconfig, ARRAY[]::text[])) s
          WHERE s ILIKE 'search_path=%public%'
        )
    ) THEN
      RAISE EXCEPTION 'feature-flags RPCs are not STABLE SECURITY DEFINER with search_path — migration 112 did not apply';
    END IF;

    IF pg_get_functiondef('public.account_has_feature(uuid,text)'::regprocedure)
         NOT ILIKE '%account_feature_overrides%'
       OR pg_get_functiondef('public.account_has_feature(uuid,text)'::regprocedure)
         NOT ILIKE '%plan_features%'
       OR pg_get_functiondef('public.account_has_feature(uuid,text)'::regprocedure)
         NOT ILIKE '%expires_at%'
       OR pg_get_functiondef('public.account_has_feature(uuid,text)'::regprocedure)
         NOT ILIKE '%trial_ends_at%'
       OR pg_get_functiondef('public.account_has_module(uuid,text)'::regprocedure)
         NOT ILIKE '%account_has_feature%' THEN
      RAISE EXCEPTION 'feature-flags RPC bodies are incomplete — migration 112 did not apply';
    END IF;

    IF has_function_privilege('anon', 'public.account_has_feature(uuid,text)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.account_has_feature(uuid,text)', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.account_has_feature(uuid,text)', 'EXECUTE')
       OR has_function_privilege('anon', 'public.account_has_module(uuid,text)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.account_has_module(uuid,text)', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.account_has_module(uuid,text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'feature-flags RPC grants are wrong — migration 112 did not apply';
    END IF;

    IF pg_get_functiondef('public.redeem_invitation(text)'::regprocedure)
         NOT ILIKE '%account_feature_overrides%'
       OR pg_get_functiondef('public.redeem_invitation(text)'::regprocedure)
         NOT ILIKE '%seat_limit_reached%'
       OR pg_get_functiondef('public.redeem_invitation(text)'::regprocedure)
         NOT ILIKE '%lead_qualifications%' THEN
      RAISE EXCEPTION 'redeem_invitation guard is missing account_feature_overrides or prior guards — migration 112 did not apply';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM (VALUES
        ('crm_ai', 'module'),
        ('collections', 'module'),
        ('scheduling', 'module'),
        ('dian', 'module'),
        ('parser', 'module'),
        ('broadcasts', 'module'),
        ('payments.wompi_byoa', 'capability'),
        ('payments.bank_transfer', 'capability'),
        ('payments.receipt_review', 'capability')
      ) AS expected(key, kind)
      LEFT JOIN public.features f ON f.key = expected.key
      WHERE f.key IS NULL OR f.kind IS DISTINCT FROM expected.kind
    ) THEN
      RAISE EXCEPTION 'feature seed is incomplete — migration 112 did not apply';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.plans p
      CROSS JOIN public.features f
      LEFT JOIN public.plan_features pf
        ON pf.plan_id = p.id AND pf.feature_key = f.key
      WHERE pf.plan_id IS NULL
         OR (f.kind = 'module' AND pf.enabled IS DISTINCT FROM (f.key = ANY (p.modules)))
         OR (
           f.kind = 'capability' AND f.key LIKE 'payments.%'
           AND pf.enabled IS DISTINCT FROM (p.id IN ('starter', 'pro', 'business'))
         )
    ) THEN
      RAISE EXCEPTION 'plan_features seed matrix is incomplete — migration 112 did not apply';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM (VALUES
        ('scheduling_enabled', true),
        ('scheduling_google_sync_enabled', false),
        ('scheduling_deposits_enabled', true),
        ('parser_enabled', true),
        ('dian_enabled', true),
        ('dian_email_enabled', false),
        ('single_session_enforced', true),
        ('conversation_send_enforcement', true),
        ('ai_quota_enforcement', true),
        ('ai_breaker_enabled', true),
        ('ai_addon_packs_enabled', true),
        ('payments_bank_transfer_enabled', false),
        ('payments_receipt_review_enabled', false)
      ) AS expected(key, default_enabled)
      LEFT JOIN public.feature_flags f ON f.key = expected.key
      WHERE f.key IS NULL
         OR f.status <> 'active'
         OR f.default_enabled IS DISTINCT FROM expected.default_enabled
    ) THEN
      RAISE EXCEPTION 'feature_flags seed values are wrong — migration 112/113 did not apply';
    END IF;
  END;

  -- 113: manual payments (bank accounts, requests, receipts, parser
  -- purpose columns, feature flag seeds).
  DECLARE
    v_mp_tbl text;
  BEGIN
    IF EXISTS (
      SELECT 1 FROM unnest(ARRAY[
        'public.account_bank_accounts',
        'public.manual_payment_requests',
        'public.manual_payment_receipts'
      ]) AS t(name)
      WHERE to_regclass(t.name) IS NULL
    ) THEN
      RAISE EXCEPTION 'a manual-payments table is missing — migration 113 did not apply';
    END IF;

    IF (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'account_bank_accounts'
        AND column_name IN (
          'id', 'account_id', 'label', 'bank_name', 'account_type',
          'account_number', 'id_type', 'id_number', 'holder_name',
          'bre_b_key', 'is_default', 'created_by_user_id',
          'created_at', 'updated_at'
        )
    ) <> 14 OR (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'manual_payment_requests'
        AND column_name IN (
          'id', 'account_id', 'contact_id', 'conversation_id', 'deal_id',
          'bank_account_id', 'bank_account_snapshot', 'amount_cents',
          'currency', 'concept', 'status', 'request_id', 'created_by_user_id',
          'sent_at', 'expires_at', 'confirmed_at', 'confirmed_by_user_id',
          'rejected_at', 'rejection_reason', 'cancelled_at',
          'created_at', 'updated_at'
        )
    ) <> 22 OR (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'manual_payment_receipts'
        AND column_name IN (
          'id', 'account_id', 'payment_request_id', 'parser_document_id',
          'contact_id', 'conversation_id', 'message_id', 'status',
          'extracted', 'match', 'reviewed_by_user_id', 'reviewed_at',
          'review_note', 'created_at', 'updated_at'
        )
    ) <> 15 OR (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'parser_documents'
        AND column_name IN ('purpose', 'payment_request_id')
    ) <> 2 THEN
      RAISE EXCEPTION 'manual-payments columns are missing — migration 113 did not apply';
    END IF;

    IF (
      SELECT COUNT(*) FROM pg_constraint
      WHERE conname IN (
        'account_bank_accounts_account_id_fkey',
        'manual_payment_requests_account_id_fkey',
        'manual_payment_receipts_payment_request_id_fkey',
        'parser_documents_purpose_check',
        'parser_documents_payment_request_id_fkey'
      )
    ) <> 5 THEN
      RAISE EXCEPTION 'manual-payments constraints are missing — migration 113 did not apply';
    END IF;

    IF to_regclass('public.uq_account_bank_accounts_default') IS NULL
       OR to_regclass('public.idx_account_bank_accounts_account') IS NULL
       OR to_regclass('public.uq_manual_payment_requests_account_request') IS NULL
       OR to_regclass('public.idx_manual_payment_requests_account_status') IS NULL
       OR to_regclass('public.idx_manual_payment_requests_contact') IS NULL
       OR to_regclass('public.idx_manual_payment_requests_conversation') IS NULL
       OR to_regclass('public.idx_manual_payment_requests_expires') IS NULL
       OR to_regclass('public.uq_manual_payment_receipts_parser_document') IS NULL
       OR to_regclass('public.idx_manual_payment_receipts_account_status') IS NULL
       OR to_regclass('public.idx_manual_payment_receipts_request') IS NULL
       OR to_regclass('public.idx_parser_documents_account_purpose_status') IS NULL THEN
      RAISE EXCEPTION 'manual-payments indexes are missing — migration 113 did not apply';
    END IF;

    FOREACH v_mp_tbl IN ARRAY ARRAY[
      'account_bank_accounts', 'manual_payment_requests', 'manual_payment_receipts'
    ] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = v_mp_tbl AND c.relrowsecurity
      ) THEN
        RAISE EXCEPTION 'RLS is not enabled on % — migration 113 did not apply', v_mp_tbl;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = v_mp_tbl
          AND cmd = 'SELECT' AND qual ILIKE '%is_account_member%'
      ) THEN
        RAISE EXCEPTION '% lacks member SELECT policy — migration 113 did not apply', v_mp_tbl;
      END IF;
      IF has_table_privilege('anon', format('public.%I', v_mp_tbl), 'SELECT')
         OR has_table_privilege('anon', format('public.%I', v_mp_tbl), 'INSERT')
         OR has_table_privilege('authenticated', format('public.%I', v_mp_tbl), 'INSERT')
         OR has_table_privilege('authenticated', format('public.%I', v_mp_tbl), 'UPDATE')
         OR has_table_privilege('authenticated', format('public.%I', v_mp_tbl), 'DELETE') THEN
        RAISE EXCEPTION '% grants are wrong — migration 113 did not apply', v_mp_tbl;
      END IF;
      IF NOT has_table_privilege('authenticated', format('public.%I', v_mp_tbl), 'SELECT')
         OR NOT has_table_privilege('service_role', format('public.%I', v_mp_tbl), 'SELECT')
         OR NOT has_table_privilege('service_role', format('public.%I', v_mp_tbl), 'INSERT')
         OR NOT has_table_privilege('service_role', format('public.%I', v_mp_tbl), 'UPDATE')
         OR NOT has_table_privilege('service_role', format('public.%I', v_mp_tbl), 'DELETE') THEN
        RAISE EXCEPTION '% grants are incomplete — migration 113 did not apply', v_mp_tbl;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'set_updated_at'
          AND tgrelid = format('public.%I', v_mp_tbl)::regclass
      ) THEN
        RAISE EXCEPTION 'updated_at trigger is missing on % — migration 113 did not apply', v_mp_tbl;
      END IF;
    END LOOP;

    IF pg_get_functiondef('public.redeem_invitation(text)'::regprocedure)
         NOT ILIKE '%account_bank_accounts%'
       OR pg_get_functiondef('public.redeem_invitation(text)'::regprocedure)
         NOT ILIKE '%manual_payment_requests%'
       OR pg_get_functiondef('public.redeem_invitation(text)'::regprocedure)
         NOT ILIKE '%manual_payment_receipts%'
       OR pg_get_functiondef('public.redeem_invitation(text)'::regprocedure)
         NOT ILIKE '%account_feature_overrides%' THEN
      RAISE EXCEPTION 'redeem_invitation guard is missing manual-payments tables — migration 113 did not apply';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM (VALUES
        ('payments_bank_transfer_enabled', false),
        ('payments_receipt_review_enabled', false)
      ) AS expected(key, default_enabled)
      LEFT JOIN public.feature_flags f ON f.key = expected.key
      WHERE f.key IS NULL
         OR f.status <> 'active'
         OR f.default_enabled IS DISTINCT FROM expected.default_enabled
    ) THEN
      RAISE EXCEPTION 'manual-payments feature flag seeds are wrong — migration 113 did not apply';
    END IF;
  END;

  -- 114: admin app foundation (platform_admins + admin_audit_log).
  DECLARE
    v_admin_tbl text;
    v_admin_priv text;
  BEGIN
    IF to_regclass('public.platform_admins') IS NULL
       OR to_regclass('public.admin_audit_log') IS NULL THEN
      RAISE EXCEPTION 'an admin-app table is missing — migration 114 did not apply';
    END IF;

    IF (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'platform_admins'
        AND column_name IN (
          'user_id', 'role', 'notes', 'created_by', 'created_at', 'updated_at'
        )
    ) <> 6 OR (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'admin_audit_log'
        AND column_name IN (
          'id', 'actor_user_id', 'action', 'entity', 'entity_key',
          'before', 'after', 'created_at'
        )
    ) <> 8 THEN
      RAISE EXCEPTION 'admin-app columns are missing — migration 114 did not apply';
    END IF;

    IF pg_get_constraintdef(
         (SELECT oid FROM pg_constraint
          WHERE conname = 'platform_admins_role_check'
            AND conrelid = 'public.platform_admins'::regclass)
       ) NOT LIKE '%superadmin%'
       OR pg_get_constraintdef(
            (SELECT oid FROM pg_constraint
             WHERE conname = 'platform_admins_role_check'
               AND conrelid = 'public.platform_admins'::regclass)
          ) NOT LIKE '%support%'
       OR pg_get_constraintdef(
            (SELECT oid FROM pg_constraint
             WHERE conname = 'platform_admins_role_check'
               AND conrelid = 'public.platform_admins'::regclass)
          ) NOT LIKE '%viewer%' THEN
      RAISE EXCEPTION 'platform_admins_role_check is wrong — migration 114 did not apply';
    END IF;

    IF to_regclass('public.idx_admin_audit_log_created_at') IS NULL THEN
      RAISE EXCEPTION 'idx_admin_audit_log_created_at is missing — migration 114 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'set_updated_at'
        AND tgrelid = 'public.platform_admins'::regclass
    ) THEN
      RAISE EXCEPTION 'updated_at trigger is missing on platform_admins — migration 114 did not apply';
    END IF;

    FOREACH v_admin_tbl IN ARRAY ARRAY['platform_admins', 'admin_audit_log'] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = v_admin_tbl AND c.relrowsecurity
      ) THEN
        RAISE EXCEPTION 'RLS is not enabled on % — migration 114 did not apply', v_admin_tbl;
      END IF;
      IF EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = v_admin_tbl
      ) THEN
        RAISE EXCEPTION '% must have zero RLS policies — migration 114 grants are wrong', v_admin_tbl;
      END IF;
      IF has_table_privilege('anon', format('public.%I', v_admin_tbl), 'SELECT')
         OR has_table_privilege('authenticated', format('public.%I', v_admin_tbl), 'SELECT') THEN
        RAISE EXCEPTION '% is readable by anon/authenticated — migration 114 grants are wrong', v_admin_tbl;
      END IF;
      FOREACH v_admin_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
        IF has_table_privilege('anon', format('public.%I', v_admin_tbl), v_admin_priv)
           OR has_table_privilege('authenticated', format('public.%I', v_admin_tbl), v_admin_priv) THEN
          RAISE EXCEPTION '% grants % to anon/authenticated — migration 114 is wrong', v_admin_tbl, v_admin_priv;
        END IF;
        IF NOT has_table_privilege('service_role', format('public.%I', v_admin_tbl), v_admin_priv) THEN
          RAISE EXCEPTION 'service_role lacks % on % — migration 114 grants are wrong', v_admin_priv, v_admin_tbl;
        END IF;
      END LOOP;
    END LOOP;
  END;

  -- 115: starter template catalog (global, service-role only).
  DECLARE
    v_tc_priv text;
  BEGIN
    IF to_regclass('public.template_catalog') IS NULL THEN
      RAISE EXCEPTION 'public.template_catalog is missing — migration 115 did not apply';
    END IF;
    IF (SELECT COUNT(*) FROM public.template_catalog WHERE is_active) < 16 THEN
      RAISE EXCEPTION 'template_catalog starter seed is incomplete — migration 115 did not apply';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'template_catalog' AND c.relrowsecurity
    ) THEN
      RAISE EXCEPTION 'RLS is not enabled on template_catalog — migration 115 did not apply';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'template_catalog'
    ) THEN
      RAISE EXCEPTION 'template_catalog must have zero RLS policies — migration 115 grants are wrong';
    END IF;
    FOREACH v_tc_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
      IF has_table_privilege('anon', 'public.template_catalog', v_tc_priv)
         OR has_table_privilege('authenticated', 'public.template_catalog', v_tc_priv) THEN
        RAISE EXCEPTION 'template_catalog grants % to anon/authenticated — migration 115 is wrong', v_tc_priv;
      END IF;
      IF NOT has_table_privilege('service_role', 'public.template_catalog', v_tc_priv) THEN
        RAISE EXCEPTION 'service_role lacks % on template_catalog — migration 115 grants are wrong', v_tc_priv;
      END IF;
    END LOOP;
  END;

  -- 116: broadcasts module + monthly quota trigger/functions.
  BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'plans'
        AND column_name = 'max_broadcasts_mo'
    ) THEN
      RAISE EXCEPTION 'plans.max_broadcasts_mo is missing — migration 116 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_enum e JOIN pg_type ty ON ty.oid = e.enumtypid
      WHERE ty.typname = 'billing_metric' AND e.enumlabel = 'broadcasts'
    ) THEN
      RAISE EXCEPTION 'billing_metric enum is missing broadcasts — migration 116 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.features
      WHERE key = 'broadcasts' AND kind = 'module'
    ) THEN
      RAISE EXCEPTION 'broadcasts feature row is missing — migration 116 did not apply';
    END IF;

    IF (SELECT max_broadcasts_mo FROM public.plans WHERE id = 'pro') IS DISTINCT FROM 20
       OR (SELECT max_broadcasts_mo FROM public.plans WHERE id = 'business') IS NOT NULL
       OR (
         SELECT COUNT(*) FROM public.plans
         WHERE id IN ('free', 'starter') AND max_broadcasts_mo = 0
       ) <> 2 THEN
      RAISE EXCEPTION 'plans.max_broadcasts_mo seed is wrong — migration 116 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'broadcasts_enforce_module_quota'
        AND tgrelid = 'public.broadcasts'::regclass
    ) THEN
      RAISE EXCEPTION 'broadcasts_enforce_module_quota trigger is missing — migration 116 did not apply';
    END IF;

    IF has_function_privilege('anon', 'public.claim_broadcast_quota(uuid)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.claim_broadcast_quota(uuid)', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.claim_broadcast_quota(uuid)', 'EXECUTE')
       OR has_function_privilege('anon', 'public.broadcast_quota_status(uuid)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.broadcast_quota_status(uuid)', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.broadcast_quota_status(uuid)', 'EXECUTE') THEN
      RAISE EXCEPTION 'broadcast quota RPC grants are wrong — migration 116 is wrong';
    END IF;
  END;

  -- 117: conversation order context cache + template_prefill usage mode.
  BEGIN
    IF (
      SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND (
        (table_name = 'conversations' AND column_name IN (
          'ai_order_context',
          'ai_order_context_message_id',
          'ai_order_context_at',
          'ai_order_context_version'
        ))
        OR (table_name = 'lead_qualifications' AND column_name = 'context')
      )
    ) <> 5 THEN
      RAISE EXCEPTION 'conversation order context columns are missing — migration 117 did not apply';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'ai_usage_log_mode_check'
        AND conrelid = 'public.ai_usage_log'::regclass
        AND pg_get_constraintdef(oid) LIKE '%template_prefill%'
        AND pg_get_constraintdef(oid) LIKE '%auto_reply%'
        AND pg_get_constraintdef(oid) LIKE '%draft%'
    ) THEN
      RAISE EXCEPTION 'ai_usage_log_mode_check does not allow template_prefill — migration 117 did not apply';
    END IF;
  END;

  RAISE NOTICE 'schema verification passed';
END
$$;

-- Two things this file has already been burned by, both verified in CI
-- rather than assumed:
--
-- 1. It must contain EXACTLY ONE statement. `supabase db query --file`
--    sends the whole file as a prepared statement, and a second
--    top-level statement fails with the distinctly unhelpful "cannot
--    insert multiple commands into a prepared statement" (commit
--    f91a6c8). Add assertions INSIDE the DO block above; do not append
--    a second one.
--
-- 2. A RAISE in here really does fail the job. A deliberately false
--    assertion (commit 42c7db0, run 31579334056) surfaced as
--    `failed to execute query: error: ...` and exited 1. This is not a
--    decorative green tick.
