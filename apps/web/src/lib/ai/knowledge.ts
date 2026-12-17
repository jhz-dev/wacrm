import type { SupabaseClient } from '@supabase/supabase-js'
import type { AiConfig, EmbeddingsConfig } from './types'
import { AiError } from './types'
import { chunkText } from './chunk'
import { embedTexts, toVectorLiteral } from './embeddings'
import { getT } from '@/lib/i18n/translate'

const t = getT('LibErrors')

// ============================================================
// Knowledge base: ingest (chunk + optionally embed) and hybrid
// retrieve (semantic when an embeddings config is present, topped up with
// lexical full-text search).
// ============================================================

/** The pgvector column is `vector(4096)` (migration 086). Providers with
 *  a smaller native size (e.g. BYOK OpenAI 1536) are zero-padded: for
 *  cosine distance, appending zeros to both the stored vector and the
 *  query leaves dot product and norms unchanged, so similarity is
 *  identical while the column dimension constraint is satisfied. */
export const KNOWLEDGE_VECTOR_DIMS = 4096

export interface IngestResult {
  keywordOnly: boolean
  embedError: unknown
}

const CHUNK_DELETE_BATCH = 100

interface MatchRow {
  id: string
  content: string
}

/** Format an embedding for the knowledge chunk column, padding shorter
 *  vectors with zeros up to the column dimension. */
export function toKnowledgeVectorLiteral(embedding: number[]): string {
  if (embedding.length === KNOWLEDGE_VECTOR_DIMS) {
    return toVectorLiteral(embedding)
  }
  if (embedding.length > KNOWLEDGE_VECTOR_DIMS) {
    throw new AiError(
      t('ai.embeddingsDimMismatch', {
        expected: KNOWLEDGE_VECTOR_DIMS,
        actual: embedding.length,
      }),
      { code: 'embeddings_dim_mismatch' },
    )
  }
  const padded = embedding.concat(
    new Array<number>(KNOWLEDGE_VECTOR_DIMS - embedding.length).fill(0),
  )
  return toVectorLiteral(padded)
}

/**
 * Whether a document's stored embedding metadata differs from the
 * currently configured provider/model (or it was never embedded).
 */
export function isDocumentStale(
  doc: { embedding_model?: string | null; embedding_dims?: number | null },
  config: EmbeddingsConfig,
): boolean {
  return (
    doc.embedding_model !== config.model ||
    doc.embedding_dims !== config.dimensions
  )
}

/**
 * (Re)build the chunks for one document. Re-chunks the content and —
 * when an embeddings config is present — embeds each chunk. Runs under
 * whatever client the caller passes (service-role for ingest routes).
 *
 * A failed embed never stops chunks from being stored: they go in with
 * `embedding NULL` so lexical search works, and the document metadata is
 * cleared so stale detection/reindex knows it isn't semantically
 * indexed.
 */
