-- ============================================================
-- 103_dian_notification_types.sql — expand notifications.type CHECK
-- with DIAN invoice lifecycle notifications (D3/D5).
--
-- Expand-only and idempotent: preserves every existing notification
-- type from migration 100 and adds the four DIAN types used by
-- src/lib/dian/notifications.ts. No table/column changes.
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
    'dian_invoice_uncertain'
  ));
