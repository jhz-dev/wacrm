// ============================================================
// Knowledge base document metadata — client-safe constants.
//
// Kept out of `knowledge.ts` (which pulls server-only embeddings/SSRF
// code) so onboarding/client validation modules and UI components can
// import the allowed source/status values without dragging `node:dns`
// into the client bundle.
// ============================================================

export const KNOWLEDGE_DOCUMENT_SOURCES = [
  'manual',
  'onboarding_description',
  'onboarding_qa',
  'upload',
  'vertical_seed',
  'web',
] as const;
export type KnowledgeDocumentSource =
  (typeof KNOWLEDGE_DOCUMENT_SOURCES)[number];

export const KNOWLEDGE_DOCUMENT_STATUSES = [
  'active',
  'needs_review',
  'archived',
] as const;
export type KnowledgeDocumentStatus =
  (typeof KNOWLEDGE_DOCUMENT_STATUSES)[number];

export function isKnowledgeDocumentSource(
  value: unknown,
): value is KnowledgeDocumentSource {
  return (
    typeof value === 'string' &&
    (KNOWLEDGE_DOCUMENT_SOURCES as readonly string[]).includes(value)
  );
}

export function isKnowledgeDocumentStatus(
  value: unknown,
): value is KnowledgeDocumentStatus {
  return (
    typeof value === 'string' &&
    (KNOWLEDGE_DOCUMENT_STATUSES as readonly string[]).includes(value)
  );
}
