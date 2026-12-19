-- ============================================================
-- 117_conversation_order_context.sql — shared conversation order
-- context cache + qualification snapshots + template_prefill usage mode.
--
-- Expand-only / idempotente. No new account-scoped tables, so the
-- redeem_invitation data-guard does not change.
-- ============================================================

-- 1. Cache on conversations (watermarked by last assessed message id).
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS ai_order_context jsonb;
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS ai_order_context_message_id uuid;
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS ai_order_context_at timestamptz;
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS ai_order_context_version integer NOT NULL DEFAULT 1;

-- 2. Qualification history keeps the validated extraction snapshot.
ALTER TABLE public.lead_qualifications
  ADD COLUMN IF NOT EXISTS context jsonb;

-- 3. Allow template prefill usage logging without counting as bot quota.
ALTER TABLE public.ai_usage_log
  DROP CONSTRAINT IF EXISTS ai_usage_log_mode_check;
ALTER TABLE public.ai_usage_log
  ADD CONSTRAINT ai_usage_log_mode_check
  CHECK (mode IN ('auto_reply', 'draft', 'template_prefill'));
