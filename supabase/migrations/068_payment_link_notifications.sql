-- ============================================================
-- 068_payment_link_notifications
--
-- T3B.4 (cadena I, M4 cobranza BYOA): cuando el webhook reconcilia
-- un link de pago como APPROVED, el negocio recibe una alerta in-app
-- por el mecanismo existente de `notifications` (027; molde: los
-- tipos billing_* de 063 y notifyOwner en src/lib/billing/renewals.ts).
--
-- `notifications.type` tiene un CHECK cerrado, así que el tipo nuevo
-- requiere migración:
--   payment_link_paid — un link de pago BYOA fue pagado por el cliente
--
-- Idempotente — safe to re-run: DROP CONSTRAINT IF EXISTS antes del ADD.
-- ============================================================

ALTER TABLE notifications
  DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_type_check
  CHECK (type IN (
    'conversation_assigned',
    'billing_trial_ended',
    'billing_payment_failed',
    'billing_renewal_paid',
    'payment_link_paid'
  ));
