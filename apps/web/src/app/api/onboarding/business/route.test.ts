import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  __resetFeatureFlagsCacheForTests,
  __setFeatureFlagForTests,
} from "@/lib/feature-flags/server";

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
  webIngestCalls: [] as Record<string, unknown>[],
  webIngestResult: {
    documents: [] as {
      id: string;
      title: string;
      source: string;
      source_ref: string;
      status: string;
    }[],
    keywordOnly: false,
    errors: [] as string[],
  },
  webIngestError: null as Error | null,
  planQuota: {
    plan_id: "starter" as string | null,
    plan_name: "Starter" as string | null,
    plan_max: 10 as number | null,
    override: null as number | null,
    effective_max: 10 as number | null,
    ai_conversations_mo: 30 as number | null,
    ai_messages_mo: null as number | null,
    can_override: false,
  },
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

vi.mock("@/lib/ai/web-ingest", () => ({
  ingestWebKnowledge: async (args: Record<string, unknown>) => {
    h.webIngestCalls.push(args);
    if (h.webIngestError) throw h.webIngestError;
    return h.webIngestResult;
  },
}));

vi.mock("@/lib/ai/admin-client", () => ({
  supabaseAdmin: () => makeAdmin(),
}));

vi.mock("@/lib/ai/quota", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/quota")>();
  return {
    ...actual,
    getAiPlanQuota: async () => h.planQuota,
  };
});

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
import enMessages from "../../../../../messages/en.json";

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
  __resetFeatureFlagsCacheForTests();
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
  h.webIngestCalls = [];
  h.webIngestResult = { documents: [], keywordOnly: false, errors: [] };
  h.webIngestError = null;
  h.planQuota = {
    plan_id: "starter",
    plan_name: "Starter",
    plan_max: 10,
    override: null,
    effective_max: 10,
    ai_conversations_mo: 30,
    ai_messages_mo: null,
    can_override: false,
  };
  seq = 0;
});

