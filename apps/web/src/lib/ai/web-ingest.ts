// ============================================================
// Ingesta de conocimiento desde el sitio web del negocio
// (server-only, change ai-web-ingest).
//
// Espeja `ingestBusinessKnowledge`: persiste + indexa best-effort un
// documento por página crawleada. Reglas:
//  - source='web', source_ref=URL de la página.
//  - status='needs_review' SIEMPRE: contenido externo no confiable;
//    no entra al prompt hasta que un admin lo active (RPCs de 088).
//  - title = título de la página; fallback host+path.
//  - content = "Contenido del sitio web <url>:\n<text>".
//  - Errores del crawl o de cada página se reportan en `errors` sin
//    lanzar; nunca se loguea contenido.
//
// Importa web-crawl (que importa ssrf/pinned-fetch → node:dns): solo
// puede importarse desde route handlers u otro código server-side.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import type { EmbeddingsConfig } from '@/lib/ai/types';
import type {
  BusinessDocumentRecord,
  BusinessIngestDocumentFn,
  BusinessIngestResult,
} from '@/lib/onboarding/business';
import { crawlWebsite, type WebCrawlOptions } from './web-crawl';

function fallbackPageTitle(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === '/' ? '' : parsed.pathname;
    return `${parsed.host}${path}`.slice(0, 200);
  } catch {
    return url.slice(0, 200);
  }
}

/**
 * Crawlea `rootUrl` (acotado) e ingesta una página = un documento
 * `needs_review` en `ai_knowledge_documents`. Best-effort por página:
 * un fallo de insert/ingest se reporta en `errors` y el resto sigue.
 */
export async function ingestWebKnowledge(args: {
  db: SupabaseClient;
  accountId: string;
  userId: string | null;
  embeddings: EmbeddingsConfig | null;
  rootUrl: string;
  crawl?: WebCrawlOptions;
  ingestDocument: BusinessIngestDocumentFn;
}): Promise<BusinessIngestResult> {
  const crawlResult = await crawlWebsite(args.rootUrl, args.crawl);
  const documents: BusinessDocumentRecord[] = [];
  const errors: string[] = [...crawlResult.errors];
  let keywordOnly = false;

  for (const page of crawlResult.pages) {
    const title = page.title.trim() || fallbackPageTitle(page.url);
    const content = `Contenido del sitio web ${page.url}:\n${page.text}`;
    try {
      const { data: doc, error: insErr } = await args.db
        .from('ai_knowledge_documents')
        .insert({
          account_id: args.accountId,
          created_by: args.userId,
          title,
          content,
          source: 'web',
          source_ref: page.url,
          status: 'needs_review',
        })
        .select('id')
        .single();
      if (insErr || !doc) {
        errors.push(
          `${page.url}: ${insErr ? insErr.message : 'insert devolvió fila vacía'}`,
        );
        continue;
      }
      const record: BusinessDocumentRecord = {
        id: doc.id as string,
        title,
        source: 'web',
        source_ref: page.url,
        status: 'needs_review',
      };
      documents.push(record);
      try {
        const ingest = await args.ingestDocument(
          args.db,
          args.accountId,
          { embeddings: args.embeddings },
          record.id,
          content,
        );
        if (ingest.keywordOnly) keywordOnly = true;
      } catch (err) {
        errors.push(
          `${page.url}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } catch (err) {
      errors.push(
        `${page.url}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (!args.embeddings && documents.length > 0) keywordOnly = true;
  return { documents, keywordOnly, errors };
}
