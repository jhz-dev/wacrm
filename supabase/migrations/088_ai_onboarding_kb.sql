-- ============================================================
-- 088_ai_onboarding_kb.sql — onboarding "tu negocio" + revisión de KB
--
-- Expand-only / aditiva:
--  - `ai_knowledge_documents` suma metadata de origen y estado de
--    revisión:
--      * `source`      ('manual' | 'onboarding_description' |
--                       'onboarding_qa' | 'upload' | 'vertical_seed')
--      * `source_ref`  referencia libre del origen (campo de Q&A,
--                      storage path del upload)
--      * `status`      ('active' | 'needs_review' | 'archived'),
--                      default 'active' para que todo lo existente siga
--                      recuperándose sin backfill manual
--      * `reviewed_at` cuándo un admin aprobó el documento
--  - Los RPCs de retrieval (`match_ai_knowledge_fts` y
--    `match_ai_knowledge_semantic`) hacen JOIN con el documento y solo
--    devuelven chunks cuyo `status = 'active'`: lo extraído/parseado
--    que quedó en `needs_review` no entra al prompt hasta que un
--    admin lo aprueba.
--  - Bucket privado `ai-knowledge` (2 MB, PDF/texto/Markdown). La
--    subida la hace la API route con service role; no hay policies de
--    storage para clientes (lectura/escritura directa imposible).
--  - `ai_configs.auto_reply_max_per_conversation` amplía su CHECK de
--    1..20 a 1..200 (los planes nuevos usan topes por conversación más
--    altos; columna consumida por S5/S6).
--  - `conversations.ai_disable_reason` ('quota' | 'handoff' | 'manual')
--    nullable (se llena cuando el bot deja de auto-responder; S5/S6).
--
-- RLS de tablas existentes sin cambios: `ai_knowledge_documents` y
-- `ai_knowledge_chunks` conservan sus policies (members leen, admin+
-- escriben). Los RPCs conservan SECURITY INVOKER y sus grants.
--
-- Idempotente — safe to run multiple times.
-- Rollback (manual): dejar de usar las columnas/bucket; no hay DROP en
-- esta migración (expand-only).
-- ============================================================

-- ============================================================
-- 1. Metadata de origen y estado en ai_knowledge_documents
-- ============================================================
ALTER TABLE ai_knowledge_documents
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual';

ALTER TABLE ai_knowledge_documents
  DROP CONSTRAINT IF EXISTS ai_knowledge_documents_source_check;

ALTER TABLE ai_knowledge_documents
  ADD CONSTRAINT ai_knowledge_documents_source_check
  CHECK (source IN (
    'manual',
    'onboarding_description',
    'onboarding_qa',
    'upload',
    'vertical_seed'
  ));

ALTER TABLE ai_knowledge_documents
  ADD COLUMN IF NOT EXISTS source_ref text;

ALTER TABLE ai_knowledge_documents
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';

ALTER TABLE ai_knowledge_documents
  DROP CONSTRAINT IF EXISTS ai_knowledge_documents_status_check;

ALTER TABLE ai_knowledge_documents
  ADD CONSTRAINT ai_knowledge_documents_status_check
  CHECK (status IN ('active', 'needs_review', 'archived'));

ALTER TABLE ai_knowledge_documents
  ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;

-- Backfill defensivo: filas existentes (o creadas antes de esta
-- migración) quedan activas y con origen manual. La default NOT NULL ya
-- cubre el replay limpio; esto protege re-ejecuciones sobre bases con
-- datos históricos.
UPDATE ai_knowledge_documents
  SET status = 'active'
  WHERE status IS NULL OR status = '';

UPDATE ai_knowledge_documents
  SET source = 'manual'
  WHERE source IS NULL OR source = '';

CREATE INDEX IF NOT EXISTS ai_knowledge_documents_account_status_idx
  ON ai_knowledge_documents (account_id, status);

