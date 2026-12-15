-- ============================================================
-- 087_ai_memory.sql — memoria del agente (resumen + hechos)
--
-- Expand-only / aditiva:
--  - `conversations` suma el resumen rotativo de la conversación:
--      * `ai_summary`             texto del resumen vigente
--      * `ai_summary_message_id`  uuid del último mensaje resumido
--                                 (watermark; sin FK para no perder el
--                                 puntero si se borra un mensaje viejo)
--      * `ai_summary_at`          cuándo se actualizó el resumen
--  - `ai_contact_memory`: hechos de largo plazo por contacto. Dedupe
--    por `UNIQUE(account_id, contact_id, fact_hash)` (hash del hecho
--    normalizado) para que la extracción haga upsert idempotente.
--    `account_id` y `contact_id` cascadean al borrar cuenta/contacto:
--    borrar un contacto purga toda su memoria.
--
-- RLS:
--  - SELECT para cualquier miembro de la cuenta (`is_account_member`).
--  - Sin policies de INSERT/UPDATE/DELETE: la escritura es solo del
--    service_role (webhook/extracción), nunca del cliente.
--  - Grants explícitos: authenticated solo SELECT; service_role ALL;
--    anon sin acceso.
--
-- Índice `(account_id, contact_id, updated_at DESC)` para leer los
-- hechos más recientes de un contacto en el armado de contexto.
--
-- Idempotente — safe to run multiple times.
-- Rollback (manual): dejar de escribir; down dropea ai_contact_memory
-- y las tres columnas de conversations.
-- ============================================================

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS ai_summary text;

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS ai_summary_message_id uuid;

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS ai_summary_at timestamptz;

CREATE TABLE IF NOT EXISTS ai_contact_memory (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id      uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  fact            text NOT NULL,
  fact_hash       text NOT NULL,
  source          text NOT NULL DEFAULT 'conversation'
                    CHECK (source IN ('conversation', 'manual')),
  confidence      real CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, contact_id, fact_hash)
);

CREATE INDEX IF NOT EXISTS idx_ai_contact_memory_account_contact_updated
  ON ai_contact_memory (account_id, contact_id, updated_at DESC);

ALTER TABLE ai_contact_memory ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_contact_memory_select ON ai_contact_memory;
CREATE POLICY ai_contact_memory_select ON ai_contact_memory FOR SELECT
  USING (is_account_member(account_id));

REVOKE ALL ON TABLE ai_contact_memory FROM anon, authenticated;
GRANT SELECT ON TABLE ai_contact_memory TO authenticated;
GRANT ALL ON TABLE ai_contact_memory TO service_role;
