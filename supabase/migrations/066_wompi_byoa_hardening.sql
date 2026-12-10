-- ============================================================
-- 066_wompi_byoa_hardening
--
-- H2 fix-round sobre 065 (code review, cadena H):
--
--  M1) `wompi_configs` SELECT era viewer+. RLS opera por filas, no
--      por columnas: cualquier viewer podía leer `private_key_enc` /
--      `webhook_secret_enc` (ciphertext) directo por PostgREST. La
--      app NO necesita esa política — getWompiConfig()/
--      setWompiConfig() operan vía supabaseAdmin() y la vista segura
--      ya stripea todo server-side. Se endurece a admin+.
--
--      Deuda preexistente (NO tocada acá): ai_configs (029) mantiene
--      SELECT viewer+ sobre columnas cifradas (`api_key`,
--      `embeddings_api_key`). Mismo problema estructural; queda
--      documentada para una migración de hardening futura.
--
--  M3) `gateway_link_id` es la clave de reconciliación de webhooks:
--      UNIQUE por cuenta para que un retry/duplicado no genere dos
--      filas locales del mismo link.
--
--  L2) `payment_links` no tenía updated_at: se agrega la columna +
--      trigger compartido (patrón del repo,
--      update_updated_at_column()).
--
-- Idempotent — safe to re-run: la política y el trigger se dropean
-- antes de recrear, índice y columna usan IF NOT EXISTS.
-- ============================================================

-- ============================================================
-- M1: wompi_configs SELECT → admin+ (settings-class endurecida;
--     el ciphertext jamás debe ser legible por viewers vía PostgREST)
-- ============================================================
DROP POLICY IF EXISTS wompi_configs_select ON wompi_configs;
CREATE POLICY wompi_configs_select ON wompi_configs FOR SELECT
  USING (is_account_member(account_id, 'admin'));

-- ============================================================
-- M3: reconciliación única por cuenta
-- ============================================================
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_links_account_gateway
  ON payment_links(account_id, gateway_link_id);

-- ============================================================
-- L2: payment_links.updated_at + trigger compartido
-- ============================================================
ALTER TABLE payment_links
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

DROP TRIGGER IF EXISTS set_updated_at ON payment_links;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON payment_links
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
