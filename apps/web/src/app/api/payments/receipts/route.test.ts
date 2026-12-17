import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";
import { __resetRateLimitForTests } from "@/lib/rate-limit";

const h = vi.hoisted(() => ({
  ctx: null as unknown,
  feature: true,
  flag: true,
  adminDb: null as unknown,
  send: vi.fn(),
  cancelReminders: vi.fn(),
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

vi.mock("@/lib/collections/reminders", () => ({
  cancelCollectionReminders: h.cancelReminders,
}));

import { GET as LIST } from "./route";
import { GET as DETAIL } from "./[id]/route";
import { GET as FILE } from "./[id]/file/route";
import { POST as CONFIRM } from "./[id]/confirm/route";
import { POST as REJECT } from "./[id]/reject/route";

type Res = {
  status: number;
  body: Record<string, unknown> & {
    error?: string;
    code?: string;
    receipts?: Array<Record<string, unknown>>;
    receipt?: Record<string, unknown>;
    request?: Record<string, unknown>;
    confirmation_sent?: boolean;
  };
  headers?: Headers | Record<string, string>;
  arrayBuffer?: () => Promise<ArrayBuffer>;
};

const ACC_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ACC_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb";
const CONTACT_A = "11111111-1111-4111-8111-111111111111";
const CONTACT_B = "12121212-1212-4212-8212-121212121212";
const CONV_A = "22222222-2222-4222-8222-222222222222";
const CONV_B = "23232323-2323-4232-8232-232323232323";
const DEAL_A = "33333333-3333-4333-8333-333333333333";
const REQ_A = "44444444-4444-4444-8444-444444444444";
const REQ_B = "45454545-4545-4545-8545-454545454545";
const REQ_EXPIRED = "46464646-4646-4646-8646-464646464646";
const RECEIPT_A = "55555555-5555-4555-8555-555555555555";
const RECEIPT_B = "56565656-5656-4656-8656-565656565656";
const RECEIPT_OLD = "57575757-5757-4757-8757-575757575757";
const RECEIPT_EXPIRED = "58585858-5858-4858-8858-585858585858";
const RECEIPT_PROCESSING = "59595959-5959-4959-8959-595959595959";
const RECEIPT_CONFIRMED = "5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a";
const RECEIPT_REJECTED = "5b5b5b5b-5b5b-4b5b-8b5b-5b5b5b5b5b5b";
const RECEIPT_PDF = "5c5c5c5c-5c5c-4c5c-8c5c-5c5c5c5c5c5c";
const RECEIPT_NODOC = "5d5d5d5d-5d5d-4d5d-8d5d-5d5d5d5d5d5d";
const DOC_A = "66666666-6666-4666-8666-666666666666";
const DOC_B = "67676767-6767-4767-8767-676767676767";
const DOC_PDF = "68686868-6868-4868-8868-686868686868";
const DOC_BADPATH = "69696969-6969-4969-8969-696969696969";
const RECEIPT_BADPATH = "5e5e5e5e-5e5e-4e5e-8e5e-5e5e5e5e5e5e";
const DOC_MISSING = "6a6a6a6a-6a6a-4a6a-8a6a-6a6a6a6a6a6a";
const RECEIPT_MISSINGDOC = "5f5f5f5f-5f5f-4f5f-8f5f-5f5f5f5f5f5f";

const IMAGE_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PDF_BYTES = new TextEncoder().encode("%PDF-1.4\n%fake");

const FUTURE = "2027-01-15T00:00:00.000Z";

function receiptRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: RECEIPT_A,
    account_id: ACC_A,
    payment_request_id: REQ_A,
    parser_document_id: DOC_A,
    contact_id: CONTACT_A,
    conversation_id: CONV_A,
    message_id: "77777777-7777-4777-8777-777777777777",
    status: "needs_review",
    extracted: {
      amount: "50000.00",
      currency: "COP",
      paid_at: "2026-12-15T10:00:00-05:00",
      reference: "REF-1",
      sender_name: "Ana Gómez",
      recipient_name: "Comercio SAS",
      recipient_account_last4: "7890",
      bank_name: "Bancolombia",
    },
    match: {
      amount_matches: true,
      expected_amount_cents: 5_000_000,
      extracted_amount_cents: 5_000_000,
      delta_cents: 0,
    },
    reviewed_by_user_id: null,
    reviewed_at: null,
    review_note: null,
    created_at: "2026-12-15T12:00:00.000Z",
    updated_at: "2026-12-15T12:00:00.000Z",
    ...overrides,
  };
}

function requestRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: REQ_A,
    account_id: ACC_A,
    contact_id: CONTACT_A,
    conversation_id: CONV_A,
    deal_id: DEAL_A,
    bank_account_snapshot: {},
    amount_cents: 5_000_000,
    currency: "COP",
    concept: "Abono diciembre",
    status: "pending",
    expires_at: FUTURE,
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function docRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: DOC_A,
    account_id: ACC_A,
    purpose: "payment_receipt",
    input_kind: "image",
    source_channel: "whatsapp_media",
    status: "needs_review",
    storage_bucket: "chat-media",
    storage_path: `account-${ACC_A}/inbound/comprobante.jpg`,
    declared_mime: "image/jpeg",
    detected_mime: "image/jpeg",
    original_filename: "comprobante.jpg",
    created_at: "2026-12-15T12:00:00.000Z",
    updated_at: "2026-12-15T12:00:00.000Z",
    ...overrides,
  };
}

