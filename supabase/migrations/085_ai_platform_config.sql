-- ============================================================
-- 085_ai_platform_config.sql — key de plataforma + BYOK "avanzado"
--
-- Expand-only / aditiva:
--  - `ai_configs.ai_mode` ('platform' default | 'byok') decide si la
--    cuenta usa la key de plataforma (env server-only, AI_PLATFORM_*) o
--    su propia key cifrada en `api_key`.
--  - `api_key` pasa a nullable: las cuentas en modo plataforma no
--    guardan una key propia.
--  - `embedding_model` / `embedding_dims` preparan embeddings
--    parametrizados (consumidos en el slice de embeddings).
--
-- Con AI_PLATFORM_ENABLED off/unset la app ignora ai_mode y mantiene el
-- camino BYOK legacy (rollback). Las cuentas que ya tenían una key
-- propia se marcan 'byok' para no cambiarles el proveedor al activar el
-- flag; las filas nuevas (y las que no tienen key) quedan en 'platform'.
-- ============================================================

ALTER TABLE ai_configs
  ADD COLUMN IF NOT EXISTS ai_mode text NOT NULL DEFAULT 'platform';

ALTER TABLE ai_configs
  DROP CONSTRAINT IF EXISTS ai_configs_ai_mode_check;

ALTER TABLE ai_configs
  ADD CONSTRAINT ai_configs_ai_mode_check
  CHECK (ai_mode IN ('platform', 'byok'));

ALTER TABLE ai_configs
  ALTER COLUMN api_key DROP NOT NULL;

ALTER TABLE ai_configs
  ADD COLUMN IF NOT EXISTS embedding_model text;

ALTER TABLE ai_configs
  ADD COLUMN IF NOT EXISTS embedding_dims int;

UPDATE ai_configs
  SET ai_mode = 'byok'
  WHERE ai_mode = 'platform'
    AND api_key IS NOT NULL
    AND btrim(api_key) <> '';