afterEach(() => {
  __resetFeatureFlagsCacheForTests();
  vi.unstubAllEnvs();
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

  it("sin websiteUrl no crawlea y devuelve web_crawl: null", async () => {
    const res = await post({ businessDescription: "Peluquería" });
    expect(res.status).toBe(200);
    expect(h.webIngestCalls).toEqual([]);
    expect(res.body.web_crawl).toBeNull();
  });

  it("websiteUrl inválida → 400 invalid_website_url sin writes", async () => {
    const res = await post({ websiteUrl: "ftp://example.com" });
    expect(res.status).toBe(400);
    expect(String(res.body.error).toLowerCase()).toContain("website url");
    expect(h.webIngestCalls).toEqual([]);
    expect(h.updates).toEqual([]);
    expect(h.docsInserted).toEqual([]);
  });

  it("solo websiteUrl: crawlea con la cuenta en sesión, persiste estado y devuelve web_crawl", async () => {
    h.webIngestResult = {
      documents: [
        {
          id: "web-1",
          title: "Inicio",
          source: "web",
          source_ref: "https://katycabakery.co/",
          status: "needs_review",
        },
      ],
      keywordOnly: false,
      errors: [],
    };
    const res = await post({
      websiteUrl: "  https://katycabakery.co  ",
      account_id: "acc-otra",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(h.webIngestCalls).toHaveLength(1);
    expect(h.webIngestCalls[0]).toMatchObject({
      accountId: "acc-sesion",
      userId: "user-sesion",
      embeddings: null,
      rootUrl: "https://katycabakery.co",
    });
    expect(h.docsInserted).toEqual([]);
    expect(res.body.documents).toEqual([
      {
        id: "web-1",
        title: "Inicio",
        source: "web",
        source_ref: "https://katycabakery.co/",
        status: "needs_review",
      },
    ]);
    expect(res.body.web_crawl).toEqual({ pages: 1, failed: 0 });
    const state = res.body.state as Record<string, unknown>;
    expect(state.websiteUrl).toBe("https://katycabakery.co");
    expect(state.knowledgeDocIds).toEqual(["web-1"]);
  });

  it("websiteUrl + descripción: mergea docs/errors/keyword_only y persiste websiteUrl", async () => {
    h.webIngestResult = {
      documents: [
        {
          id: "web-1",
          title: "Inicio",
          source: "web",
          source_ref: "https://example.com/",
          status: "needs_review",
        },
      ],
      keywordOnly: true,
      errors: ["https://example.com/b: HTTP 404"],
    };
    const res = await post({
      businessDescription: "Peluquería en Bogotá",
      websiteUrl: "https://example.com/",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(h.webIngestCalls).toHaveLength(1);
    expect(h.webIngestCalls[0]).toMatchObject({
      accountId: "acc-sesion",
      rootUrl: "https://example.com/",
    });
    const docs = res.body.documents as { id: string; source: string }[];
    expect(docs.map((d) => d.source)).toEqual(["onboarding_description", "web"]);
    expect(res.body.errors).toEqual(["https://example.com/b: HTTP 404"]);
    expect(res.body.keyword_only).toBe(true);
    expect(res.body.web_crawl).toEqual({ pages: 1, failed: 1 });
    const state = res.body.state as Record<string, unknown>;
    expect(state.websiteUrl).toBe("https://example.com/");
    expect(state.knowledgeDocIds).toEqual(["doc-1", "web-1"]);
  });

  it("solo websiteUrl con crawl fallido entero → 500 businessSaveFailed sin persistir", async () => {
    h.webIngestResult = {
      documents: [],
      keywordOnly: false,
      errors: ["https://example.com/: HTTP 500"],
    };
    const res = await post({ websiteUrl: "https://example.com/" });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe(
      "Could not save the business knowledge documents",
    );
    expect(res.body.errors).toEqual(["https://example.com/: HTTP 500"]);
    expect(h.updates).toEqual([]);
    expect(h.docsInserted).toEqual([]);
  });

  it("websiteUrl con fallo total del crawl pero con descripción → 200 best-effort", async () => {
    h.webIngestResult = {
      documents: [],
      keywordOnly: false,
      errors: ["https://example.com/: HTTP 500"],
    };
    const res = await post({
      businessDescription: "Peluquería",
      websiteUrl: "https://example.com/",
    });
    expect(res.status).toBe(200);
    expect(res.body.web_crawl).toEqual({ pages: 0, failed: 1 });
    expect(res.body.errors).toEqual(["https://example.com/: HTTP 500"]);
    expect(res.body.documents).toHaveLength(1);
    expect(h.updates).toHaveLength(1);
  });

  it("Business + enforcement ON persiste aiMaxPerConversation en accounts (no en onboarding_state)", async () => {
    __setFeatureFlagForTests("ai_quota_enforcement", true);
    h.planQuota = {
      plan_id: "business",
      plan_name: "Business",
      plan_max: 10,
      override: null,
      effective_max: 10,
      ai_conversations_mo: null,
      ai_messages_mo: 10000,
      can_override: true,
    };
    const res = await post({
      businessDescription: "Peluquería",
      aiMaxPerConversation: 20,
      account_id: "acc-otra",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0].id).toBe("acc-sesion");
    expect(h.updates[0].patch).toMatchObject({
      ai_max_per_conversation_override: 20,
    });
    const state = res.body.state as Record<string, unknown>;
    expect(state).not.toHaveProperty("aiMaxPerConversation");
    expect(state).not.toHaveProperty("ai_max_per_conversation_override");
    expect(typeof state.kbCapturedAt).toBe("string");
  });

  it("aiMaxPerConversation inválido (rango/tipo/null) → 400 antes de escribir", async () => {
    for (const bad of [0, 51, 1.5, "10", null]) {
      const res = await post({
        businessDescription: "Peluquería",
        aiMaxPerConversation: bad,
      });
      expect(res.status, String(bad)).toBe(400);
      expect(res.body.error).toBe(
        enMessages.Api.onboarding.businessAiMaxInvalid,
      );
    }
    expect(h.updates).toEqual([]);
    expect(h.docsInserted).toEqual([]);
    expect(h.ingestCalls).toEqual([]);
  });

  it("rechaza aiMaxPerConversation para Starter/Pro o enforcement OFF (403, sin writes)", async () => {
    __setFeatureFlagForTests("ai_quota_enforcement", true);
    const starter = await post({
      businessDescription: "Peluquería",
      aiMaxPerConversation: 20,
    });
    expect(starter.status).toBe(403);
    expect(starter.body.error).toBe(
      enMessages.Api.onboarding.businessAiMaxNotAllowed,
    );
    expect(h.updates).toEqual([]);
    expect(h.docsInserted).toEqual([]);

    h.planQuota = {
      plan_id: "business",
      plan_name: "Business",
      plan_max: 10,
      override: null,
      effective_max: 10,
      ai_conversations_mo: null,
      ai_messages_mo: 10000,
      can_override: true,
    };
    __setFeatureFlagForTests("ai_quota_enforcement", false);
    const flagOff = await post({
      businessDescription: "Peluquería",
      aiMaxPerConversation: 20,
    });
    expect(flagOff.status).toBe(403);
    expect(flagOff.body.error).toBe(
      enMessages.Api.onboarding.businessAiMaxNotAllowed,
    );
    expect(h.updates).toEqual([]);
    expect(h.docsInserted).toEqual([]);
  });
});
