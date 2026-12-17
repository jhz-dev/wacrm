import { NextResponse } from 'next/server'
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { resolveEmbeddingsConfig } from '@/lib/ai/config'
import {
  ingestDocument,
  isDocumentStale,
  type IngestResult,
} from '@/lib/ai/knowledge'
import { AiError } from '@/lib/ai/types'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

interface KnowledgeDocRow {
  id: string
  title: string
  updated_at: string
  embedding_model: string | null
  embedding_dims: number | null
  source: string
  source_ref: string | null
  status: string
  reviewed_at: string | null
}

/**
 * GET /api/ai/knowledge
 *
 * List the account's knowledge-base documents (any member), flagging
 * documents embedded with a different model/dimensions than the current
 * embeddings config (`stale_document_ids`) so the UI can prompt a
 * reindex.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await getCurrentAccount()
    const { data, error } = await supabase
      .from('ai_knowledge_documents')
      .select(
        'id, title, updated_at, embedding_model, embedding_dims, source, source_ref, status, reviewed_at',
      )
      .eq('account_id', accountId)
      .order('updated_at', { ascending: false })
    if (error) {
      console.error('[ai/knowledge GET] error:', error)
      return NextResponse.json(
        { error: t('ai.knowledge.loadKbFailed') },
        { status: 500 },
      )
    }
    const { config: embeddings } = await resolveEmbeddingsConfig(
      supabase,
      accountId,
    )
    const documents = (data ?? []) as KnowledgeDocRow[]
    const staleDocumentIds = embeddings
      ? documents
          .filter((doc) => isDocumentStale(doc, embeddings))
          .map((doc) => doc.id)
      : []
    return NextResponse.json({
      documents,
      embeddings_configured: Boolean(embeddings),
      stale_document_ids: staleDocumentIds,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * POST /api/ai/knowledge  (admin+)
 *
 * Create a document, then chunk + (optionally) embed it. If indexing
 * fails the document is still saved so the admin can retry via reindex.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(`ai-kb:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    const title = typeof body?.title === 'string' ? body.title.trim() : ''
    const content = typeof body?.content === 'string' ? body.content.trim() : ''
    if (!title || !content) {
      return NextResponse.json(
        { error: t('ai.knowledge.titleContentRequired') },
        { status: 400 },
      )
    }

    const { data: doc, error } = await supabase
      .from('ai_knowledge_documents')
      .insert({
        account_id: accountId,
        created_by: userId,
        title,
        content,
        source: 'manual',
        source_ref: null,
        status: 'active',
      })
      .select('id')
      .single()
    if (error || !doc) {
      console.error('[ai/knowledge POST] insert error:', error)
      return NextResponse.json(
        { error: t('ai.knowledge.saveDocFailed') },
        { status: 500 },
      )
    }

    const { config: embeddings, corrupt } = await resolveEmbeddingsConfig(
      supabase,
      accountId,
    )
    let ingest: IngestResult
    try {
      ingest = await ingestDocument(
        supabase,
        accountId,
        { embeddings },
        doc.id,
        content,
      )
    } catch (err) {
      const message = err instanceof AiError ? err.message : t('ai.knowledge.indexingFailed')
      console.error('[ai/knowledge POST] ingest error:', err)
      return NextResponse.json(
        {
          success: true,
          id: doc.id,
          warning: t('ai.knowledge.savedNotIndexed', { message }),
        },
        { status: 200 },
      )
    }
    if (ingest.keywordOnly) {
      const message =
        ingest.embedError instanceof AiError
          ? ingest.embedError.message
          : t('ai.knowledge.indexingFailed')
      console.error('[ai/knowledge POST] embedding error:', ingest.embedError)
      return NextResponse.json({
        success: true,
        id: doc.id,
        keyword_only: true,
        warning: t('ai.knowledge.savedIndexFailed', { message }),
      })
    }

    if (corrupt) {
      return NextResponse.json({
        success: true,
        id: doc.id,
        warning:
          t('ai.knowledge.savedKeywordOnly'),
      })
    }
    return NextResponse.json({ success: true, id: doc.id })
  } catch (err) {
    return toErrorResponse(err)
  }
}
