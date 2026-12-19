import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  conversation: null as Record<string, unknown> | null,
  template: null as Record<string, unknown> | null,
  contact: null as Record<string, unknown> | null,
  account: null as Record<string, unknown> | null,
  config: null as Record<string, unknown> | null,
  latestId: "m2" as string | null,
  extractResult: null as {
    context: Record<string, unknown> | null;
    usage: Record<string, unknown> | null;
  } | null,
  extractCalls: [] as Record<string, unknown>[],
  usageCalls: [] as Record<string, unknown>[],
  adminUpdates: [] as Record<string, unknown>[],
  rateLimited: false,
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
  requireRole: vi.fn(async () => ({
    supabase: makeUserDb(),
    accountId: "acc-1",
    userId: "user-1",
    role: "agent",
  })),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : "error" },
    status: 500,
  }),
}));

vi.mock("@/lib/billing/admin-client", () => ({
  supabaseAdmin: () => makeAdminDb(),
}));

vi.mock("@/lib/ai/config", () => ({
  loadAiConfig: vi.fn(async () => h.config),
}));

vi.mock("@/lib/ai/conversation-context", () => ({
  ORDER_CONTEXT_VERSION: 1,
  sanitizeOrderSummary: (value: string) =>
    value.replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").replace(/\s+/g, " ").trim(),
  extractOrderContextWithAi: vi.fn(async (args: Record<string, unknown>) => {
    h.extractCalls.push(args);
    return h.extractResult ?? { context: null, usage: null };
  }),
  latestConversationMessageId: vi.fn(async () => h.latestId),
}));

vi.mock("@/lib/ai/usage", () => ({
  logAiUsage: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
    h.usageCalls.push(args);
  }),
}));

vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: () => ({ success: !h.rateLimited }),
  rateLimitResponse: () => ({ body: { error: "rate_limited" }, status: 429 }),
  RATE_LIMITS: { aiDraft: { limit: 1, windowMs: 1 }, aiDraftAccount: { limit: 1, windowMs: 1 } },
}));

vi.mock("@/lib/i18n/translate", () => ({
  getT: () => (key: string) => key,
}));

function makeUserDb() {
  return {
    from: (table: string) => ({
      select: () => {
        const chain = {
          eq: () => chain,
          maybeSingle: async () => {
            if (table === "conversations") return { data: h.conversation, error: null };
            if (table === "message_templates") return { data: h.template, error: null };
            if (table === "contacts") return { data: h.contact, error: null };
            if (table === "accounts") return { data: h.account, error: null };
            return { data: null, error: null };
          },
        };
        return chain;
      },
    }),
  };
}

function makeAdminDb() {
  return {
    from: (table: string) => ({
      update: (payload: Record<string, unknown>) => {
        const filters: Record<string, unknown>[] = [];
        const chain = {
          eq: (col: string, val: unknown) => {
            filters.push({ [col]: val });
            return chain;
          },
          then: (resolve: (value: unknown) => unknown) => {
            h.adminUpdates.push({ table, payload, filters });
            return resolve({ error: null });
          },
        };
        return chain;
      },
    }),
  };
}

import { POST } from "./route";

const CONV_ID = "11111111-1111-4111-8111-111111111111";
const TPL_ID = "22222222-2222-4222-8222-222222222222";

