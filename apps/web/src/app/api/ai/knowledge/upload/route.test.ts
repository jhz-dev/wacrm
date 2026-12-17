import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";

const h = vi.hoisted(() => ({
  role: "agent" as "viewer" | "agent" | "admin" | "owner",
  accountId: "acc-sesion",
  userId: "user-sesion",
  uploadCount: 0,
  countError: null as { message: string } | null,
  insertError: null as { message: string } | null,
  insertRows: [] as Record<string, unknown>[],
  uploadCalls: [] as {
    bucket: string;
    path: string;
    contentType: unknown;
  }[],
  removeCalls: [] as string[][],
  uploadError: null as { message: string } | null,
  filterCalls: [] as { col: string; val: unknown }[],
  extractedText: "Contenido de prueba",
  parseThrows: false,
  ingestCalls: [] as Record<string, unknown>[],
  keywordOnly: false,
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock("@/lib/auth/account", () => ({
  requireRole: async () => {
    if (h.role === "viewer") {
      const err = new Error("Forbidden") as Error & { status?: number };
      err.status = 403;
      throw err;
    }
    return {
      userId: h.userId,
      accountId: h.accountId,
      role: h.role,
      supabase: {},
    };
  },
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : "error" },
    status:
      typeof (err as { status?: unknown } | null)?.status === "number"
        ? (err as { status: number }).status
        : 500,
  }),
}));

vi.mock("@/lib/ai/config", () => ({
  resolveEmbeddingsConfig: async () => ({ config: null, corrupt: false }),
}));

vi.mock("@/lib/ai/upload-parse", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/upload-parse")>();
  return {
    ...actual,
    extractUploadText: async () => {
      if (h.parseThrows) throw new actual.UploadTextExtractionError();
      return h.extractedText;
    },
  };
});

vi.mock("@/lib/ai/knowledge", () => ({
  ingestDocument: async (
    _db: unknown,
    accountId: string,
    _cfg: unknown,
    documentId: string,
    content: string,
  ) => {
    h.ingestCalls.push({ accountId, documentId, content });
    return { keywordOnly: h.keywordOnly, embedError: null };
  },
}));

vi.mock("@/lib/ai/admin-client", () => ({
  supabaseAdmin: () => makeAdmin(),
}));

let seq = 0;

function makeAdmin() {
  return {
    from: (table: string) => {
      if (table !== "ai_knowledge_documents") {
        throw new Error(`unexpected table: ${table}`);
      }
      return {
        select: () => ({
          eq: (col: string, val: unknown) => {
            h.filterCalls.push({ col, val });
            return {
              eq: (col2: string, val2: unknown) => {
                h.filterCalls.push({ col: col2, val: val2 });
                return Promise.resolve({
                  count: h.uploadCount,
                  error: h.countError,
                });
              },
            };
          },
        }),
        insert: (row: Record<string, unknown>) => ({
          select: () => ({
            single: async () => {
              if (h.insertError) {
                return { data: null, error: h.insertError };
              }
              const id = `doc-${++seq}`;
              h.insertRows.push({ ...row, id });
              return { data: { id }, error: null };
            },
          }),
        }),
      };
    },
    storage: {
      from: (bucket: string) => ({
        upload: async (
          path: string,
          _bytes: unknown,
          opts?: { contentType?: unknown },
        ) => {
          h.uploadCalls.push({
            bucket,
            path,
            contentType: opts?.contentType,
          });
          return { error: h.uploadError };
        },
        remove: async (paths: string[]) => {
          h.removeCalls.push(paths);
          return { error: null };
        },
      }),
    },
  };
}

import { POST } from "./route";

type Res = { status: number; body: Record<string, unknown> };

function postForm(file?: File, extra?: Record<string, string>) {
  const form = new FormData();
  if (file) form.append("file", file, file.name);
  if (extra) {
    for (const [key, value] of Object.entries(extra)) form.append(key, value);
  }
  return POST(
    new Request("http://t/api/ai/knowledge/upload", {
      method: "POST",
      body: form,
    }),
  ) as unknown as Promise<Res>;
}

function txtFile(content = "hola mundo", name = "info.txt") {
  return new File([content], name, { type: "text/plain" });
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.role = "agent";
  h.accountId = "acc-sesion";
  h.userId = "user-sesion";
  h.uploadCount = 0;
  h.countError = null;
  h.insertError = null;
  h.insertRows = [];
  h.uploadCalls = [];
  h.removeCalls = [];
  h.uploadError = null;
  h.filterCalls = [];
  h.extractedText = "Contenido de prueba";
  h.parseThrows = false;
  h.ingestCalls = [];
  h.keywordOnly = false;
  seq = 0;
});

