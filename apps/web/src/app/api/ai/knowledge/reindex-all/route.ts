import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { resolveEmbeddingsConfig } from '@/lib/ai/config'
import { ingestDocument, isDocumentStale } from '@/lib/ai/knowledge'
import type { EmbeddingsConfig } from '@/lib/ai/types'

// Manual/operator-driven global KB reindex after an embeddings provider
// change (e.g. migration 095 invalidated legacy qwen3-embedding docs).
// Reuses the cron auth pattern: `x-cron-secret` compared against
// `AI_REINDEX_CRON_SECRET` (fallback `AUTOMATION_CRON_SECRET`) with
// timingSafeEqual (503 if neither is set, 401 on mismatch). No rate limit: the secret is the gate and the job is
// idempotent/resumable via cursor.
export const maxDuration = 60

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 50
const SCAN_PAGE_SIZE = 100
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

interface DocRow {
  id: string
  account_id: string
  content: string
  embedding_model: string | null
  embedding_dims: number | null
}

interface Cursor {
  accountId: string
  id: string
}

interface SkippedAccount {
  account_id: string
  reason: 'corrupt_key' | 'not_configured' | 'config_error'
}

interface Candidate {
  doc: DocRow
  config: EmbeddingsConfig
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(
    JSON.stringify({ a: cursor.accountId, d: cursor.id }),
  ).toString('base64url')
}

function decodeCursor(raw: string): Cursor | null {
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, 'base64url').toString('utf8'),
    ) as { a?: unknown; d?: unknown }
    if (
      typeof parsed.a !== 'string' ||
      typeof parsed.d !== 'string' ||
      !UUID_RE.test(parsed.a) ||
      !UUID_RE.test(parsed.d)
    ) {
      return null
    }
    return { accountId: parsed.a, id: parsed.d }
  } catch {
    return null
  }
}

function errorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return 'error'
}

function parsePositiveInt(raw: unknown, fallback: number, max: number): number {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : NaN
  if (!Number.isFinite(value) || value < 1) return fallback
  return Math.min(max, Math.floor(value))
}

function parseBool(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase()
    return v === 'true' || v === '1'
  }
  return false
}

function fetchDocsPage(
  admin: ReturnType<typeof supabaseAdmin>,
  cursor: Cursor | null,
  pageSize: number,
) {
  let query = admin
    .from('ai_knowledge_documents')
    .select('id, account_id, content, embedding_model, embedding_dims')
    .order('account_id', { ascending: true })
    .order('id', { ascending: true })
  if (cursor) {
    query = query.or(
      `account_id.gt.${cursor.accountId},and(account_id.eq.${cursor.accountId},id.gt.${cursor.id})`,
    )
  }
  return query.limit(pageSize)
}

