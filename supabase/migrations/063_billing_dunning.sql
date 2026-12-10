-- ============================================================
-- 063_billing_dunning
--
-- partrio Fase 1, Etapa 3A: estado para el ciclo de cobro.
--
-- 1) `billing_invoices` necesita registrar el progreso del dunning
--    (D9: reintento inicial + días 1/3/5, luego past_due). Sin estas
--    columnas el cron de renovaciones (T3A.4) no puede saber cuántos
--    cobros intentó ni cuándo fue el último, y el webhook (T3A.2) no
--    tiene dónde anotar el motivo del rechazo:
--      attempts        — cobros intentados contra esta factura
--                        (1 = el inicial del vencimiento; 2..4 = los
--                        reintentos de dunning)
--      last_attempt_at — puerta de idempotencia diaria del cron: dos
--                        corridas el mismo día no double-cobran (junto
--                        con la referencia única por intento, que
--                        Wompi rechaza duplicada con 422)
--      failure_code    — último DECLINED/VOIDED/ERROR con su
--                        status_message (diagnóstico de soporte, T6.4)
--
-- 2) `notifications.type` nació (027) con un CHECK cerrado a
--    'conversation_assigned'. El cron de renovaciones notifica al
--    owner eventos de billing por el mecanismo in-app existente:
--      billing_trial_ended     — el trial venció sin conversión
--      billing_payment_failed  — dunning agotado, cuenta past_due
--      billing_renewal_paid    — renovación cobrada con éxito
--
-- Idempotente: ADD COLUMN IF NOT EXISTS + DROP/ADD CONSTRAINT.
-- ============================================================

ALTER TABLE billing_invoices
  ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE billing_invoices
  ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ;
ALTER TABLE billing_invoices
  ADD COLUMN IF NOT EXISTS failure_code TEXT;

ALTER TABLE notifications
  DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_type_check
  CHECK (type IN (
    'conversation_assigned',
    'billing_trial_ended',
    'billing_payment_failed',
    'billing_renewal_paid'
  ));
