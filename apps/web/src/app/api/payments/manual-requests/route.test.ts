import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";
import { __resetRateLimitForTests } from "@/lib/rate-limit";

const h = vi.hoisted(() => ({
  ctx: null as unknown,
  feature: true,
  flag: true,
  adminDb: null as unknown,
  send: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (
      body: unknown,
      init?: { status?: number; headers?: Record<string, string> },
    ) => ({
      body,
      status: init?.status ?? 200,
      headers: init?.headers ?? {},
    }),
  },
}));

vi.mock("@/lib/auth/account", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/account")>();
  return {
    ...actual,
    getCurrentAccount: vi.fn(async () => {
      if (h.ctx === null) throw new actual.UnauthorizedError();
      return h.ctx;
    }),
  };
});

vi.mock("@/lib/feature-flags/server", () => ({
  hasFeature: vi.fn(async () => h.feature),
  isFeatureEnabled: vi.fn(async () => h.flag),
}));

vi.mock("@/lib/billing/admin-client", () => ({
  supabaseAdmin: () => h.adminDb,
}));

vi.mock("@/lib/whatsapp/send-message", () => ({
  sendMessageToConversation: h.send,
}));

import { GET as GET_DETAIL } from "./[id]/route";
import { POST as CANCEL } from "./[id]/cancel/route";
import { GET, POST } from "./route";

type Res = {
  status: number;
  body: {
    error?: string;
    code?: string;
    requests?: Record<string, unknown>[];
    request?: Record<string, unknown>;
    sent?: boolean;
    instructionsText?: string;
  };
};

const ACCOUNT_A = "acc-a";
const ACCOUNT_B = "acc-b";
const CONTACT_A = "11111111-1111-4111-8111-111111111111";
const CONTACT_B = "22222222-2222-4222-8222-222222222222";
const CONV_A = "33333333-3333-4333-8333-333333333333";
const CONV_B = "44444444-4444-4444-8444-444444444444";
const DEAL_A = "55555555-5555-4555-8555-555555555555";
const DEAL_B = "66666666-6666-4666-8666-666666666666";
const BANK_A = "77777777-7777-4777-8777-777777777777";
const BANK_B = "88888888-8888-4888-8888-888888888888";
const REQUEST_ID = "99999999-9999-4999-8999-999999999999";

function setDb(overrides: Partial<FakeTables> = {}) {
  const tables: FakeTables = {
    contacts: [
      { id: CONTACT_A, account_id: ACCOUNT_A },
      { id: CONTACT_B, account_id: ACCOUNT_B },
    ],
    deals: [
      { id: DEAL_A, account_id: ACCOUNT_A, contact_id: CONTACT_A },
      { id: DEAL_B, account_id: ACCOUNT_B, contact_id: CONTACT_B },
    ],
    conversations: [
      { id: CONV_A, account_id: ACCOUNT_A, contact_id: CONTACT_A },
      { id: CONV_B, account_id: ACCOUNT_B, contact_id: CONTACT_B },
    ],
    account_bank_accounts: [
      {
        id: BANK_A,
        account_id: ACCOUNT_A,
        label: "Ahorros A",
        bank_name: "Bancolombia",
        account_type: "savings",
        account_number: "1234567890",
        id_type: "cc",
        id_number: "1020304050",
        holder_name: "Comercio A",
        bre_b_key: null,
        is_default: true,
        created_by_user_id: "user-1",
        created_at: "2026-12-01T00:00:00.000Z",
        updated_at: "2026-12-01T00:00:00.000Z",
      },
      {
        id: BANK_B,
        account_id: ACCOUNT_B,
        label: "Ahorros B",
        bank_name: "Davivienda",
        account_type: "checking",
        account_number: "9876543210",
        id_type: "cc",
        id_number: "1020304050",
        holder_name: "Comercio B",
        bre_b_key: null,
        is_default: true,
        created_by_user_id: "user-2",
        created_at: "2026-12-01T00:00:00.000Z",
        updated_at: "2026-12-01T00:00:00.000Z",
      },
    ],
    manual_payment_requests: [],
    ...overrides,
  };
  const db = createFakeDb(tables);
  h.adminDb = db;
  return db;
}

function setCtx(role = "admin", db = setDb()) {
  h.ctx = {
    supabase: db,
    userId: "user-1",
    accountId: ACCOUNT_A,
    role,
    account: { id: ACCOUNT_A, name: "A" },
  };
}

