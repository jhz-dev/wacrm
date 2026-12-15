import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";

const h = vi.hoisted(() => ({
  role: "agent" as "viewer" | "agent" | "admin" | "owner",
  accountId: "acc-sesion",
  userId: "user-sesion",
  onboardingState: {} as unknown,
  updates: [] as { id: string; patch: Record<string, unknown> }[],
  updateError: null as { message: string } | null,
  insertError: false,
  docs: [] as { id: string; account_id: string }[],
  docsInserted: [] as Record<string, unknown>[],
  ownershipQueries: [] as { accountId: unknown; ids: unknown }[],
  ingestCalls: [] as Record<string, unknown>[],
  ingestError: false,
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

vi.mock("@/lib/ai/knowledge", () => ({
  ingestDocument: async (
    _db: unknown,
    accountId: string,
    _cfg: unknown,
    documentId: string,
    content: string,
  ) => {
    h.ingestCalls.push({ accountId, documentId, content });
    if (h.ingestError) throw new Error("embed boom");
    return { keywordOnly: true, embedError: null };
  },
}));

vi.mock("@/lib/ai/admin-client", () => ({
  supabaseAdmin: () => makeAdmin(),
}));

let seq = 0;

function makeAdmin() {
  return {
    from: (table: string) => {
      if (table === "accounts") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { onboarding_state: h.onboardingState },
                error: null,
              }),
            }),
          }),
          update: (patch: Record<string, unknown>) => ({
            eq: async (_col: string, id: string) => {
              if (h.updateError) return { error: h.updateError };
              h.updates.push({ id, patch });
              h.onboardingState = (patch as { onboarding_state?: unknown })
                .onboarding_state;
              return { error: null };
            },
          }),
        };
      }
      if (table === "ai_knowledge_documents") {
        return {
          select: () => ({
            eq: (_col: string, accountId: unknown) => ({
              in: async (_col2: string, ids: unknown) => {
                h.ownershipQueries.push({ accountId, ids });
                const list = Array.isArray(ids) ? (ids as string[]) : [];
                return {
                  data: h.docs
                    .filter(
                      (d) => d.account_id === accountId && list.includes(d.id),
                    )
                    .map((d) => ({ id: d.id })),
                  error: null,
                };
              },
            }),
          }),
          insert: (row: Record<string, unknown>) => ({
            select: () => ({
              single: async () => {
                if (h.insertError) {
                  return { data: null, error: { message: "insert boom" } };
                }
                const id = `doc-${++seq}`;
                h.docsInserted.push({ ...row, id });
                h.docs.push({ id, account_id: String(row.account_id) });
                return { data: { id }, error: null };
              },
            }),
          }),
        };
      }
      throw new Error(`unexpected table: ${table}`);
    },
  };
}

import { POST } from "./route";

type Res = {
  status: number;
  body: Record<string, unknown>;
};

function post(body: unknown, raw = false) {
  return POST(
    new Request("http://t/api/onboarding/business", {
      method: "POST",
      body: raw ? (body as string) : JSON.stringify(body),
    }),
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.role = "agent";
  h.accountId = "acc-sesion";
  h.userId = "user-sesion";
  h.onboardingState = {};
  h.updates = [];
  h.updateError = null;
  h.insertError = false;
  h.docs = [];
  h.docsInserted = [];
  h.ownershipQueries = [];
  h.ingestCalls = [];
  h.ingestError = false;
  seq = 0;
});