function baseTables(overrides: Partial<FakeTables> = {}): FakeTables {
  return {
    contacts: [
      { id: CONTACT_A, account_id: ACC_A, name: "Ana Gómez" },
      { id: CONTACT_B, account_id: ACC_B, name: "Luis B" },
    ],
    conversations: [
      { id: CONV_A, account_id: ACC_A, contact_id: CONTACT_A },
      { id: CONV_B, account_id: ACC_B, contact_id: CONTACT_B },
    ],
    deals: [
      { id: DEAL_A, account_id: ACC_A, contact_id: CONTACT_A, status: "open" },
      { id: DEAL_A, account_id: ACC_B, contact_id: CONTACT_B, status: "open" },
    ],
    manual_payment_requests: [
      requestRow(),
      requestRow({
        id: REQ_B,
        account_id: ACC_B,
        contact_id: CONTACT_B,
        conversation_id: CONV_B,
        deal_id: null,
        concept: "Cuenta B",
      }),
      requestRow({
        id: REQ_EXPIRED,
        expires_at: "2026-01-01T00:00:00.000Z",
        concept: "Vencida",
      }),
    ],
    manual_payment_receipts: [
      receiptRow(),
      receiptRow({
        id: RECEIPT_OLD,
        parser_document_id: null,
        status: "failed",
        created_at: "2026-12-14T12:00:00.000Z",
        payment_request_id: REQ_A,
        extracted: null,
        match: null,
      }),
      receiptRow({
        id: RECEIPT_PDF,
        parser_document_id: DOC_PDF,
        status: "needs_review",
        created_at: "2026-12-13T12:00:00.000Z",
      }),
      receiptRow({
        id: RECEIPT_NODOC,
        parser_document_id: null,
        status: "needs_review",
        created_at: "2026-12-13T11:00:00.000Z",
        payment_request_id: REQ_A,
      }),
      receiptRow({
        id: RECEIPT_EXPIRED,
        parser_document_id: null,
        status: "needs_review",
        created_at: "2026-12-16T12:00:00.000Z",
        payment_request_id: REQ_EXPIRED,
      }),
      receiptRow({
        id: RECEIPT_PROCESSING,
        parser_document_id: null,
        status: "processing",
        created_at: "2026-12-12T12:00:00.000Z",
        payment_request_id: REQ_A,
      }),
      receiptRow({
        id: RECEIPT_CONFIRMED,
        parser_document_id: null,
        status: "confirmed",
        created_at: "2026-12-11T12:00:00.000Z",
        payment_request_id: REQ_A,
      }),
      receiptRow({
        id: RECEIPT_REJECTED,
        parser_document_id: null,
        status: "rejected",
        created_at: "2026-12-11T11:00:00.000Z",
        payment_request_id: REQ_A,
      }),
      receiptRow({
        id: RECEIPT_BADPATH,
        parser_document_id: DOC_BADPATH,
        status: "needs_review",
        created_at: "2026-12-10T12:00:00.000Z",
      }),
      receiptRow({
        id: RECEIPT_MISSINGDOC,
        parser_document_id: DOC_MISSING,
        status: "needs_review",
        created_at: "2026-12-09T12:00:00.000Z",
      }),
      receiptRow({
        id: RECEIPT_B,
        account_id: ACC_B,
        payment_request_id: REQ_B,
        parser_document_id: DOC_B,
        contact_id: CONTACT_B,
        conversation_id: CONV_B,
        status: "needs_review",
        created_at: "2026-12-17T12:00:00.000Z",
      }),
    ],
    parser_documents: [
      docRow(),
      docRow({
        id: DOC_PDF,
        storage_bucket: "parser-documents",
        storage_path: `account-${ACC_A}/documents/comprobante.pdf`,
        declared_mime: "application/pdf",
        detected_mime: "application/pdf",
        original_filename: "comprobante.pdf",
      }),
      docRow({
        id: DOC_BADPATH,
        storage_path: `account-${ACC_B}/inbound/foreign.jpg`,
      }),
      docRow({
        id: DOC_B,
        account_id: ACC_B,
        storage_path: `account-${ACC_B}/inbound/comprobante.jpg`,
      }),
    ],
    ...overrides,
  };
}

