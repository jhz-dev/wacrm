-- ============================================================
-- 064_checkout_sessions
--
-- partrio Fase 1 — fix C1 (review de billing, 2026-12-10): el
-- resume de 3DS tomaba `paymentSourceId` crudo del body del
-- cliente y cobraba esa fuente sin verificar que perteneciera a
-- la cuenta del caller. Un admin de la cuenta A podía cargar la
-- fuente de la cuenta B; peor: `gateway_source_token` quedaba
-- persistido y el cron de renovaciones la re-cobraba mes a mes.
--
-- La fuente pendiente de 3DS ahora se persiste SERVER-SIDE,
-- ligada a la cuenta que inició el checkout:
--
--   1. runCheckout crea la fila (account_id + plan_id +
--      payment_source_id, status 'pending') cuando la fuente nace
--      PENDING, y devuelve al cliente SOLO el id de la sesión.
--   2. El resume busca la sesión por id PROPIA del caller
--      (WHERE id = ? AND account_id = ?); si no existe, 404 sin
--      tocar el gateway. La fuente cobrada es SIEMPRE la
--      persistida en la sesión, nunca un id del body.
--   3. Al resolverse el cobro la sesión pasa a 'completed' — no
--      se puede reanudar dos veces.
--
-- ¿Tabla nueva y no una columna en `subscriptions`? Porque en el
-- checkout la suscripción puede NO existir todavía (cuentas
-- legacy: la fila se inserta recién al activar), y porque el
-- estado 3DS es transitorio por intento de pago — una columna en
-- la tabla de dominio mezclaría ciclo de vida comercial con estado
-- de un request y no soportaría intentos concurrentes.
--
-- `expires_at` (1 h) acota la ventana del desafío 3DS; el código
-- la rechaza vencida aunque la fila siga ahí.
--
-- Write model 061: los clientes JAMÁS leen ni escriben esta tabla
-- (contiene ids de fuentes de pago). RLS habilitada con CERO
-- políticas — todo acceso va por service role dentro de
-- runCheckout, igual que el ledger `wompi_events`.
--
-- No entra en el guard de `redeem_invitation` (047/061): una
-- sesión de checkout pendiente no es datos de dominio/comerciales
-- de la cuenta — es estado transitorio que expira en 1 hora (misma
-- categoría que `pending_message_statuses` en el test estático
-- redeem-invitation-migration.test.ts).
--
-- Idempotente — safe to re-run.
-- ============================================================

CREATE TABLE IF NOT EXISTS checkout_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES plans(id),
  payment_source_id TEXT NOT NULL,                -- fuente PENDING del gateway (3DS)
  status TEXT NOT NULL DEFAULT 'pending',         -- pending | completed
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + INTERVAL '1 hour'
);

CREATE INDEX IF NOT EXISTS idx_checkout_sessions_account
  ON checkout_sessions (account_id, status);

-- Service-only: RLS on, zero policies => denied to every client.
ALTER TABLE checkout_sessions ENABLE ROW LEVEL SECURITY;