export async function POST(request: Request) {
  const expected =
    process.env.AI_REINDEX_CRON_SECRET?.trim() ||
    process.env.AUTOMATION_CRON_SECRET?.trim() ||
    null
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  }
  const supplied = request.headers.get('x-cron-secret') ?? ''
  const suppliedBuf = Buffer.from(supplied)
  const expectedBuf = Buffer.from(expected)
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const url = new URL(request.url)
    const body = await request.json().catch(() => null)
    const bodyObj =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {}

    const limit = parsePositiveInt(
      bodyObj.limit ?? url.searchParams.get('limit'),
      DEFAULT_LIMIT,
      MAX_LIMIT,
    )
    const dryRun = parseBool(
      bodyObj.dry_run ?? url.searchParams.get('dry_run'),
    )
    const rawCursor =
      typeof bodyObj.cursor === 'string'
        ? bodyObj.cursor
        : (url.searchParams.get('cursor') ?? '')
    let startCursor: Cursor | null = null
    if (rawCursor.trim()) {
      startCursor = decodeCursor(rawCursor.trim())
      if (!startCursor) {
        return NextResponse.json({ error: 'invalid cursor' }, { status: 400 })
      }
    }

    const admin = supabaseAdmin()
    const resolutionCache = new Map<
      string,
      {
        config: EmbeddingsConfig | null
        skipReason: SkippedAccount['reason'] | null
      }
    >()
    const skippedMap = new Map<string, SkippedAccount['reason']>()

    async function resolveForAccount(accountId: string) {
      const cached = resolutionCache.get(accountId)
      if (cached) return cached
      let entry: {
        config: EmbeddingsConfig | null
        skipReason: SkippedAccount['reason'] | null
      }
      try {
        const resolution = await resolveEmbeddingsConfig(admin, accountId)
        if (resolution.corrupt) {
          entry = { config: null, skipReason: 'corrupt_key' }
        } else if (!resolution.config) {
          entry = { config: null, skipReason: 'not_configured' }
        } else {
          entry = { config: resolution.config, skipReason: null }
        }
      } catch {
        entry = { config: null, skipReason: 'config_error' }
      }
      resolutionCache.set(accountId, entry)
      if (entry.skipReason) {
        skippedMap.set(accountId, entry.skipReason)
      }
      return entry
    }

    const candidates: Candidate[] = []
    let scanCursor = startCursor
    let reachedEnd = false
    let stoppedAtLimit = false
    let lastCandidateCursor: Cursor | null = null

    while (candidates.length < limit && !reachedEnd) {
      const { data, error } = await fetchDocsPage(
        admin,
        scanCursor,
        SCAN_PAGE_SIZE,
      )
      if (error) {
        console.error('[ai/knowledge/reindex-all] document scan failed')
        return NextResponse.json({ error: 'internal error' }, { status: 500 })
      }
      const page = (data ?? []) as DocRow[]
      if (page.length === 0) {
        reachedEnd = true
        break
      }

      for (const doc of page) {
        scanCursor = { accountId: doc.account_id, id: doc.id }
        const resolution = await resolveForAccount(doc.account_id)
        if (!resolution.config || resolution.skipReason) continue
        if (!isDocumentStale(doc, resolution.config)) continue
        candidates.push({ doc, config: resolution.config })
        lastCandidateCursor = { accountId: doc.account_id, id: doc.id }
        if (candidates.length >= limit) {
          stoppedAtLimit = true
          break
        }
      }

      if (page.length < SCAN_PAGE_SIZE && !stoppedAtLimit) {
        reachedEnd = true
      }
    }

    const touchedAccounts = new Set<string>()
    const failed: string[] = []
    const keywordOnly: string[] = []
    let reindexed = 0

    for (const { doc } of candidates) touchedAccounts.add(doc.account_id)

    if (!dryRun) {
      for (const { doc, config } of candidates) {
        try {
          const result = await ingestDocument(
            admin,
            doc.account_id,
            { embeddings: config },
            doc.id,
            doc.content,
          )
          reindexed += 1
          if (result.keywordOnly) {
            keywordOnly.push(doc.id)
            console.error(
              `[ai/knowledge/reindex-all] doc ${doc.id} keyword-only (account ${doc.account_id})`,
            )
          }
        } catch (err) {
          failed.push(doc.id)
          console.error(
            `[ai/knowledge/reindex-all] doc ${doc.id} failed (account ${doc.account_id}, code=${errorCode(err)})`,
          )
        }
      }
    }

    const nextCursor =
      stoppedAtLimit && lastCandidateCursor ? lastCandidateCursor : null

    // Count stale documents after this batch's cursor among accounts with
    // usable embeddings configs. Skipped accounts are excluded so the
    // runbook converges to remaining=0.
    let remaining = 0
    if (nextCursor) {
      let countCursor: Cursor | null = nextCursor
      let countDone = false
      while (!countDone) {
        const { data, error } = await fetchDocsPage(
          admin,
          countCursor,
          SCAN_PAGE_SIZE,
        )
        if (error) {
          console.error('[ai/knowledge/reindex-all] remaining count failed')
          return NextResponse.json({ error: 'internal error' }, { status: 500 })
        }
        const page = (data ?? []) as DocRow[]
        if (page.length === 0) {
          countDone = true
          break
        }
        for (const doc of page) {
          countCursor = { accountId: doc.account_id, id: doc.id }
          const resolution = await resolveForAccount(doc.account_id)
          if (!resolution.config || resolution.skipReason) continue
          if (isDocumentStale(doc, resolution.config)) remaining += 1
        }
        if (page.length < SCAN_PAGE_SIZE) countDone = true
      }
    }

    const skippedAccounts: SkippedAccount[] = [...skippedMap.entries()].map(
      ([account_id, reason]) => ({ account_id, reason }),
    )

    return NextResponse.json({
      success: failed.length === 0,
      dry_run: dryRun,
      accounts: touchedAccounts.size,
      processed: candidates.length,
      documents: candidates.length,
      reindexed,
      failed,
      keyword_only: keywordOnly,
      skipped_accounts: skippedAccounts,
      remaining,
      next_cursor: remaining > 0 && nextCursor ? encodeCursor(nextCursor) : null,
    })
  } catch {
    console.error('[ai/knowledge/reindex-all] unexpected error')
    return NextResponse.json({ error: 'internal error' }, { status: 500 })
  }
}