function makeDb(
  tables: Partial<FakeTables> = {},
  options: { failing?: string[]; files?: Record<string, Uint8Array> } = {},
) {
  const full = baseTables(tables);
  const base = createFakeDb(full, new Set(options.failing ?? []));
  const files: Record<string, Uint8Array> = options.files ?? {
    [`chat-media:account-${ACC_A}/inbound/comprobante.jpg`]: IMAGE_BYTES,
    [`parser-documents:account-${ACC_A}/documents/comprobante.pdf`]: PDF_BYTES,
  };
  return {
    ...base,
    tables: full,
    storage: {
      from: (bucket: string) => ({
        download: async (path: string) => {
          const bytes = files[`${bucket}:${path}`];
          if (!bytes) return { data: null, error: { message: "not found" } };
          return { data: new Blob([new Uint8Array(bytes)]), error: null };
        },
      }),
    },
  };
}

function setCtx(
  role = "admin",
  db = makeDb(),
  accountId = ACC_A,
  userId = "user-1",
) {
  h.ctx = {
    supabase: db,
    userId,
    accountId,
    role,
    account: { id: accountId, name: "A" },
  };
  h.adminDb = db;
  return db;
}

function jsonRequest(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function params(id: string) {
  return { params: Promise.resolve({ id }) };
}

function headerOf(res: Res, name: string): string | null {
  if (!res.headers) return null;
  if (res.headers instanceof Headers) return res.headers.get(name);
  const entry = Object.entries(res.headers).find(
    ([key]) => key.toLowerCase() === name.toLowerCase(),
  );
  return entry ? entry[1] : null;
}

function tableRow(
  db: ReturnType<typeof makeDb>,
  table: string,
  id: string,
): Record<string, unknown> | undefined {
  return (db.tables[table] ?? []).find((row) => row.id === id);
}

beforeEach(() => {
  h.ctx = null;
  h.feature = true;
  h.flag = true;
  h.send.mockReset();
  h.send.mockResolvedValue({ messageId: "m-1", whatsappMessageId: "wamid-1" });
  h.cancelReminders.mockReset();
  h.cancelReminders.mockResolvedValue({
    canceledAutomations: 1,
    canceledPendings: 1,
  });
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("/api/payments/receipts — gates + list", () => {
  it("fails closed: 401 without session, 403 feature/flag off, admin+ mutations", async () => {
    setCtx("admin");
    h.ctx = null;
    expect(
      ((await LIST(new Request("http://x/api/payments/receipts"))) as unknown as Res)
        .status,
    ).toBe(401);

    setCtx("admin");
    h.feature = false;
    expect(
      ((await LIST(new Request("http://x/api/payments/receipts"))) as unknown as Res)
        .status,
    ).toBe(403);
    h.feature = true;
    h.flag = false;
    expect(
      (
        (await CONFIRM(
          jsonRequest(`http://x/api/payments/receipts/${RECEIPT_A}/confirm`, {}),
          params(RECEIPT_A),
        )) as unknown as Res
      ).status,
    ).toBe(403);

    h.flag = true;
    setCtx("viewer");
    expect(
      ((await LIST(new Request("http://x/api/payments/receipts"))) as unknown as Res)
        .status,
    ).toBe(200);
    setCtx("agent");
    expect(
      (
        (await CONFIRM(
          jsonRequest(`http://x/api/payments/receipts/${RECEIPT_A}/confirm`, {}),
          params(RECEIPT_A),
        )) as unknown as Res
      ).status,
    ).toBe(403);
    expect(
      (
        (await REJECT(
          jsonRequest(`http://x/api/payments/receipts/${RECEIPT_A}/reject`, {}),
          params(RECEIPT_A),
        )) as unknown as Res
      ).status,
    ).toBe(403);
  });

  it("lists account receipts newest-first with request summary/file flags and filters", async () => {
    setCtx("viewer");
    const res = (await LIST(
      new Request("http://x/api/payments/receipts?limit=100"),
    )) as unknown as Res;
    expect(res.status).toBe(200);
    const receipts = res.body.receipts ?? [];
    expect(receipts.length).toBeGreaterThan(0);
    expect(receipts.every((r) => r.accountId === ACC_A)).toBe(true);
    expect(receipts.some((r) => r.id === RECEIPT_B)).toBe(false);
    const ids = receipts.map((r) => r.id);
    expect(ids.indexOf(RECEIPT_A)).toBeLessThan(ids.indexOf(RECEIPT_OLD));
    const first = receipts.find((r) => r.id === RECEIPT_A)!;
    expect(first).toMatchObject({
      status: "needs_review",
      contactName: "Ana Gómez",
      detectedMime: "image/jpeg",
      fileAvailable: true,
      request: {
        id: REQ_A,
        concept: "Abono diciembre",
        amountCents: 5_000_000,
        currency: "COP",
        status: "pending",
        dealId: DEAL_A,
        contactId: CONTACT_A,
        conversationId: CONV_A,
      },
      match: { amount_matches: true },
    });
    const noDoc = receipts.find((r) => r.id === RECEIPT_NODOC)!;
    expect(noDoc.fileAvailable).toBe(false);

    __resetRateLimitForTests();
    const filtered = (await LIST(
      new Request(
        "http://x/api/payments/receipts?status=needs_review,failed&payment_request_id=44444444-4444-4444-8444-444444444444",
      ),
    )) as unknown as Res;
    expect(filtered.status).toBe(200);
    const filteredReceipts = filtered.body.receipts ?? [];
    expect(filteredReceipts.length).toBeGreaterThan(0);
    expect(
      filteredReceipts.every(
        (r) =>
          ["needs_review", "failed"].includes(String(r.status)) &&
          r.paymentRequestId === REQ_A,
      ),
    ).toBe(true);

    __resetRateLimitForTests();
    const repeated = (await LIST(
      new Request(
        `http://x/api/payments/receipts?status=needs_review&status=needs_review&contact_id=${CONTACT_A}&limit=1`,
      ),
    )) as unknown as Res;
    expect(repeated.status).toBe(200);
    expect(repeated.body.receipts).toHaveLength(1);

    for (const [query, code] of [
      ["status=paid", "invalid_status"],
      ["payment_request_id=nope", "invalid_body"],
      ["contact_id=nope", "invalid_body"],
      ["limit=0", "invalid_body"],
    ] as const) {
      __resetRateLimitForTests();
      const bad = (await LIST(
        new Request(`http://x/api/payments/receipts?${query}`),
      )) as unknown as Res;
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe(code);
    }
  });

  it("detail is account-scoped and 404 for foreign/unknown ids", async () => {
    setCtx("viewer");
    const ok = (await DETAIL(
      new Request(`http://x/api/payments/receipts/${RECEIPT_A}`),
      params(RECEIPT_A),
    )) as unknown as Res;
    expect(ok.status).toBe(200);
    expect(ok.body.receipt?.id).toBe(RECEIPT_A);

    const bad = (await DETAIL(
      new Request("http://x/api/payments/receipts/nope"),
      params("nope"),
    )) as unknown as Res;
    expect(bad.status).toBe(404);

    setCtx("viewer", makeDb(), ACC_B);
    const foreign = (await DETAIL(
      new Request(`http://x/api/payments/receipts/${RECEIPT_A}`),
      params(RECEIPT_A),
    )) as unknown as Res;
    expect(foreign.status).toBe(404);
  });
});

describe("/api/payments/receipts/[id]/file — private proxy", () => {
  it("streams image/pdf inline with no-store/nosniff and account-scoped path", async () => {
    setCtx("viewer");
    const img = (await FILE(
      new Request(`http://x/api/payments/receipts/${RECEIPT_A}/file`),
      params(RECEIPT_A),
    )) as unknown as Res;
    expect(img.status).toBe(200);
    expect(headerOf(img, "content-type")).toBe("image/jpeg");
    expect(headerOf(img, "content-disposition")).toContain("inline");
    expect(headerOf(img, "cache-control")).toContain("no-store");
    expect(headerOf(img, "x-content-type-options")).toBe("nosniff");
    const bytes = new Uint8Array(await img.arrayBuffer!());
    expect(bytes[0]).toBe(0xff);

    __resetRateLimitForTests();
    const pdf = (await FILE(
      new Request(`http://x/api/payments/receipts/${RECEIPT_PDF}/file`),
      params(RECEIPT_PDF),
    )) as unknown as Res;
    expect(pdf.status).toBe(200);
    expect(headerOf(pdf, "content-type")).toBe("application/pdf");
    expect(headerOf(pdf, "content-disposition")).toContain("inline");
  });

  it("returns 404 for null/removed/foreign/missing-file rows", async () => {
    setCtx("viewer");
    for (const id of [
      RECEIPT_NODOC,
      RECEIPT_MISSINGDOC,
      RECEIPT_BADPATH,
      RECEIPT_B,
      "not-a-uuid",
    ]) {
      __resetRateLimitForTests();
      const res = (await FILE(
        new Request(`http://x/api/payments/receipts/${id}/file`),
        params(id),
      )) as unknown as Res;
      expect(res.status).toBe(404);
    }
    __resetRateLimitForTests();
    const missingBytes = makeDb({}, { files: {} });
    setCtx("viewer", missingBytes);
    const res = (await FILE(
      new Request(`http://x/api/payments/receipts/${RECEIPT_A}/file`),
      params(RECEIPT_A),
    )) as unknown as Res;
    expect(res.status).toBe(404);
  });
});

describe("POST /api/payments/receipts/[id]/confirm", () => {
  it("confirms receipt+request and runs deal won, reminder cancel, WhatsApp bypass", async () => {
    const db = setCtx("admin");
    const res = (await CONFIRM(
      jsonRequest(`http://x/api/payments/receipts/${RECEIPT_A}/confirm`, {
        note: "Transferencia verificada",
      }),
      params(RECEIPT_A),
    )) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body.confirmation_sent).toBe(true);
    expect(res.body.receipt).toMatchObject({
      id: RECEIPT_A,
      status: "confirmed",
      reviewedByUserId: "user-1",
      reviewNote: "Transferencia verificada",
    });
    expect(res.body.request).toMatchObject({
      id: REQ_A,
      status: "confirmed",
      confirmedByUserId: "user-1",
    });
    expect(tableRow(db, "deals", DEAL_A)?.status).toBe("won");
    expect(h.cancelReminders).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: ACC_A,
        dealId: DEAL_A,
        reason: "deal_won",
      }),
    );
    expect(h.send).toHaveBeenCalledTimes(1);
    const sendArgs = h.send.mock.calls[0];
    expect(sendArgs[1]).toBe(ACC_A);
    expect(sendArgs[2]).toMatchObject({
      conversationId: CONV_A,
      messageType: "text",
      senderId: null,
      bypassConversationQuota: true,
    });
    expect(sendArgs[2].contentText).toContain("¡Confirmamos tu pago!");
    expect(sendArgs[2].contentText).toContain("Abono diciembre");
  });

  it("uses the contact conversation fallback and skips effects when absent", async () => {
    const db = makeDb({
      manual_payment_requests: [
        requestRow({ conversation_id: null, deal_id: null }),
      ],
    });
    setCtx("admin", db);
    const res = (await CONFIRM(
      jsonRequest(`http://x/api/payments/receipts/${RECEIPT_A}/confirm`, {}),
      params(RECEIPT_A),
    )) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body.confirmation_sent).toBe(true);
    expect(h.send).toHaveBeenCalledWith(
      expect.anything(),
      ACC_A,
      expect.objectContaining({ conversationId: CONV_A }),
    );
    expect(h.cancelReminders).not.toHaveBeenCalled();

    const db2 = makeDb({
      manual_payment_requests: [
        requestRow({ conversation_id: null, deal_id: null, contact_id: CONTACT_A }),
      ],
      conversations: [],
    });
    setCtx("admin", db2);
    const res2 = (await CONFIRM(
      jsonRequest(`http://x/api/payments/receipts/${RECEIPT_A}/confirm`, {}),
      params(RECEIPT_A),
    )) as unknown as Res;
    expect(res2.status).toBe(200);
    expect(res2.body.confirmation_sent).toBe(false);
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it("rejects expired, already-confirmed/processed, processing and foreign receipts", async () => {
    setCtx("admin");
    const expired = (await CONFIRM(
      jsonRequest(`http://x/api/payments/receipts/${RECEIPT_EXPIRED}/confirm`, {}),
      params(RECEIPT_EXPIRED),
    )) as unknown as Res;
    expect(expired.status).toBe(409);
    expect(expired.body.code).toBe("request_expired");

    __resetRateLimitForTests();
    for (const [id, code] of [
      [RECEIPT_PROCESSING, "invalid_status"],
      [RECEIPT_CONFIRMED, "already_confirmed"],
      [RECEIPT_REJECTED, "already_processed"],
    ] as const) {
      const res = (await CONFIRM(
        jsonRequest(`http://x/api/payments/receipts/${id}/confirm`, {}),
        params(id),
      )) as unknown as Res;
      expect(res.status).toBe(409);
      expect(res.body.code).toBe(code);
    }
    expect(h.send).not.toHaveBeenCalled();
    expect(h.cancelReminders).not.toHaveBeenCalled();

    // Second confirm after a successful one is a 409 conflict.
    __resetRateLimitForTests();
    const ok = (await CONFIRM(
      jsonRequest(`http://x/api/payments/receipts/${RECEIPT_A}/confirm`, {}),
      params(RECEIPT_A),
    )) as unknown as Res;
    expect(ok.status).toBe(200);
    const again = (await CONFIRM(
      jsonRequest(`http://x/api/payments/receipts/${RECEIPT_A}/confirm`, {}),
      params(RECEIPT_A),
    )) as unknown as Res;
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("already_confirmed");
    expect(h.send).toHaveBeenCalledTimes(1);

    __resetRateLimitForTests();
    setCtx("admin", makeDb(), ACC_B);
    const foreign = (await CONFIRM(
      jsonRequest(`http://x/api/payments/receipts/${RECEIPT_A}/confirm`, {}),
      params(RECEIPT_A),
    )) as unknown as Res;
    expect(foreign.status).toBe(404);

    __resetRateLimitForTests();
    setCtx("admin");
    const tooLong = (await CONFIRM(
      jsonRequest(`http://x/api/payments/receipts/${RECEIPT_A}/confirm`, {
        note: "x".repeat(1001),
      }),
      params(RECEIPT_A),
    )) as unknown as Res;
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.code).toBe("invalid_note");
  });

  it("keeps the confirmation when effects fail (best-effort)", async () => {
    const db = makeDb({}, { failing: ["deals"] });
    setCtx("admin", db);
    h.send.mockRejectedValueOnce(Object.assign(new Error("meta down"), { code: "network_error" }));
    h.cancelReminders.mockRejectedValueOnce(new Error("boom"));
    const res = (await CONFIRM(
      jsonRequest(`http://x/api/payments/receipts/${RECEIPT_A}/confirm`, {}),
      params(RECEIPT_A),
    )) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body.confirmation_sent).toBe(false);
    expect(res.body.receipt?.status).toBe("confirmed");
    expect(res.body.request?.status).toBe("confirmed");
    expect(console.error).toHaveBeenCalled();
  });
});

