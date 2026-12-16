-- ============================================================
-- 095_ai_provider_commercial.sql — atribución/costo de IA + KB stale
--
-- Expand-only e idempotente. Se aplica sobre la DB con la última
-- migración 094. Backward compatible: las filas legacy de
-- `ai_usage_log` quedan con las columnas nuevas en NULL/false.
--
-- 1) Atribución real y costo estimado por llamada LLM:
--    - source: 'platform' | 'byok' (NULL en filas legacy)
--    - provider_used: vendor real (openrouter/mistral/openai/nan/...)
--    - fallback_used: si el turno lo sirvió el fallback de plataforma
--    - cost_usd / cost_cop / usd_cop_rate: estimación persistida con
--      las tarifas configurables al momento de la llamada.
--    `provider` se mantiene como el adapter ('openai', 'anthropic',
--    'openai_compatible'); el CHECK existente de 046 no cambia.
--
-- 2) Invalida embeddings legacy de la KB generados con
--    qwen3-embedding / 4096 dims. Los chunks quedan con embedding NULL
--    (búsqueda lexical FTS sigue funcionando) y el documento queda
--    stale (embedding_model/dims NULL) para reindexarlo con la config
--    comercial actual (text-embedding-3-small / 1536, zero-padded a
--    4096 en la columna). Los docs ya generados con
--    text-embedding-3-small 1536 (BYOK) siguen válidos.
--    Idempotente y seguro sobre DB limpia (0 filas).
--
-- Rollback (manual): las columnas nuevas son aditivas y el código
-- viejo las ignora. Si se vuelve a qwen3-embedding 4096, re-indexar la
-- KB con la config legacy (POST /api/ai/knowledge/reindex o
-- reindex-all) para regenerar vectores.
-- ============================================================

-- 1) Columnas de atribución y costo en ai_usage_log.
ALTER TABLE ai_usage_log
  ADD COLUMN IF NOT EXISTS source text;

ALTER TABLE ai_usage_log
  ADD COLUMN IF NOT EXISTS provider_used text;

ALTER TABLE ai_usage_log
  ADD COLUMN IF NOT EXISTS fallback_used boolean NOT NULL DEFAULT false;

ALTER TABLE ai_usage_log
  ADD COLUMN IF NOT EXISTS cost_usd numeric(14,8);

ALTER TABLE ai_usage_log
  ADD COLUMN IF NOT EXISTS cost_cop numeric(16,4);

ALTER TABLE ai_usage_log
  ADD COLUMN IF NOT EXISTS usd_cop_rate numeric(12,4);

-- CHECK de source: drop/add idempotente para poder re-aplicar la
-- migración. Las filas legacy (source NULL) siguen siendo válidas.
ALTER TABLE ai_usage_log
  DROP CONSTRAINT IF EXISTS ai_usage_log_source_check;
ALTER TABLE ai_usage_log
  ADD CONSTRAINT ai_usage_log_source_check
  CHECK (source IS NULL OR source IN ('platform', 'byok'));

-- 2) Invalidar embeddings legacy qwen3-embedding / 4096.
--    Primero los chunks (necesita la metadata del doc todavía intacta),
--    luego la metadata del documento para marcarlo stale/reindexable.
UPDATE ai_knowledge_chunks c
SET embedding = NULL
WHERE c.embedding IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM ai_knowledge_documents d
    WHERE d.id = c.document_id
      AND (
        d.embedding_model = 'qwen3-embedding'
        OR (
          d.embedding_dims = 4096
          AND d.embedding_model IS DISTINCT FROM 'text-embedding-3-small'
        )
      )
  );

UPDATE ai_knowledge_documents
SET embedding_model = NULL,
    embedding_dims = NULL
WHERE embedding_model = 'qwen3-embedding'
   OR (
     embedding_dims = 4096
     AND embedding_model IS DISTINCT FROM 'text-embedding-3-small'
   );