describe("POST /api/ai/knowledge/upload", () => {
  it("viewer → 403", async () => {
    h.role = "viewer";
    const res = await postForm(txtFile());
    expect(res.status).toBe(403);
    expect(h.uploadCalls).toEqual([]);
  });

  it("sin archivo o form inválido → 400", async () => {
    const res = await postForm();
    expect(res.status).toBe(400);
    const wrong = new Request("http://t/api/ai/knowledge/upload", {
      method: "POST",
      body: JSON.stringify({ file: "x" }),
      headers: { "content-type": "application/json" },
    });
    const res2 = (await POST(wrong)) as unknown as Res;
    expect(res2.status).toBe(400);
  });

  it("mime/extensión no soportados → 415", async () => {
    const res = await postForm(
      new File(["data"], "foto.png", { type: "image/png" }),
    );
    expect(res.status).toBe(415);
    expect(h.uploadCalls).toEqual([]);
    expect(h.insertRows).toEqual([]);
  });

  it("archivo > 2 MB → 413", async () => {
    const bytes = new Uint8Array(2 * 1024 * 1024 + 1);
    const res = await postForm(
      new File([bytes], "grande.txt", { type: "text/plain" }),
    );
    expect(res.status).toBe(413);
    expect(h.uploadCalls).toEqual([]);
  });

  it("séptimo archivo (ya hay 6 uploads) → 400", async () => {
    h.uploadCount = 6;
    const res = await postForm(txtFile());
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/6/);
    expect(h.uploadCalls).toEqual([]);
    expect(h.insertRows).toEqual([]);
  });

  it("archivo pdf con mime inválido → 415 (no confía solo en extensión)", async () => {
    const res = await postForm(
      new File(["%PDF-1.4"], "doc.pdf", { type: "text/plain" }),
    );
    expect(res.status).toBe(415);
  });

  it("texto no extraíble → 422 sin guardar en storage", async () => {
    h.parseThrows = true;
    const res = await postForm(txtFile());
    expect(res.status).toBe(422);
    expect(h.uploadCalls).toEqual([]);
    expect(h.insertRows).toEqual([]);
  });

  it("texto vacío tras sanitizar → 400", async () => {
    h.extractedText = "   ";
    const res = await postForm(txtFile());
    expect(res.status).toBe(400);
    expect(h.uploadCalls).toEqual([]);
  });

  it("éxito: storage privado account-scoped + doc upload needs_review + ingest", async () => {
    const res = await postForm(txtFile("Hola"), {
      account_id: "acc-otra",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(h.filterCalls).toEqual([
      { col: "account_id", val: "acc-sesion" },
      { col: "source", val: "upload" },
    ]);
    expect(h.uploadCalls).toHaveLength(1);
    const up = h.uploadCalls[0];
    expect(up.bucket).toBe("ai-knowledge");
    expect(up.path).toMatch(/^account-acc-sesion\/\d+-info\.txt$/);
    expect(up.contentType).toBe("text/plain");

    expect(h.insertRows).toHaveLength(1);
    expect(h.insertRows[0]).toMatchObject({
      account_id: "acc-sesion",
      created_by: "user-sesion",
      title: "info.txt",
      content: "Contenido de prueba",
      source: "upload",
      source_ref: up.path,
      status: "needs_review",
    });
    expect(h.ingestCalls).toEqual([
      {
        accountId: "acc-sesion",
        documentId: "doc-1",
        content: "Contenido de prueba",
      },
    ]);
    expect(res.body).toMatchObject({
      success: true,
      id: "doc-1",
      title: "info.txt",
      source: "upload",
      source_ref: up.path,
      status: "needs_review",
    });
  });

  it("fallo de storage → 500 sin insertar doc", async () => {
    h.uploadError = { message: "storage down" };
    const res = await postForm(txtFile());
    expect(res.status).toBe(500);
    expect(h.insertRows).toEqual([]);
  });

  it("fallo de insert → 500 y limpia el objeto subido", async () => {
    h.insertError = { message: "insert boom" };
    const res = await postForm(txtFile());
    expect(res.status).toBe(500);
    expect(h.removeCalls).toHaveLength(1);
    expect(h.removeCalls[0][0]).toMatch(/^account-acc-sesion\//);
  });

  it("keyword-only devuelve warning y conserva status needs_review", async () => {
    h.keywordOnly = true;
    const res = await postForm(txtFile());
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("needs_review");
    expect(res.body.keyword_only).toBe(true);
    expect(res.body.warning).toBeTruthy();
  });
});