describe("POST /api/payments/receipts/[id]/reject", () => {
  it("rejects receipt with reason and leaves request pending", async () => {
    const db = setCtx("admin");
    const res = (await REJECT(
      jsonRequest(`http://x/api/payments/receipts/${RECEIPT_A}/reject`, {
        reason: "Monto no coincide",
      }),
      params(RECEIPT_A),
    )) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body.receipt).toMatchObject({
      id: RECEIPT_A,
      status: "rejected",
      reviewNote: "Monto no coincide",
      reviewedByUserId: "user-1",
    });
    expect(tableRow(db, "manual_payment_requests", REQ_A)?.status).toBe(
      "pending",
    );
    expect(h.send).not.toHaveBeenCalled();
    expect(h.cancelReminders).not.toHaveBeenCalled();

    const failed = (await REJECT(
      jsonRequest(`http://x/api/payments/receipts/${RECEIPT_OLD}/reject`, {}),
      params(RECEIPT_OLD),
    )) as unknown as Res;
    expect(failed.status).toBe(200);
    expect(failed.body.receipt?.status).toBe("rejected");
  });

  it("conflicts on processing/confirmed/foreign and validates note length", async () => {
    setCtx("admin");
    const processing = (await REJECT(
      jsonRequest(`http://x/api/payments/receipts/${RECEIPT_PROCESSING}/reject`, {}),
      params(RECEIPT_PROCESSING),
    )) as unknown as Res;
    expect(processing.status).toBe(409);
    expect(processing.body.code).toBe("invalid_status");

    const confirmed = (await REJECT(
      jsonRequest(`http://x/api/payments/receipts/${RECEIPT_CONFIRMED}/reject`, {}),
      params(RECEIPT_CONFIRMED),
    )) as unknown as Res;
    expect(confirmed.status).toBe(409);
    expect(confirmed.body.code).toBe("already_processed");

    const long = (await REJECT(
      jsonRequest(`http://x/api/payments/receipts/${RECEIPT_A}/reject`, {
        reason: "x".repeat(1001),
      }),
      params(RECEIPT_A),
    )) as unknown as Res;
    expect(long.status).toBe(400);
    expect(long.body.code).toBe("invalid_note");

    setCtx("admin", makeDb(), ACC_B);
    const foreign = (await REJECT(
      jsonRequest(`http://x/api/payments/receipts/${RECEIPT_A}/reject`, {}),
      params(RECEIPT_A),
    )) as unknown as Res;
    expect(foreign.status).toBe(404);
  });
});