-- ============================================================
-- 2. Retrieval: solo documentos active
--
-- `match_ai_knowledge_fts` conserva el cuerpo de 053 (cualquier término
-- del query) y suma el JOIN al documento con status active.
-- SECURITY INVOKER + grants explícitos se mantienen.
-- ============================================================
CREATE OR REPLACE FUNCTION public.match_ai_knowledge_fts(
  p_account_id  uuid,
  p_query       text,
  p_match_count integer
)
RETURNS TABLE (id uuid, content text, rank real) AS $$
  WITH any_term AS (
    SELECT string_agg(
             '''' || replace(replace(lexeme, '\', '\\'), '''', '''''') || '''',
             ' | '
           )::tsquery AS query
    FROM unnest(tsvector_to_array(to_tsvector('simple', coalesce(p_query, '')))) AS lexeme
  )
  SELECT c.id,
         c.content,
         ts_rank(c.fts, any_term.query) AS rank
  FROM ai_knowledge_chunks c
  JOIN ai_knowledge_documents d
    ON d.id = c.document_id
   AND d.account_id = p_account_id
  CROSS JOIN any_term
  WHERE any_term.query IS NOT NULL
    AND c.account_id = p_account_id
    AND d.status = 'active'
    AND c.fts @@ any_term.query
  ORDER BY rank DESC
  LIMIT GREATEST(p_match_count, 0);
$$ LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public;

REVOKE ALL ON FUNCTION public.match_ai_knowledge_fts(uuid, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.match_ai_knowledge_fts(uuid, text, integer) TO authenticated, service_role;

-- `match_ai_knowledge_semantic` conserva vector(4096) de 086 y suma el
-- mismo filtro de status active. SECURITY INVOKER + grants explícitos.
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
  JOIN ai_knowledge_documents d
    ON d.id = c.document_id
   AND d.account_id = p_account_id
  WHERE c.account_id = p_account_id
    AND d.status = 'active'
    AND c.embedding IS NOT NULL
  ORDER BY c.embedding <=> p_query_embedding::vector(4096)
  LIMIT GREATEST(p_match_count, 0);
$$ LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public;

REVOKE ALL ON FUNCTION public.match_ai_knowledge_semantic(uuid, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.match_ai_knowledge_semantic(uuid, text, integer) TO authenticated, service_role;

-- ============================================================
-- 3. Bucket privado para uploads de la KB (onboarding / KB UI)
--
-- `public = false`: los archivos nunca se exponen por URL pública. La
-- única escritura es la API route con service role (que además valida
-- 2 MB / mime / cupo por cuenta); no se crean policies en
-- storage.objects, así que authenticated/anon no acceden directo.
-- ============================================================
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'ai-knowledge',
  'ai-knowledge',
  FALSE,
  2097152, -- 2 MB
  ARRAY[
    'application/pdf',
    'text/plain',
    'text/markdown',
    'text/x-markdown'
  ]
)
ON CONFLICT (id) DO UPDATE
SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- ============================================================
-- 4. CHECK de tope por conversación 1..200
-- ============================================================
ALTER TABLE ai_configs
  DROP CONSTRAINT IF EXISTS ai_configs_auto_reply_max_per_conversation_check;

ALTER TABLE ai_configs
  ADD CONSTRAINT ai_configs_auto_reply_max_per_conversation_check
  CHECK (auto_reply_max_per_conversation BETWEEN 1 AND 200);

-- ============================================================
-- 5. Motivo por el que el bot dejó de auto-responder
-- ============================================================
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS ai_disable_reason text;

ALTER TABLE conversations
  DROP CONSTRAINT IF EXISTS conversations_ai_disable_reason_check;

ALTER TABLE conversations
  ADD CONSTRAINT conversations_ai_disable_reason_check
  CHECK (ai_disable_reason IS NULL OR ai_disable_reason IN ('quota', 'handoff', 'manual'));
