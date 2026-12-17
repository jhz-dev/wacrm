import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import type { WebCrawlOptions } from "./web-crawl";
import { ingestWebKnowledge } from "./web-ingest";

function htmlResponse(
  body: string,
  init: { status?: number; contentType?: string } = {},
): Response {
  return new Response(body, {
    status: init.status ?? 200,
    headers: {
      "content-type": init.contentType ?? "text/html; charset=utf-8",
    },
  });
}

function makeFetcher(routes: Record<string, () => Response>) {
  const calls: string[] = [];
  const fetchImpl: NonNullable<WebCrawlOptions["fetchImpl"]> = async (url) => {
    calls.push(url);
    const handler = routes[url];
    return handler ? handler() : htmlResponse("not found", { status: 404 });
  };
  return { fetchImpl, calls };
}

function crawlOptions(
  fetchImpl: NonNullable<WebCrawlOptions["fetchImpl"]>,
): WebCrawlOptions {
  return {
    fetchImpl,
    isDeliverable: async () => true,
    pageTimeoutMs: 500,
    totalTimeoutMs: 2000,
  };
}

function makeFakeDb(options: { insertError?: boolean } = {}) {
  const inserted: Record<string, unknown>[] = [];
  let seq = 0;
  const db = {
    from: (table: string) => {
      if (table !== "ai_knowledge_documents") {
        throw new Error(`unexpected table ${table}`);
      }
      return {
        insert: (row: Record<string, unknown>) => {
          if (options.insertError) {
            return {
              select: () => ({
                single: async () => ({
                  data: null,
                  error: { message: "insert boom" },
                }),
              }),
            };
          }
          const id = `doc-${++seq}`;
          inserted.push({ ...row, id });
          return {
            select: () => ({
              single: async () => ({ data: { id }, error: null }),
            }),
          };
        },
      };
    },
  };
  return { db: db as unknown as SupabaseClient, inserted };
}

const EMBEDDINGS = {
  baseUrl: "https://emb.example/v1",
  apiKey: "k",
  model: "m",
  dimensions: 2,
};