describe("POST /api/onboarding/business", () => {
  it("viewer → 403 sin writes", async () => {
    h.role = "viewer";
    const res = await post({ businessDescription: "Hola" });
    expect(res.status).toBe(403);
    expect(h.updates).toEqual([]);
    expect(h.docsInserted).toEqual([]);
  });

  it("JSON inválido o body vacío → 400", async () => {
    expect((await post("{roto", true)).status).toBe(400);
    expect((await post({})).status).toBe(400);
    expect((await post({ businessDescription: "x".repeat(4001) })).status).toBe(
      400,
    );
    expect(h.docsInserted).toEqual([]);
    expect(h.updates).toEqual([]);
  });

  it("valida y guarda descripción + Q&A; precios quedan needs_review", async () => {
    const res = await post({
      businessDescription: "  Peluquería en Bogotá  ",
      businessProfile: {
        whatYouSell: "Cortes de cabello",
        prices: "Corte $25.000",
        hours: "Lunes a sábado 8 a 6",
        faq: ["¿Agenda por WhatsApp?", "Sí"],
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const inserted = h.docsInserted;
    expect(inserted).toHaveLength(5);
    for (const row of inserted) {
      expect(row.account_id).toBe("acc-sesion");
      expect(row.created_by).toBe("user-sesion");
      expect(row.source === "onboarding_description" || row.source === "onboarding_qa").toBe(true);
    }
    const byRef = new Map(
      inserted.map((row) => [String(row.source_ref), row]),
    );
    expect(byRef.get("qa:prices")).toMatchObject({
      status: "needs_review",
      source: "onboarding_qa",
      source_ref: "qa:prices",
    });
    expect(byRef.get("qa:whatYouSell")).toMatchObject({ status: "active" });
    expect(byRef.get("business-description")).toMatchObject({
      source: "onboarding_description",
      status: "active",
    });
    expect(h.ingestCalls).toHaveLength(5);
    expect(h.ingestCalls.every((c) => c.accountId === "acc-sesion")).toBe(true);

    expect(h.updates).toHaveLength(1);
    expect(h.updates[0].id).toBe("acc-sesion");
    const state = (res.body.state ?? {}) as Record<string, unknown>;
    expect(state.businessDescription).toBe("Peluquería en Bogotá");
    expect(state.businessProfile).toMatchObject({
      whatYouSell: "Cortes de cabello",
      prices: "Corte $25.000",
      hours: "Lunes a sábado 8 a 6",
      faq: ["¿Agenda por WhatsApp?", "Sí"],
    });
    expect(typeof state.kbCapturedAt).toBe("string");
    expect((state.knowledgeDocIds as string[]).length).toBe(5);
    expect(res.body.keyword_only).toBe(true);
    expect(res.body.documents).toHaveLength(5);
  });

  it("descripción con precios → needs_review", async () => {
    const res = await post({
      businessDescription: "Empanadas a $3.000 la unidad",
    });
    expect(res.status).toBe(200);
    expect(h.docsInserted[0].status).toBe("needs_review");
  });

  it("knowledgeDocIds: solo asocia documentos de la cuenta en sesión (cross-tenant)", async () => {
    h.docs = [
      { id: "own-doc", account_id: "acc-sesion" },
      { id: "other-doc", account_id: "acc-otra" },
    ];
    const res = await post({
      businessDescription: "Peluquería",
      knowledgeDocIds: ["own-doc", "other-doc"],
      account_id: "acc-otra",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(h.ownershipQueries).toEqual([
      { accountId: "acc-sesion", ids: ["own-doc", "other-doc"] },
    ]);
    expect(res.body.attached_document_ids).toEqual(["own-doc"]);
    expect(h.docsInserted[0].account_id).toBe("acc-sesion");
    const state = res.body.state as { knowledgeDocIds: string[] };
    expect(state.knowledgeDocIds).toContain("own-doc");
    expect(state.knowledgeDocIds).not.toContain("other-doc");
  });

  it("solo knowledgeDocIds propios → no ingesta docs y marca el paso", async () => {
    h.docs = [{ id: "own-doc", account_id: "acc-sesion" }];
    const res = await post({ knowledgeDocIds: ["own-doc"] });
    expect(res.status).toBe(200);
    expect(h.docsInserted).toEqual([]);
    expect(h.ingestCalls).toEqual([]);
    const state = res.body.state as Record<string, unknown>;
    expect(state.knowledgeDocIds).toEqual(["own-doc"]);
    expect(typeof state.kbCapturedAt).toBe("string");
  });

  it("solo ids ajenos → 500 y no persiste estado", async () => {
    h.docs = [{ id: "other-doc", account_id: "acc-otra" }];
    const res = await post({ knowledgeDocIds: ["other-doc"] });
    expect(res.status).toBe(500);
    expect(h.updates).toEqual([]);
  });

  it("fallo de update de onboarding_state → 500", async () => {
    h.updateError = { message: "boom" };
    const res = await post({ businessDescription: "Peluquería" });
    expect(res.status).toBe(500);
  });

  it("ingest fallido reporta errors pero conserva docs y estado", async () => {
    h.ingestError = true;
    const res = await post({ businessDescription: "Peluquería" });
    expect(res.status).toBe(200);
    expect((res.body.errors as string[]).length).toBe(1);
    expect(h.docsInserted).toHaveLength(1);
    expect(h.updates).toHaveLength(1);
  });
});
