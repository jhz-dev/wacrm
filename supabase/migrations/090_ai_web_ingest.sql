-- ============================================================
-- 090_ai_web_ingest.sql — onboarding: source 'web' en la KB
--
-- Expand-only / aditiva:
--  - Amplía el CHECK de `ai_knowledge_documents.source` para aceptar
--    `'web'` (documentos creados por el crawl acotado del sitio web
--    desde el onboarding). Nacen siempre `status = 'needs_review'`
--    (contenido externo no confiable: el admin lo revisa/activa antes
--    de que la IA lo use; los RPCs de retrieval de 088 solo devuelven
--    documentos `active`).
--  - Idempotente: DROP CONSTRAINT IF EXISTS + ADD CONSTRAINT con la
--    lista completa de sources de 088 más `'web'`.
--
-- Rollback (manual): dejar de usar `source = 'web'`; no hay DROP de
-- datos ni columnas. Revertir el CHECK exigiría borrar/archivar antes
-- los documentos con source='web'.
-- ============================================================

ALTER TABLE ai_knowledge_documents
  DROP CONSTRAINT IF EXISTS ai_knowledge_documents_source_check;

ALTER TABLE ai_knowledge_documents
  ADD CONSTRAINT ai_knowledge_documents_source_check
  CHECK (source IN (
    'manual',
    'onboarding_description',
    'onboarding_qa',
    'upload',
    'vertical_seed',
    'web'
  ));