function request(body: unknown) {
  return new Request("http://localhost/api/whatsapp/templates/suggest-values", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function orderReadyTemplate(overrides: Record<string, unknown> = {}) {
  return {
    id: TPL_ID,
    name: "order_ready",
    status: "APPROVED",
    body_text: "Hola {{1}}, tu pedido de {{2}} está listo.",
    header_type: null,
    header_content: null,
    buttons: null,
    ...overrides,
  };
}

function cachedContext(summary: string | null) {
  return {
    version: 1,
    summary,
    amountMinor: null,
    expectedOrderDate: null,
    evidence: { summaryMessageIds: [], amountMessageIds: [], dateMessageIds: [] },
  };
}

beforeEach(() => {
  h.conversation = {
    id: CONV_ID,
    contact_id: "contact-1",
    ai_order_context: cachedContext("Pastel de queso"),
    ai_order_context_message_id: "m2",
    ai_order_context_version: 1,
  };
  h.template = orderReadyTemplate();
  h.contact = { name: "María" };
  h.account = { default_currency: "COP" };
  h.config = { provider: "openai", model: "gpt-test", source: "byok", providerName: "openai" };
  h.latestId = "m2";
  h.extractResult = {
    context: cachedContext("3 tortas de queso"),
    usage: {
      providerUsed: "openai",
      modelUsed: "gpt-test",
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      sourceUsed: "byok",
      providerNameUsed: "openai",
      fallbackUsed: false,
    },
  };
  h.extractCalls = [];
  h.usageCalls = [];
  h.adminUpdates = [];
  h.rateLimited = false;
});

describe("POST /api/whatsapp/templates/suggest-values", () => {
  it("validates input and rejects non-UUID ids", async () => {
    const res = (await POST(request({ conversation_id: "nope", template_id: TPL_ID }))) as unknown as {
      status: number;
    };
    expect(res.status).toBe(400);
    expect(h.extractCalls).toHaveLength(0);
  });

  it("returns 404 for a conversation outside the caller account", async () => {
    h.conversation = null;
    const res = (await POST(
      request({ conversation_id: CONV_ID, template_id: TPL_ID }),
    )) as unknown as { status: number };
    expect(res.status).toBe(404);
    expect(h.extractCalls).toHaveLength(0);
  });

  it("returns 404 when the template is not approved or not in the account", async () => {
    h.template = null;
    const res = (await POST(
      request({ conversation_id: CONV_ID, template_id: TPL_ID }),
    )) as unknown as { status: number };
    expect(res.status).toBe(404);
  });

  it("returns 429 when the rate limit is hit", async () => {
    h.rateLimited = true;
    const res = (await POST(
      request({ conversation_id: CONV_ID, template_id: TPL_ID }),
    )) as unknown as { status: number; body: { error: string } };
    expect(res.status).toBe(429);
    expect(res.body.error).toBe("rate_limited");
  });

  it("prefills order_ready from a fresh cached context without calling AI", async () => {
    const res = (await POST(
      request({ conversation_id: CONV_ID, template_id: TPL_ID }),
    )) as unknown as {
      status: number;
      body: {
        values: { body: string[] };
        hasSuggestions: boolean;
        cached: boolean;
      };
    };
    expect(res.status).toBe(200);
    expect(res.body.values.body).toEqual(["María", "Pastel de queso"]);
    expect(res.body.hasSuggestions).toBe(true);
    expect(res.body.cached).toBe(true);
    expect(h.extractCalls).toHaveLength(0);
    expect(h.usageCalls).toHaveLength(0);
  });

  it("sanitizes contact names before prefilling", async () => {
    h.contact = { name: "  María\nPérez  " };
    const res = (await POST(
      request({ conversation_id: CONV_ID, template_id: TPL_ID }),
    )) as unknown as { body: { values: { body: string[] } } };
    expect(res.body.values.body[0]).toBe("María Pérez");
  });

  it("extracts on demand when the cache is stale, caches it and logs template_prefill usage", async () => {
    h.latestId = "m3";
    const res = (await POST(
      request({ conversation_id: CONV_ID, template_id: TPL_ID }),
    )) as unknown as {
      status: number;
      body: { values: { body: string[] }; cached: boolean };
    };
    expect(res.status).toBe(200);
    expect(res.body.values.body).toEqual(["María", "3 tortas de queso"]);
    expect(res.body.cached).toBe(false);
    expect(h.extractCalls).toHaveLength(1);
    expect(h.extractCalls[0]).toMatchObject({
      conversationId: CONV_ID,
      currency: "COP",
    });
    expect(h.usageCalls).toHaveLength(1);
    expect(h.usageCalls[0]).toMatchObject({
      accountId: "acc-1",
      conversationId: CONV_ID,
      mode: "template_prefill",
      provider: "openai",
      model: "gpt-test",
      source: "byok",
      providerUsed: "openai",
      fallbackUsed: false,
    });
    expect(h.adminUpdates).toHaveLength(1);
    expect(h.adminUpdates[0]).toMatchObject({
      table: "conversations",
      payload: {
        ai_order_context: cachedContext("3 tortas de queso"),
        ai_order_context_message_id: "m3",
        ai_order_context_version: 1,
      },
    });
  });

  it("returns blank editable values when AI is not configured", async () => {
    h.latestId = "m3";
    h.config = null;
    const res = (await POST(
      request({ conversation_id: CONV_ID, template_id: TPL_ID }),
    )) as unknown as {
      status: number;
      body: {
        values: { body: string[] };
        hasSuggestions: boolean;
        reason?: string;
      };
    };
    expect(res.status).toBe(200);
    expect(res.body.values.body).toEqual(["María", ""]);
    expect(res.body.hasSuggestions).toBe(true);
    expect(res.body.reason).toBe("ai_unavailable");
    expect(h.extractCalls).toHaveLength(0);
  });

  it("returns blank values when extraction finds no grounded order and caches the negative result", async () => {
    h.latestId = "m3";
    h.extractResult = {
      context: null,
      usage: {
        usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
      },
    };
    const res = (await POST(
      request({ conversation_id: CONV_ID, template_id: TPL_ID }),
    )) as unknown as {
      status: number;
      body: {
        values: { body: string[] };
        hasSuggestions: boolean;
        reason?: string;
      };
    };
    expect(res.status).toBe(200);
    expect(res.body.values.body).toEqual(["María", ""]);
    expect(res.body.hasSuggestions).toBe(true);
    expect(res.body.reason).toBe("no_order_context");
    expect(h.usageCalls).toHaveLength(1);
    expect(h.adminUpdates).toHaveLength(1);
    expect(
      (h.adminUpdates[0].payload as Record<string, unknown>).ai_order_context,
    ).toBeNull();
  });

  it("does not call AI when a fresh cached context has no order summary", async () => {
    h.conversation = {
      ...h.conversation,
      ai_order_context: cachedContext(null),
    };
    const res = (await POST(
      request({ conversation_id: CONV_ID, template_id: TPL_ID }),
    )) as unknown as {
      status: number;
      body: { values: { body: string[] }; reason?: string; cached: boolean };
    };
    expect(res.status).toBe(200);
    expect(res.body.values.body).toEqual(["María", ""]);
    expect(res.body.reason).toBe("no_order_context");
    expect(res.body.cached).toBe(true);
    expect(h.extractCalls).toHaveLength(0);
  });

  it("leaves non-order templates blank without calling AI", async () => {
    h.template = {
      ...orderReadyTemplate(),
      name: "quote_followup",
      body_text: "Hola {{1}}, te compartimos la cotización de {{2}}.",
    };
    const res = (await POST(
      request({ conversation_id: CONV_ID, template_id: TPL_ID }),
    )) as unknown as {
      status: number;
      body: { values: { body: string[] }; hasSuggestions: boolean };
    };
    expect(res.status).toBe(200);
    expect(res.body.values.body).toEqual(["", ""]);
    expect(res.body.hasSuggestions).toBe(false);
    expect(h.extractCalls).toHaveLength(0);
  });

  it("fills named customer_name variables deterministically", async () => {
    h.template = {
      ...orderReadyTemplate(),
      name: "custom_greeting",
      body_text: "Hola {{customer_name}}, ¿cómo estás?",
    };
    const res = (await POST(
      request({ conversation_id: CONV_ID, template_id: TPL_ID }),
    )) as unknown as {
      status: number;
      body: { values: { body: string[] }; hasSuggestions: boolean };
    };
    expect(res.status).toBe(200);
    expect(res.body.values.body).toEqual(["María"]);
    expect(res.body.hasSuggestions).toBe(true);
    expect(h.extractCalls).toHaveLength(0);
  });
});
