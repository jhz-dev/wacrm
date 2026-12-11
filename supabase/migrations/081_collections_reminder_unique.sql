-- ============================================================
-- 069_collections_reminder_unique
--
-- Idempotencia a nivel DB para los recordatorios de cobranza
-- (T3B.5, review I2c FIX 2): scheduleCollectionReminders hacía
-- SELECT deal_id → 3 INSERTs sin transacción ni unique — dos
-- callers concurrentes (doble click en el panel, webhook + panel,
-- tool de IA + ruta) podían duplicar la secuencia y el cliente
-- recibía el doble de mensajes de cobranza.
--
-- El unique index PARCIAL sobre las keys JSONB que identifican un
-- recordatorio hace que el segundo insert falle con 23505; el código
-- (src/lib/collections/reminders.ts) traduce esa violación a
-- `already_scheduled` y no escribe nada más.
--
-- Por qué la expresión incluye trigger_config->>'reminder' además de
-- deal_id: el diseño crea UNA automation por recordatorio (pre_due,
-- post_due_1, post_due_3 — una por una porque executeStepsFrom corre
-- todos los steps desde la posición de reanudación). Unicidad solo
-- por deal_id rechazaría el 2do y 3er recordatorio LEGÍTIMOS; la
-- granularidad correcta de dedupe es (account, deal, tipo).
--
-- Por qué el marker trigger_config->>'source': acota el índice a los
-- recordatorios de cobranza y no colisiona con otras automations
-- time_based que el usuario cree en el builder (ni con cualquier
-- time_based futuro que guarde otro JSONB).
--
-- Test estático: src/lib/collections/reminder-idempotency-migration.test.ts
-- Idempotente — safe to re-run: IF NOT EXISTS.
-- ============================================================

CREATE UNIQUE INDEX IF NOT EXISTS uq_automations_collections_reminder
  ON automations (
    account_id,
    (trigger_config->>'deal_id'),
    (trigger_config->>'reminder')
  )
  WHERE trigger_type = 'time_based'
    AND trigger_config->>'source' = 'collections_reminder';
