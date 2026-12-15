-- ============================================================
-- 086_ai_embeddings_4096.sql — embeddings parametrizados a 4096 dims
--
-- Cambia la KB de `vector(1536)` (OpenAI text-embedding-3-small) a
-- `vector(4096)` (default de plataforma: NaN `qwen3-embedding`).
--
-- Verificación de pgvector (Supabase Cloud y replay local usan 0.8.2):
--  - `ALTER COLUMN ... TYPE vector(4096)` funciona, pero el cast directo
--    desde `vector(1536)` no existe: se dropea el índice HNSW viejo
--    ANTES del ALTER y se usa `USING` para anular las embeddings
--    existentes (la KB todavía está prácticamente vacía; sin backfill,
--    se re-embebe con POST /api/ai/knowledge/reindex).
--  - HNSW sobre `halfvec(4096)` NO es soportado en pgvector 0.8.2:
--    probado contra la extensión local 0.8.2, tanto
--    `CREATE INDEX ... USING hnsw (embedding::halfvec(4096) halfvec_cosine_ops)`
--    como la variante sobre columna `halfvec(4096)` fallan con:
--      ERROR: column cannot have more than 4000 dimensions for hnsw index
--    (el límite de HNSW es 4000 dims para `halfvec`, 2000 para `vector`).
--    Por eso 086 NO crea índice ANN: la búsqueda semántica usa scan
--    secuencial filtrado por `account_id` (ya indexado) + `LIMIT k`,
--    aceptable para KB chicas. Si pgvector sube el límite más adelante,
--    se puede agregar el índice en una migración nueva.
--  - `match_ai_knowledge_semantic` conserva SECURITY INVOKER (fix de
--    seguridad de 032: RLS `is_account_member` gobierna al rol
--    authenticated; service_role sigue funcionando) y su firma
--    `(uuid, text, integer)` para no romper grants ni callers RPC.
--
-- Columnas nuevas en `ai_knowledge_documents`:
--  - `embedding_model` / `embedding_dims`: qué modelo/dimensión generó
--    los chunks del doc; el reindex y la UI detectan docs stale cuando
--    difieren de la config actual.
--
-- Rollback (manual): dropear columnas nuevas y volver a `vector(1536)`
-- + HNSW `vector_cosine_ops` después de re-indexar con el modelo viejo.
-- ============================================================

-- 1) Dropear el índice HNSW viejo antes de tocar el tipo de columna.
DROP INDEX IF EXISTS ai_knowledge_chunks_embedding_idx;

-- 2) Cambiar la dimensión de la columna. El cast 1536 → 4096 no existe;
--    `USING` devuelve NULL para cada fila existente (no hay backfill).
--    Funciona igual sobre una DB limpia (0 filas) y con filas cargadas.
ALTER TABLE ai_knowledge_chunks
  ALTER COLUMN embedding TYPE vector(4096)
  USING CASE WHEN embedding IS NULL THEN NULL ELSE NULL::vector(4096) END;

-- 3) Dejar explícito que las embeddings viejas quedaron anuladas; se
--    regeneran con el modelo/dimensión actuales vía reindex.
UPDATE ai_knowledge_chunks
  SET embedding = NULL
  WHERE embedding IS NOT NULL;

-- 4) Metadatos de embeddings por documento para detectar docs stale.
ALTER TABLE ai_knowledge_documents
  ADD COLUMN IF NOT EXISTS embedding_model text;

ALTER TABLE ai_knowledge_documents
  ADD COLUMN IF NOT EXISTS embedding_dims int;

-- 5) RPC semántica con la nueva dimensión (misma firma y grants).
--    SECURITY INVOKER + filtro por account_id: mismo modelo de
--    aislamiento que la migración 032.
CREATE OR REPLACE FUNCTION public.match_ai_knowledge_semantic(
  p_account_id      uuid,
  p_query_embedding text,
  p_match_count     integer
)
RETURNS TABLE (id uuid, content text, distance real) AS $$
  SELECT c.id,
         c.content,
         (c.embedding <=> p_query_embedding::vector(4096)) AS distance
  FROM ai_knowledge_chunks c
  WHERE c.account_id = p_account_id
    AND c.embedding IS NOT NULL
  ORDER BY c.embedding <=> p_query_embedding::vector(4096)
  LIMIT GREATEST(p_match_count, 0);
$$ LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public;

REVOKE ALL ON FUNCTION public.match_ai_knowledge_semantic(uuid, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.match_ai_knowledge_semantic(uuid, text, integer) TO authenticated, service_role;
