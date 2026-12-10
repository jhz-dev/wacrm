-- ============================================================
-- 067_payment_links_idempotency
--
-- H5c fix-round sobre 065/066 (cadena H, M1 bloqueante pre-dinero
-- real + L2):
--
--  M1) Idempotencia del POST /api/wompi/payment-links: un doble
--      click o un retry de red NO debe crear dos links en Wompi con
--      plata real de por medio. El panel genera un `request_id`
--      (crypto.randomUUID) por apertura de formulario y la ruta hace
--      lookup-before-create por (account_id, request_id); el UNIQUE
--      es el último cinturón ante carreras concurrentes (dos POST
--      simultáneos que pasan el lookup): el perdedor del insert
--      re-lee la fila ganadora y la devuelve. NULLs no colisionan en
--      Postgres → las filas legacy (request_id NULL) coexisten sin
--      cambios.
--
--  L2) `sent_at`: cuándo se entregó el link al chat (sent:true).
--      Created ≠ delivered: un link creado pero no enviado (contacto
--      sin conversación, fallo de Meta) queda con sent_at NULL —
--      rastreabilidad para soporte y para el futuro re-intento.
--
-- Idempotent — safe to re-run: columnas con IF NOT EXISTS y la
-- constraint se dropea antes de recrear.
-- ============================================================

-- ============================================================
-- M1: request_id + unicidad por cuenta
-- ============================================================
ALTER TABLE payment_links
  ADD COLUMN IF NOT EXISTS request_id UUID;

ALTER TABLE payment_links
  DROP CONSTRAINT IF EXISTS uq_payment_links_account_request;
ALTER TABLE payment_links
  ADD CONSTRAINT uq_payment_links_account_request UNIQUE (account_id, request_id);

-- ============================================================
-- L2: sent_at (entrega efectiva al chat, nullable)
-- ============================================================
ALTER TABLE payment_links
  ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ;
