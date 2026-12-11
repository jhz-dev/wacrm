-- ============================================================
-- 072_trial_reminder_notifications — aviso preventivo de fin de
-- trial (T5.2).
--
-- El cron de renovaciones (runDailyBilling, 063) ya notifica cuando
-- el trial VENCIÓ (billing_trial_ended → cuenta past_due). Esta
-- migración habilita el type `billing_trial_reminder` para los avisos
-- preventivos D-3 y D-1 ANTES de trial_ends_at: mismo mecanismo de
-- notificaciones in-app de 027 (insert al owner de la cuenta),
-- idempotentes por día en aplicación (renewals.ts).
--
-- No se recicla billing_trial_ended: ese type significa "el trial ya
-- venció" y mezclar ambos estados arruinaría el copy de la bandeja.
-- La CHECK conserva todos los values previos (último estado: 068).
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
    'payment_link_paid',
    'billing_trial_reminder'
  ));
