import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";

import { maybeEnqueuePaymentReceiptFromWhatsApp } from "./receipt-inbound";

const ACCOUNT = "22222222-2222-4222-8222-222222222222";
const OTHER_ACCOUNT = "33333333-3333-4333-8333-333333333333";
const CONVERSATION = "44444444-4444-4444-8444-444444444444";
const CONTACT = "55555555-5555-4555-8555-555555555555";
const MESSAGE = "66666666-6666-4666-8666-666666666666";
const REQUEST = "77777777-7777-4777-8777-777777777777";
const REQUEST_OTHER_CONV = "88888888-8888-4888-8888-888888888888";
const NOW = new Date("2026-12-17T12:00:00.000Z");
const DURABLE_IMAGE = `/api/media/chat-media/account-${ACCOUNT}/inbound/123-foto.jpg`;
const DURABLE_PDF = `/api/media/chat-media/account-${ACCOUNT}/inbound/123-comprobante.pdf`;

function requestRow(overrides: Record<string, unknown> = {}) {
  return {
    id: REQUEST,
    account_id: ACCOUNT,
    contact_id: CONTACT,
    conversation_id: CONVERSATION,
    status: "pending",
    expires_at: "2027-01-15T00:00:00.000Z",
    created_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function baseTables(overrides: Partial<FakeTables> = {}): FakeTables {
  return {
    manual_payment_requests: [
      requestRow(),
      requestRow({
        id: "99999999-9999-4999-8999-999999999999",
        expires_at: "2026-12-01T00:00:00.000Z",
        created_at: "2026-12-02T00:00:00.000Z",
      }),
    ],
    parser_documents: [],
    manual_payment_receipts: [],
    ...overrides,
  };
}

function makeFakeDb(
  tables: FakeTables = baseTables(),
  failing: string[] = [],
): SupabaseClient {
  return createFakeDb(tables, new Set(failing)) as unknown as SupabaseClient;
}

function baseArgs(
  options: {
    db?: SupabaseClient;
    tables?: Partial<FakeTables>;
    failing?: string[];
    overrides?: Partial<
      Parameters<typeof maybeEnqueuePaymentReceiptFromWhatsApp>[0]
    >;
    hasFeature?: boolean;
    isEnabled?: boolean;
  } = {},
) {
  const db: SupabaseClient =
    options.db ??
    makeFakeDb(baseTables(options.tables), options.failing ?? []);
  const hasFeature =
    options.hasFeature === undefined
      ? vi.fn(async () => true)
      : vi.fn(async () => options.hasFeature!);
  const isEnabled =
    options.isEnabled === undefined
      ? vi.fn(async () => true)
      : vi.fn(async () => options.isEnabled!);
  return {
    db,
    accountId: ACCOUNT,
    conversationId: CONVERSATION,
    contactId: CONTACT,
    messageId: MESSAGE,
    mediaUrl: DURABLE_IMAGE,
    mediaType: "image/jpeg",
    filename: null,
    deps: {
      hasFeature,
      isEnabled,
      now: () => NOW,
    },
    ...options.overrides,
  };
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("payments/receipt-inbound — gates", () => {
  it("fails closed when feature or flag is off or checks throw", async () => {
    const tables = baseTables();
    for (const opts of [
      { hasFeature: false },
      { isEnabled: false },
    ]) {
      const db = makeFakeDb(baseTables());
      const res = await maybeEnqueuePaymentReceiptFromWhatsApp(
        baseArgs({ db, tables, ...opts }),
      );
      expect(res).toEqual({ enqueued: false, reason: "unavailable" });
    }
    const db = makeFakeDb(baseTables());
    const res = await maybeEnqueuePaymentReceiptFromWhatsApp(
      baseArgs({
        db,
        overrides: {
          deps: {
            hasFeature: async () => {
              throw new Error("db down");
            },
            isEnabled: async () => true,
            now: () => NOW,
          },
        },
      }),
    );
    expect(res).toEqual({ enqueued: false, reason: "unavailable" });
    expect((db as unknown as { tables?: unknown })).toBeTruthy();
  });

  it("returns no_pending_request when none is pending/non-expired", async () => {
    const db = makeFakeDb(
      baseTables({
        manual_payment_requests: [
          requestRow({ id: "a1111111-1111-4111-8111-111111111111", status: "confirmed" }),
          requestRow({
            id: "a2222222-2222-4222-8222-222222222222",
            expires_at: "2026-12-01T00:00:00.000Z",
          }),
        ],
      }),
    );
    const res = await maybeEnqueuePaymentReceiptFromWhatsApp(baseArgs({ db }));
    expect(res).toEqual({ enqueued: false, reason: "no_pending_request" });
  });

  it("rejects proxy/foreign/other-bucket media and XML/ZIP/SVG types", async () => {
    for (const mediaUrl of [
      "https://lookaside.fbsbx.com/whatsapp/abc",
      `/api/media/chat-media/account-${OTHER_ACCOUNT}/inbound/foto.jpg`,
      `/api/media/chat-media/account-other/inbound/foto.jpg`,
      `/api/media/avatars/account-${ACCOUNT}/foto.jpg`,
    ]) {
      const db = makeFakeDb(baseTables());
      const res = await maybeEnqueuePaymentReceiptFromWhatsApp(
        baseArgs({ db, overrides: { mediaUrl } }),
      );
      expect(res).toEqual({ enqueued: false, reason: "invalid_media" });
    }
    for (const [mediaType, filename] of [
      ["application/xml", "factura.xml"],
      ["application/zip", "factura.zip"],
      ["image/svg+xml", "logo.svg"],
      ["application/msword", "doc.doc"],
    ] as const) {
      const db = makeFakeDb(baseTables());
      const res = await maybeEnqueuePaymentReceiptFromWhatsApp(
        baseArgs({
          db,
          overrides: { mediaUrl: DURABLE_PDF, mediaType, filename },
        }),
      );
      expect(res).toEqual({ enqueued: false, reason: "unsupported_type" });
    }
  });

  it("dedupes pre-existing parser documents and receipt rows by message id", async () => {
    const parserDb = makeFakeDb(
      baseTables({
        parser_documents: [
          {
            id: "b1111111-1111-4111-8111-111111111111",
            account_id: ACCOUNT,
            purpose: "parser",
            message_id: MESSAGE,
          },
        ],
      }),
    );
    expect(
      await maybeEnqueuePaymentReceiptFromWhatsApp(baseArgs({ db: parserDb })),
    ).toEqual({ enqueued: false, reason: "duplicate" });

    const receiptDb = makeFakeDb(
      baseTables({
        manual_payment_receipts: [
          {
            id: "b2222222-2222-4222-8222-222222222222",
            account_id: ACCOUNT,
            message_id: MESSAGE,
          },
        ],
      }),
    );
    expect(
      await maybeEnqueuePaymentReceiptFromWhatsApp(baseArgs({ db: receiptDb })),
    ).toEqual({ enqueued: false, reason: "duplicate" });
  });
});

describe("payments/receipt-inbound — happy path", () => {
  it("enqueues payment_receipt parser doc + processing receipt row for images", async () => {
    const tables = baseTables();
    const db = makeFakeDb(tables);
    const res = await maybeEnqueuePaymentReceiptFromWhatsApp(baseArgs({ db }));
    expect(res.enqueued).toBe(true);
    expect(res.documentId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.receiptId).toMatch(/^[0-9a-f-]{36}$/);
    expect(tables.parser_documents).toHaveLength(1);
    expect(tables.parser_documents[0]).toMatchObject({
      id: res.documentId,
      account_id: ACCOUNT,
      purpose: "payment_receipt",
      doc_type: null,
      input_kind: "image",
      source_channel: "whatsapp_media",
      contact_id: CONTACT,
      conversation_id: CONVERSATION,
      message_id: MESSAGE,
      payment_request_id: REQUEST,
      storage_bucket: "chat-media",
      storage_path: `account-${ACCOUNT}/inbound/123-foto.jpg`,
      declared_mime: "image/jpeg",
      detected_mime: null,
      status: "queued",
      size_bytes: 0,
      sha256: null,
      next_attempt_at: NOW.toISOString(),
    });
    expect(tables.manual_payment_receipts).toHaveLength(1);
    expect(tables.manual_payment_receipts[0]).toMatchObject({
      id: res.receiptId,
      account_id: ACCOUNT,
      payment_request_id: REQUEST,
      parser_document_id: res.documentId,
      contact_id: CONTACT,
      conversation_id: CONVERSATION,
      message_id: MESSAGE,
      status: "processing",
    });
  });

  it("accepts PDF with sanitized filename and fallback extension inference", async () => {
    const tables = baseTables();
    const db = makeFakeDb(tables);
    const res = await maybeEnqueuePaymentReceiptFromWhatsApp(
      baseArgs({
        db,
        overrides: {
          mediaUrl: DURABLE_PDF,
          mediaType: "application/octet-stream",
          filename: "../comprobante.pdf",
        },
      }),
    );
    expect(res.enqueued).toBe(true);
    expect(tables.parser_documents[0]).toMatchObject({
      input_kind: "pdf",
      original_filename: "comprobante.pdf",
      declared_mime: "application/octet-stream",
    });
  });

  it("prefers the request in the same conversation, else newest pending", async () => {
    const tables = baseTables({
      manual_payment_requests: [
        requestRow({
          id: REQUEST_OTHER_CONV,
          conversation_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          created_at: "2026-12-10T00:00:00.000Z",
        }),
        requestRow({
          id: REQUEST,
          conversation_id: CONVERSATION,
          created_at: "2026-12-01T00:00:00.000Z",
        }),
      ],
    });
    const db = makeFakeDb(tables);
    const res = await maybeEnqueuePaymentReceiptFromWhatsApp(baseArgs({ db }));
    expect(res.enqueued).toBe(true);
    expect(tables.parser_documents[0].payment_request_id).toBe(REQUEST);

    const fallbackTables = baseTables({
      manual_payment_requests: [
        requestRow({
          id: REQUEST_OTHER_CONV,
          conversation_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          created_at: "2026-12-10T00:00:00.000Z",
        }),
        requestRow({
          id: REQUEST,
          conversation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          created_at: "2026-12-01T00:00:00.000Z",
        }),
      ],
    });
    const fallbackDb = makeFakeDb(fallbackTables);
    const fallback = await maybeEnqueuePaymentReceiptFromWhatsApp(
      baseArgs({ db: fallbackDb }),
    );
    expect(fallback.enqueued).toBe(true);
    expect(fallbackTables.parser_documents[0].payment_request_id).toBe(
      REQUEST_OTHER_CONV,
    );
  });

  it("cleans up orphan parser doc when receipt insert fails, and never throws", async () => {
    const tables = baseTables();
    const base = makeFakeDb(tables);
    const db = {
      ...base,
      from(table: string) {
        if (table !== "manual_payment_receipts") return base.from(table);
        const real = base.from(table) as unknown as {
          select: (...args: unknown[]) => unknown;
        };
        return {
          select: (...args: unknown[]) => real.select(...args),
          insert: () => ({
            select: () => ({
              maybeSingle: async () => ({
                data: null,
                error: { code: "500", message: "insert failed" },
              }),
            }),
          }),
        };
      },
    } as unknown as SupabaseClient;
    const res = await maybeEnqueuePaymentReceiptFromWhatsApp(baseArgs({ db }));
    expect(res).toEqual({
      enqueued: false,
      reason: "receipt_insert_failed",
    });
    expect(tables.parser_documents).toHaveLength(0);

    const failingParserTables = baseTables();
    const failingParserBase = makeFakeDb(failingParserTables);
    const failingParser = {
      ...failingParserBase,
      from(table: string) {
        if (table !== "parser_documents") {
          return failingParserBase.from(table);
        }
        const real = failingParserBase.from(table) as unknown as {
          select: (...args: unknown[]) => unknown;
        };
        return {
          select: (...args: unknown[]) => real.select(...args),
          insert: () => ({
            select: () => ({
              maybeSingle: async () => ({
                data: null,
                error: { code: "500", message: "insert failed" },
              }),
            }),
          }),
        };
      },
    } as unknown as SupabaseClient;
    const insertFail = await maybeEnqueuePaymentReceiptFromWhatsApp(
      baseArgs({ db: failingParser }),
    );
    expect(insertFail).toEqual({ enqueued: false, reason: "insert_failed" });

    const throwingDb = {
      from() {
        throw new Error("boom");
      },
    } as unknown as SupabaseClient;
    const unexpected = await maybeEnqueuePaymentReceiptFromWhatsApp(
      baseArgs({ db: throwingDb }),
    );
    expect(unexpected).toEqual({ enqueued: false, reason: "error" });
  });
});