describe("ingestWebKnowledge", () => {
  it("crea un doc source='web' needs_review por página con title fallback y contenido formateado", async () => {
    const { fetchImpl } = makeFetcher({
      "https://example.com/": () =>
        htmlResponse(
          `<html><head><title>Katyca Bakery</title></head><body><main>
            Pan artesanal <a href="/menu">Menú</a>
          </main></body></html>`,
        ),
      "https://example.com/menu": () =>
        htmlResponse(
          `<html><body><main>Menú del día: pan &amp; café</main></body></html>`,
        ),
    });
    const { db, inserted } = makeFakeDb();
    const ingestDocument = vi.fn(async () => ({
      keywordOnly: false,
      embedError: null,
    }));

    const result = await ingestWebKnowledge({
      db,
      accountId: "acc-1",
      userId: "user-1",
      embeddings: EMBEDDINGS,
      rootUrl: "https://example.com/",
      crawl: crawlOptions(fetchImpl),
      ingestDocument,
    });

    expect(result.errors).toEqual([]);
    expect(result.keywordOnly).toBe(false);
    expect(result.documents).toEqual([
      {
        id: "doc-1",
        title: "Katyca Bakery",
        source: "web",
        source_ref: "https://example.com/",
        status: "needs_review",
      },
      {
        id: "doc-2",
        title: "example.com/menu",
        source: "web",
        source_ref: "https://example.com/menu",
        status: "needs_review",
      },
    ]);
    expect(inserted).toHaveLength(2);
    expect(inserted[0]).toMatchObject({
      account_id: "acc-1",
      created_by: "user-1",
      title: "Katyca Bakery",
      source: "web",
      source_ref: "https://example.com/",
      status: "needs_review",
    });
    expect(inserted[0].content).toBe(
      "Contenido del sitio web https://example.com/:\nPan artesanal Menú",
    );
    expect(inserted[1].content).toBe(
      "Contenido del sitio web https://example.com/menu:\nMenú del día: pan & café",
    );
    expect(ingestDocument).toHaveBeenCalledTimes(2);
    expect(ingestDocument).toHaveBeenCalledWith(
      db,
      "acc-1",
      { embeddings: EMBEDDINGS },
      "doc-1",
      "Contenido del sitio web https://example.com/:\nPan artesanal Menú",
    );
  });

  it("sin embeddings marca keywordOnly", async () => {
    const { fetchImpl } = makeFetcher({
      "https://example.com/": () =>
        htmlResponse("<html><body><main>Hola</main></body></html>"),
    });
    const { db } = makeFakeDb();
    const result = await ingestWebKnowledge({
      db,
      accountId: "acc-1",
      userId: null,
      embeddings: null,
      rootUrl: "https://example.com/",
      crawl: crawlOptions(fetchImpl),
      ingestDocument: vi.fn(async () => ({
        keywordOnly: true,
        embedError: null,
      })),
    });
    expect(result.keywordOnly).toBe(true);
    expect(result.documents).toHaveLength(1);
    expect(result.documents[0].title).toBe("example.com");
  });

  it("best-effort: error de insert se reporta y las demás páginas siguen", async () => {
    const { fetchImpl } = makeFetcher({
      "https://example.com/": () =>
        htmlResponse(
          '<html><body><main>Raiz <a href="/b">B</a></main></body></html>',
        ),
      "https://example.com/b": () =>
        htmlResponse("<html><body><main>B</main></body></html>"),
    });
    const { db } = makeFakeDb({ insertError: true });
    const ingestDocument = vi.fn();
    const result = await ingestWebKnowledge({
      db,
      accountId: "acc-1",
      userId: null,
      embeddings: null,
      rootUrl: "https://example.com/",
      crawl: crawlOptions(fetchImpl),
      ingestDocument,
    });
    expect(result.documents).toEqual([]);
    expect(result.errors).toEqual([
      "https://example.com/: insert boom",
      "https://example.com/b: insert boom",
    ]);
    expect(ingestDocument).not.toHaveBeenCalled();
  });

  it("best-effort: error de ingest conserva el documento y reporta error", async () => {
    const { fetchImpl } = makeFetcher({
      "https://example.com/": () =>
        htmlResponse("<html><body><main>Hola</main></body></html>"),
    });
    const { db } = makeFakeDb();
    const result = await ingestWebKnowledge({
      db,
      accountId: "acc-1",
      userId: null,
      embeddings: EMBEDDINGS,
      rootUrl: "https://example.com/",
      crawl: crawlOptions(fetchImpl),
      ingestDocument: vi.fn(async () => {
        throw new Error("chunk insert failed");
      }),
    });
    expect(result.documents).toHaveLength(1);
    expect(result.documents[0].status).toBe("needs_review");
    expect(result.errors).toEqual([
      "https://example.com/: chunk insert failed",
    ]);
  });

  it("mergea errores del crawl (p. ej. una página 404) sin perder las demás", async () => {
    const { fetchImpl } = makeFetcher({
      "https://example.com/": () =>
        htmlResponse(
          '<html><body><main>Raiz <a href="/missing">Missing</a></main></body></html>',
        ),
      "https://example.com/missing": () =>
        htmlResponse("no", { status: 404 }),
    });
    const { db } = makeFakeDb();
    const result = await ingestWebKnowledge({
      db,
      accountId: "acc-1",
      userId: null,
      embeddings: null,
      rootUrl: "https://example.com/",
      crawl: crawlOptions(fetchImpl),
      ingestDocument: vi.fn(async () => ({
        keywordOnly: true,
        embedError: null,
      })),
    });
    expect(result.documents).toHaveLength(1);
    expect(result.errors).toEqual(["https://example.com/missing: HTTP 404"]);
  });

  it("si la raíz falla devuelve documents vacío y el error del crawl", async () => {
    const { fetchImpl } = makeFetcher({
      "https://example.com/": () =>
        htmlResponse("no", { status: 500 }),
    });
    const { db } = makeFakeDb();
    const result = await ingestWebKnowledge({
      db,
      accountId: "acc-1",
      userId: null,
      embeddings: null,
      rootUrl: "https://example.com/",
      crawl: crawlOptions(fetchImpl),
      ingestDocument: vi.fn(),
    });
    expect(result.documents).toEqual([]);
    expect(result.errors).toEqual(["https://example.com/: HTTP 500"]);
    expect(result.keywordOnly).toBe(false);
  });
});

describe("web-ingest server-only boundary", () => {
  const srcDir = join(process.cwd(), "src");
  const IMPORT_RE =
    /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'][^"']*(?:web-crawl|web-ingest)[^"']*["']/;

  function collect(relRoot: string): string[] {
    const root = join(srcDir, relRoot);
    return readdirSync(root).flatMap((entry) => {
      const full = join(root, entry);
      if (statSync(full).isDirectory()) return collect(relative(srcDir, full));
      if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry)) return [];
      return [full];
    });
  }

  it("módulos client-safe y componentes nunca importan web-crawl/web-ingest", () => {
    const files = [
      ...collect("components"),
      join(srcDir, "lib/onboarding/business.ts"),
      join(srcDir, "lib/onboarding/business-form.ts"),
    ];
    expect(files.length).toBeGreaterThan(0);
    const offenders = files
      .filter((file) => IMPORT_RE.test(readFileSync(file, "utf8")))
      .map((file) => relative(srcDir, file));
    expect(offenders).toEqual([]);
  });
});