export async function ingestDocument(
  db: SupabaseClient,
  accountId: string,
  config: Pick<AiConfig, 'embeddings'>,
  documentId: string,
  content: string,
): Promise<IngestResult> {
  const chunks = chunkText(content)
  const embeddingsConfig = config.embeddings ?? null

  // Embed if configured, but DON'T let an embedding failure stop the
  // chunks from being stored: a failed embed must still leave the
  // document searchable lexically.
  let embeddings: number[][] | null = null
  let embeddingLiterals: (string | null)[] | null = null
  let embedError: unknown = null
  if (embeddingsConfig && chunks.length > 0) {
    try {
      const vectors = await embedTexts(embeddingsConfig, chunks, { accountId })
      embeddingLiterals = vectors.map((v) => toKnowledgeVectorLiteral(v))
      embeddings = vectors
    } catch (err) {
      embedError = err
    }
  }

  const { data: previousChunks, error: listErr } = await db
    .from('ai_knowledge_chunks')
    .select('id')
    .eq('document_id', documentId)
  if (listErr) throw listErr

  if (chunks.length > 0) {
    const rows = chunks.map((content, i) => ({
      document_id: documentId,
      account_id: accountId,
      chunk_index: i,
      content,
      embedding: embeddings && embeddingLiterals ? embeddingLiterals[i] : null,
    }))
    const { error: insErr } = await db.from('ai_knowledge_chunks').insert(rows)
    if (insErr) throw insErr
  }

  const previousIds = (previousChunks ?? []).map((row: { id: string }) => row.id)
  for (let i = 0; i < previousIds.length; i += CHUNK_DELETE_BATCH) {
    const { error: delErr } = await db
      .from('ai_knowledge_chunks')
      .delete()
      .in('id', previousIds.slice(i, i + CHUNK_DELETE_BATCH))
    if (delErr) throw delErr
  }

  // Record which embeddings model/dimensions produced this document's
  // chunks (or clear it when indexing degraded) so the KB UI can flag
  // stale documents after a provider/model switch.
  const { error: metaErr } = await db
    .from('ai_knowledge_documents')
    .update({
      embedding_model: embeddings ? embeddingsConfig!.model : null,
      embedding_dims: embeddings ? embeddingsConfig!.dimensions : null,
    })
    .eq('id', documentId)
    .eq('account_id', accountId)
  if (metaErr) throw metaErr

  return { keywordOnly: embedError !== null, embedError }
}

/**
 * Retrieve up to `k` knowledge excerpts relevant to `queryText`.
 *
 * Semantic-primary when an embeddings config is present (embed the
 * query → cosine-nearest chunks), then topped up with lexical full-text
 * matches to fill `k`. Lexical-only when there's no config. Best-effort:
 * any failure (no KB, embedding error, RPC error) degrades to fewer or
 * zero results and never throws into the draft / auto-reply path.
 *
 * The RPCs (migration 088) join `ai_knowledge_documents` and only return
 * chunks whose document `status = 'active'`, so `needs_review` content
 * stays out until an admin approves it via PATCH /api/ai/knowledge/[id].
 */
export async function retrieveKnowledge(
  db: SupabaseClient,
  accountId: string,
  config: Pick<AiConfig, 'embeddings'>,
  queryText: string,
  k = 5,
): Promise<string[]> {
  const query = queryText.trim()
  if (!query || k <= 0) return []

  // Skip everything when the account has no knowledge base — otherwise
  // every draft / auto-reply would pay for a query embedding + two RPCs
  // just to get []. One cheap indexed COUNT (head, no rows) instead of a
  // paid embeddings call on the hot path.
  try {
    const { count, error } = await db
      .from('ai_knowledge_chunks')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', accountId)
    if (error || !count) return []
  } catch {
    return []
  }

  const picked = new Map<string, string>() // id → content, preserves order
  const embeddingsConfig = config.embeddings ?? null

  // Semantic path.
  if (embeddingsConfig) {
    try {
      const [queryEmbedding] = await embedTexts(embeddingsConfig, [query], { accountId })
      if (queryEmbedding) {
        const { data, error } = await db.rpc('match_ai_knowledge_semantic', {
          p_account_id: accountId,
          p_query_embedding: toKnowledgeVectorLiteral(queryEmbedding),
          p_match_count: k,
        })
        if (!error && Array.isArray(data)) {
          for (const row of data as MatchRow[]) picked.set(row.id, row.content)
        }
      }
    } catch (err) {
      console.error('[ai knowledge] semantic retrieval failed, falling back to FTS:', err)
    }
  }

  // Lexical top-up (also the sole path when there's no embeddings config).
  if (picked.size < k) {
    try {
      const { data, error } = await db.rpc('match_ai_knowledge_fts', {
        p_account_id: accountId,
        p_query: query,
        p_match_count: k,
      })
      if (!error && Array.isArray(data)) {
        for (const row of data as MatchRow[]) {
          if (picked.size >= k) break
          if (!picked.has(row.id)) picked.set(row.id, row.content)
        }
      }
    } catch (err) {
      console.error('[ai knowledge] lexical retrieval failed:', err)
    }
  }

  return Array.from(picked.values()).slice(0, k)
}
