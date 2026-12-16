-- ============================================================
-- 105_collections_hardening.sql — collections link lifecycle + late payment alert
--
-- Expand-only / idempotent. Adds:
--   1. payment_links.expires_at (default 30 days from creation;
--      existing open links are backfilled to created_at + 30 days).
--   2. payment_links.cancelled_at (nullable, set when a link is
--      cancelled locally). `status` stays app-managed TEXT (no CHECK,
--      same decision as 077): open | paid | expired | cancelled.
--   3. Lookup indexes for lifecycle/listing and deal reminder lookups.
--   4. notifications.type CHECK extended with payment_link_late_paid
--      (APPROVED on an already cancelled/expired link alerts the owner
--      instead of silently dropping the money; preserves every type from
--      103).
--
-- No new account-scoped tables: redeem_invitation data-guard unchanged.
--
-- Test estático: src/lib/collections/collections-hardening-migration.test.ts
-- ============================================================

-- ============================================================
-- 1. Link lifecycle columns
-- ============================================================
ALTER TABLE public.payment_links
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

ALTER TABLE public.payment_links
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;

ALTER TABLE public.payment_links
  ALTER COLUMN expires_at SET DEFAULT (now() + interval '30 days');

-- Backfill existing OPEN links: the local 30-day policy starts at
-- creation. Paid/cancelled/expired rows keep NULL expiry (not needed).
UPDATE public.payment_links
SET expires_at = created_at + interval '30 days'
WHERE status = 'open'
  AND expires_at IS NULL;

-- Historical cancelled rows get a best-effort closed timestamp.
UPDATE public.payment_links
SET cancelled_at = COALESCE(updated_at, created_at)
WHERE status = 'cancelled'
  AND cancelled_at IS NULL;

-- ============================================================
-- 2. Lifecycle indexes
-- ============================================================
CREATE INDEX IF NOT EXISTS idx_payment_links_account_status_expires
  ON public.payment_links (account_id, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_payment_links_deal_status
  ON public.payment_links (account_id, deal_id, status)
  WHERE deal_id IS NOT NULL;

-- ============================================================
-- 3. Notifications: late payment on a closed link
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
    'scheduling_deposit_late',
    'dian_invoice_accepted',
    'dian_invoice_rejected',
    'dian_invoice_failed',
    'dian_invoice_uncertain',
    'payment_link_late_paid'
  ));
