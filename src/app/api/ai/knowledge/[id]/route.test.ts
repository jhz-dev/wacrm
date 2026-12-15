import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";

interface DocRow {
  id: string;
  account_id: string;
  title: string;
  content: string;
  updated_at: string;
  source: string;
  source_ref: string | null;
  status: string;
  reviewed_at: string | null;
}

const h = vi.hoisted(() => ({
  accountId: "acc-1",
  userId: "user-1",
  role: "admin" as "viewer" | "agent" | "admin" | "owner",
  docs: [] as DocRow[],
  updateCalls: [] as {
    patch: Record<string, unknown>;
    filters: [string, unknown][];
  }[],
  ingestCalls: [] as Record<string, unknown>[],
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock("@/lib/ai/config", () => ({
  resolveEmbeddingsConfig: async () => ({ config: null, corrupt: false }),
}));

vi.mock("@/lib/ai/knowledge", () => ({
  ingestDocument: async (
    _db: unknown,
    accountId: string,
    _cfg: unknown,
    id: string,
    content: string,
  ) => {
    h.ingestCalls.push({ accountId, id, content });
    return { keywordOnly: true, embedError: null };
  },
}));

vi.mock("@/lib/auth/account", () => ({
  getCurrentAccount: async () => ({
    supabase: makeSupabase(),
    userId: h.userId,
    accountId: h.accountId,
    role: h.role,
    account: { id: h.accountId, name: "Test" },
  }),
  requireRole: async (min: string) => {
    if (h.role === "viewer" || (min === "admin" && h.role === "agent")) {
      const err = new Error("Forbidden") as Error & { status?: number };
      err.status = 403;
      throw err;
    }
    return {
      supabase: makeSupabase(),
      userId: h.userId,
      accountId: h.accountId,
      role: h.role,
      account: { id: h.accountId, name: "Test" },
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

function matches(doc: DocRow, filters: [string, unknown][]): boolean {
  return filters.every(
    ([col, val]) => (doc as unknown as Record<string, unknown>)[col] === val,
  );
}

function makeSupabase() {
  return {
    from: (table: string) => {
      if (table !== "ai_knowledge_documents") {
        throw new Error(`unexpected table ${table}`);
      }
      return {
        select: () => {
          const filters: [string, unknown][] = [];
          const chain = {
            eq: (col: string, val: unknown) => {
              filters.push([col, val]);
              return chain;
            },
            maybeSingle: async () => {
              const doc = h.docs.find((d) => matches(d, filters));
              return { data: doc ? { ...doc } : null, error: null };
            },
          };
          return chain;
        },
        update: (patch: Record<string, unknown>) => {
          const filters: [string, unknown][] = [];
          return {
            eq: (col: string, val: unknown) => {
              filters.push([col, val]);
              return {
                eq: (col2: string, val2: unknown) => {
                  filters.push([col2, val2]);
                  return {
                    select: () => ({
                      maybeSingle: async () => {
                        const doc = h.docs.find((d) => matches(d, filters));
                        if (!doc) return { data: null, error: null };
                        Object.assign(doc, patch);
                        h.updateCalls.push({ patch, filters });
                        return { data: { id: doc.id }, error: null };
                      },
                    }),
                  };
                },
              };
            },
          };
        },
      };
    },
  };
}

import { GET, PATCH } from "./route";

type Res = { status: number; body: Record<string, unknown> };

function patch(id: string, body: unknown) {
  return PATCH(
    new Request(`http://t/api/ai/knowledge/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  ) as unknown as Promise<Res>;
}

function get(id: string) {
  return GET(new Request(`http://t/api/ai/knowledge/${id}`), {
    params: Promise.resolve({ id }),
  }) as unknown as Promise<Res>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.accountId = "acc-1";
  h.userId = "user-1";
  h.role = "admin";
  h.updateCalls = [];
  h.ingestCalls = [];
  h.docs = [
    {
      id: "doc-1",
      account_id: "acc-1",
      title: "Precios",
      content: "Corte $25.000",
      updated_at: "2027-01-01T00:00:00Z",
      source: "onboarding_qa",
      source_ref: "qa:prices",
      status: "needs_review",
      reviewed_at: null,
    },
    {
      id: "doc-other",
      account_id: "acc-other",
      title: "Ajeno",
      content: "Secreto",
      updated_at: "2027-01-01T00:00:00Z",
      source: "manual",
      source_ref: null,
      status: "needs_review",
      reviewed_at: null,
    },
  ];
});

describe("PATCH /api/ai/knowledge/[id] — revisión de status", () => {
  it("aprobar needs_review → active + reviewed_at", async () => {
    const res = await patch("doc-1", { status: "active" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const doc = h.docs.find((d) => d.id === "doc-1")!;
    expect(doc.status).toBe("active");
    expect(typeof doc.reviewed_at).toBe("string");
    expect(h.updateCalls[0].filters).toEqual([
      ["account_id", "acc-1"],
      ["id", "doc-1"],
    ]);
    expect(h.ingestCalls).toEqual([]);
  });

  it("archivar limpia reviewed_at", async () => {
    h.docs[0].status = "active";
    h.docs[0].reviewed_at = "2027-01-01T00:00:00Z";
    const res = await patch("doc-1", { status: "archived" });
    expect(res.status).toBe(200);
    expect(h.docs[0].status).toBe("archived");
    expect(h.docs[0].reviewed_at).toBeNull();
  });

  it("status inválido → 400 sin writes", async () => {
    const res = await patch("doc-1", { status: "published" });
    expect(res.status).toBe(400);
    expect(h.updateCalls).toEqual([]);
    expect(h.docs[0].status).toBe("needs_review");
  });

  it("body vacío → 400", async () => {
    const res = await patch("doc-1", {});
    expect(res.status).toBe(400);
    expect(h.updateCalls).toEqual([]);
  });

  it("cross-tenant: no puede aprobar documento de otra cuenta → 404 sin mutar", async () => {
    const res = await patch("doc-other", { status: "active" });
    expect(res.status).toBe(404);
    expect(h.docs.find((d) => d.id === "doc-other")!.status).toBe(
      "needs_review",
    );
    expect(h.updateCalls).toEqual([]);
  });

  it("agent no puede aprobar (admin+) → 403", async () => {
    h.role = "agent";
    const res = await patch("doc-1", { status: "active" });
    expect(res.status).toBe(403);
    expect(h.docs[0].status).toBe("needs_review");
  });

  it("content edit sigue re-ingestando chunks", async () => {
    const res = await patch("doc-1", { content: "Nuevo contenido" });
    expect(res.status).toBe(200);
    expect(h.ingestCalls).toHaveLength(1);
    expect(h.ingestCalls[0]).toMatchObject({
      accountId: "acc-1",
      id: "doc-1",
      content: "Nuevo contenido",
    });
  });
});

describe("GET /api/ai/knowledge/[id] — metadata de origen/status", () => {
  it("devuelve source/source_ref/status/reviewed_at de la cuenta", async () => {
    const res = await get("doc-1");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: "doc-1",
      source: "onboarding_qa",
      source_ref: "qa:prices",
      status: "needs_review",
      reviewed_at: null,
    });
  });

  it("cross-tenant → 404", async () => {
    const res = await get("doc-other");
    expect(res.status).toBe(404);
  });
});