function jsonRequest(url: string, method: string, body: unknown): Request {
  return new Request(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const VALID_BODY = {
  contactId: CONTACT_A,
  conversationId: CONV_A,
  dealId: DEAL_A,
  bankAccountId: BANK_A,
  amountCents: 5_000_000,
  concept: "Abono de diciembre",
  requestId: REQUEST_ID,
};

beforeEach(() => {
  h.ctx = null;
  h.feature = true;
  h.flag = true;
  h.send.mockReset();
  h.send.mockResolvedValue({ messageId: "m-1", whatsappMessageId: "wamid-1" });
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("/api/payments/manual-requests — gates + validation", () => {
  it("401 without session, 403 without feature/flag, 403 for non-admin POST", async () => {
    setDb();
    expect(((await GET(new Request("http://x/api/payments/manual-requests"))) as unknown as Res).status).toBe(401);

    setCtx("admin");
    h.feature = false;
    expect(
      ((await GET(new Request("http://x/api/payments/manual-requests"))) as unknown as Res).status,
    ).toBe(403);
    h.feature = true;
    h.flag = false;
    expect(
      (
        (await POST(
          jsonRequest("http://x/api/payments/manual-requests", "POST", VALID_BODY),
        )) as unknown as Res
      ).status,
    ).toBe(403);

    h.flag = true;
    setCtx("agent");
    expect(
      (
        (await POST(
          jsonRequest("http://x/api/payments/manual-requests", "POST", VALID_BODY),
        )) as unknown as Res
      ).status,
    ).toBe(403);
  });

  it("pre-validates amount/concept/requestId", async () => {
    setCtx("admin");
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ amountCents: 0 }, "invalid_amount"],
      [{ amountCents: 2_147_483_648 }, "amount_too_large"],
      [{ concept: "   " }, "invalid_concept"],
      [{ concept: "x".repeat(101) }, "invalid_concept"],
      [{ requestId: "nope" }, "invalid_request_id"],
      [{ contactId: "" }, "invalid_body"],
    ];
    for (const [patch, code] of cases) {
      const res = (await POST(
        jsonRequest("http://x/api/payments/manual-requests", "POST", {
          ...VALID_BODY,
          ...patch,
        }),
      )) as unknown as Res;
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(code);
    }
  });

  it("returns 409 config_required when no bank account is configured", async () => {
    setCtx("admin", setDb({ account_bank_accounts: [] }));
    const res = (await POST(
      jsonRequest("http://x/api/payments/manual-requests", "POST", {
        ...VALID_BODY,
        bankAccountId: undefined,
      }),
    )) as unknown as Res;
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("config_required");
    expect(h.send).not.toHaveBeenCalled();
  });
});

describe("/api/payments/manual-requests — create/replay/send failures", () => {
  it("creates, sends instructions, marks sent_at and exposes list/detail/cancel", async () => {
    setCtx("admin");
    const created = (await POST(
      jsonRequest("http://x/api/payments/manual-requests", "POST", VALID_BODY),
    )) as unknown as Res;
    expect(created.status).toBe(201);
    expect(created.body.sent).toBe(true);
    expect(created.body.instructionsText).toContain("Bancolombia");
    expect(created.body.request).toMatchObject({
      status: "pending",
      amountCents: 5_000_000,
      concept: "Abono de diciembre",
      sentAt: expect.any(String),
    });
    expect(h.send).toHaveBeenCalledTimes(1);
    const id = String(created.body.request?.id);

    const list = (await GET(
      new Request(
        `http://x/api/payments/manual-requests?contactId=${CONTACT_A}`,
      ),
    )) as unknown as Res;
    expect(list.status).toBe(200);
    expect(list.body.requests).toHaveLength(1);
    expect(list.body.requests?.[0].id).toBe(id);

    const detail = (await GET_DETAIL(
      new Request(`http://x/api/payments/manual-requests/${id}`),
      { params: Promise.resolve({ id }) },
    )) as unknown as Res;
    expect(detail.status).toBe(200);
    expect(detail.body.request?.id).toBe(id);

    const cancelled = (await CANCEL(
      new Request(`http://x/api/payments/manual-requests/${id}/cancel`, {
        method: "POST",
      }),
      { params: Promise.resolve({ id }) },
    )) as unknown as Res;
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.request?.status).toBe("cancelled");

    const again = (await CANCEL(
      new Request(`http://x/api/payments/manual-requests/${id}/cancel`, {
        method: "POST",
      }),
      { params: Promise.resolve({ id }) },
    )) as unknown as Res;
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("invalid_status");
  });

  it("replays by requestId (200) without duplicating or resending", async () => {
    setCtx("admin");
    const first = (await POST(
      jsonRequest("http://x/api/payments/manual-requests", "POST", VALID_BODY),
    )) as unknown as Res;
    const second = (await POST(
      jsonRequest("http://x/api/payments/manual-requests", "POST", VALID_BODY),
    )) as unknown as Res;
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.request?.id).toBe(first.body.request?.id);
    expect(second.body.sent).toBe(true);
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it("keeps the request when the WhatsApp send fails (201, sent:false) including quota errors", async () => {
    setCtx("admin");
    h.send.mockRejectedValueOnce(Object.assign(new Error("quota"), { code: "conversation_quota_exceeded" }));
    const res = (await POST(
      jsonRequest("http://x/api/payments/manual-requests", "POST", VALID_BODY),
    )) as unknown as Res;
    expect(res.status).toBe(201);
    expect(res.body.sent).toBe(false);
    expect(res.body.instructionsText).toContain("1234567890");
    expect(res.body.request).toMatchObject({ sentAt: null, status: "pending" });

    const list = (await GET(
      new Request("http://x/api/payments/manual-requests"),
    )) as unknown as Res;
    expect(list.body.requests).toHaveLength(1);
  });
});

describe("/api/payments/manual-requests — tenancy + GET filters", () => {
  it("cross-tenant contact/deal/conversation/bank account return 404", async () => {
    setCtx("admin");
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ contactId: CONTACT_B, conversationId: undefined, dealId: undefined, bankAccountId: undefined }, "contact_not_found"],
      [{ dealId: DEAL_B }, "deal_not_found"],
      [{ conversationId: CONV_B }, "conversation_not_found"],
      [{ bankAccountId: BANK_B }, "bank_account_not_found"],
    ];
    for (const [patch, code] of cases) {
      const res = (await POST(
        jsonRequest("http://x/api/payments/manual-requests", "POST", {
          ...VALID_BODY,
          ...patch,
        }),
      )) as unknown as Res;
      expect(res.status).toBe(404);
      expect(res.body.code).toBe(code);
    }
    expect(h.send).not.toHaveBeenCalled();
  });

  it("detail/cancel are account-scoped and GET validates status/ids", async () => {
    const db = setDb();
    setCtx("admin", db);
    const created = (await POST(
      jsonRequest("http://x/api/payments/manual-requests", "POST", VALID_BODY),
    )) as unknown as Res;
    const id = String(created.body.request?.id);

    // Account B cannot see or cancel account A's request.
    h.ctx = {
      supabase: db,
      userId: "user-2",
      accountId: ACCOUNT_B,
      role: "viewer",
      account: { id: ACCOUNT_B, name: "B" },
    };
    const foreignDetail = (await GET_DETAIL(
      new Request(`http://x/api/payments/manual-requests/${id}`),
      { params: Promise.resolve({ id }) },
    )) as unknown as Res;
    expect(foreignDetail.status).toBe(404);

    h.ctx = {
      supabase: db,
      userId: "user-2",
      accountId: ACCOUNT_B,
      role: "admin",
      account: { id: ACCOUNT_B, name: "B" },
    };
    const foreignCancel = (await CANCEL(
      new Request(`http://x/api/payments/manual-requests/${id}/cancel`, {
        method: "POST",
      }),
      { params: Promise.resolve({ id }) },
    )) as unknown as Res;
    expect(foreignCancel.status).toBe(404);

    setCtx("viewer");
    const badStatus = (await GET(
      new Request("http://x/api/payments/manual-requests?status=paid"),
    )) as unknown as Res;
    expect(badStatus.status).toBe(400);
    expect(badStatus.body.code).toBe("invalid_status");
    const badId = (await GET(
      new Request("http://x/api/payments/manual-requests?contactId=nope"),
    )) as unknown as Res;
    expect(badId.status).toBe(400);
    expect(badId.body.code).toBe("invalid_body");
  });
});
