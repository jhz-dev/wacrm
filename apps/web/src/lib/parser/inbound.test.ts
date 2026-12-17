import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import { createFakeParserDb, makeDocumentRow } from "./fake-db.test-helper";
import {
  inferInboundInputKind,
  maybeEnqueueParserFromWhatsApp,
} from "./inbound";

const ACCOUNT = "22222222-2222-4222-8222-222222222222";
const CONVERSATION = "33333333-3333-4333-8333-333333333333";
const CONTACT = "44444444-4444-4444-8444-444444444444";
const MESSAGE = "55555555-5555-4555-8555-555555555555";
const DURABLE_IMAGE = `/api/media/chat-media/account-${ACCOUNT}/inbound/123-image.jpg`;
const DURABLE_XML = `/api/media/chat-media/account-${ACCOUNT}/inbound/123-factura.xml`;

const ENV_ON = { PARSER_ENABLED: "true" } as unknown as NodeJS.ProcessEnv;
const ALLOW_ALL = async () => true;

function baseArgs(
  overrides: Partial<Parameters<typeof maybeEnqueueParserFromWhatsApp>[0]> = {},
) {
  return {
    db: createFakeParserDb().db,
    accountId: ACCOUNT,
    conversationId: CONVERSATION,
    contactId: CONTACT,
    messageId: MESSAGE,
    mediaUrl: DURABLE_IMAGE,
    mediaType: "image/jpeg",
    filename: null,
    deps: {
      env: ENV_ON,
      hasModule: ALLOW_ALL,
      now: () => new Date("2026-12-15T12:00:00.000Z"),
    },
    ...overrides,
  };
}

describe("parser/inbound — allowlist inference", () => {
  it("maps allowed MIMEs and falls back to filename only for generic MIMEs", () => {
    expect(inferInboundInputKind("application/xml", null)).toBe("xml");
    expect(inferInboundInputKind("text/xml; charset=utf-8", null)).toBe("xml");
    expect(inferInboundInputKind("application/zip", null)).toBe("zip");
    expect(inferInboundInputKind("application/pdf", null)).toBe("pdf");
    expect(inferInboundInputKind("image/jpeg", null)).toBe("image");
    expect(inferInboundInputKind("image/png", null)).toBe("image");
    expect(inferInboundInputKind("image/webp", null)).toBe("image");
    expect(inferInboundInputKind("application/octet-stream", "factura.XML")).toBe(
      "xml",
    );
    expect(inferInboundInputKind("text/plain", "factura.pdf")).toBe("pdf");
    expect(
      inferInboundInputKind(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "factura.xml",
      ),
    ).toBeNull();
    expect(inferInboundInputKind("application/octet-stream", "notes.txt")).toBeNull();
    expect(inferInboundInputKind(null, "foto.jpg")).toBe("image");
  });
});

describe("parser/inbound — maybeEnqueueParserFromWhatsApp", () => {
  it("enqueues a queued whatsapp_media row for eligible durable images", async () => {
    const fake = createFakeParserDb();
    const result = await maybeEnqueueParserFromWhatsApp(
      baseArgs({ db: fake.db }),
    );
    expect(result.enqueued).toBe(true);
    expect(result.documentId).toMatch(/^[0-9a-f-]{36}$/);
    expect(fake.documents()).toHaveLength(1);
    expect(fake.documents()[0]).toMatchObject({
      account_id: ACCOUNT,
      source_channel: "whatsapp_media",
      input_kind: "image",
      status: "queued",
      contact_id: CONTACT,
      conversation_id: CONVERSATION,
      message_id: MESSAGE,
      storage_bucket: "chat-media",
      storage_path: `account-${ACCOUNT}/inbound/123-image.jpg`,
      original_filename: null,
      declared_mime: "image/jpeg",
      size_bytes: 0,
      sha256: null,
      next_attempt_at: "2026-12-15T12:00:00.000Z",
    });
    // Only enqueue: never copies bytes or downloads from Meta.
    expect(fake.uploads).toHaveLength(0);
    expect(fake.removes).toHaveLength(0);
  });

  it("enqueues XML documents with sanitized filenames", async () => {
    const fake = createFakeParserDb();
    const result = await maybeEnqueueParserFromWhatsApp(
      baseArgs({
        db: fake.db,
        mediaUrl: DURABLE_XML,
        mediaType: "application/xml",
        filename: "../factura 1.xml",
      }),
    );
    expect(result.enqueued).toBe(true);
    expect(fake.documents()[0]).toMatchObject({
      input_kind: "xml",
      original_filename: "factura 1.xml",
      declared_mime: "application/xml",
      storage_path: `account-${ACCOUNT}/inbound/123-factura.xml`,
    });
  });

  it("fails closed when disabled, module missing, or module check throws", async () => {
    const fake = createFakeParserDb();
    expect(
      await maybeEnqueueParserFromWhatsApp(
        baseArgs({
          db: fake.db,
          deps: {
            env: {} as NodeJS.ProcessEnv,
            hasModule: ALLOW_ALL,
            now: () => new Date(),
          },
        }),
      ),
    ).toEqual({ enqueued: false, reason: "unavailable" });

    expect(
      await maybeEnqueueParserFromWhatsApp(
        baseArgs({
          db: fake.db,
          deps: {
            env: ENV_ON,
            hasModule: async () => false,
            now: () => new Date(),
          },
        }),
      ),
    ).toEqual({ enqueued: false, reason: "unavailable" });

    expect(
      await maybeEnqueueParserFromWhatsApp(
        baseArgs({
          db: fake.db,
          deps: {
            env: ENV_ON,
            hasModule: async () => {
              throw new Error("db down");
            },
            now: () => new Date(),
          },
        }),
      ),
    ).toEqual({ enqueued: false, reason: "unavailable" });
    expect(fake.documents()).toHaveLength(0);
  });

  it("ignores proxy URLs, foreign-account paths and unsupported MIMEs", async () => {
    const fake = createFakeParserDb();
    expect(
      await maybeEnqueueParserFromWhatsApp(
        baseArgs({
          db: fake.db,
          mediaUrl: "/api/whatsapp/media/123",
        }),
      ),
    ).toEqual({ enqueued: false, reason: "invalid_media" });

    expect(
      await maybeEnqueueParserFromWhatsApp(
        baseArgs({
          db: fake.db,
          mediaUrl: `/api/media/chat-media/account-99999999-9999-4999-8999-999999999999/inbound/x.jpg`,
        }),
      ),
    ).toEqual({ enqueued: false, reason: "invalid_media" });

    expect(
      await maybeEnqueueParserFromWhatsApp(
        baseArgs({
          db: fake.db,
          mediaType:
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          filename: "factura.xml",
        }),
      ),
    ).toEqual({ enqueued: false, reason: "unsupported_type" });

    expect(fake.documents()).toHaveLength(0);
  });

  it("dedupes by message_id pre-check and unique violation without throwing", async () => {
    const existingFake = createFakeParserDb({
      documents: [
        makeDocumentRow({
          id: "11111111-1111-4111-8111-111111111111",
          account_id: ACCOUNT,
          message_id: MESSAGE,
          source_channel: "whatsapp_media",
          storage_bucket: "chat-media",
        }),
      ],
    });
    expect(
      await maybeEnqueueParserFromWhatsApp(baseArgs({ db: existingFake.db })),
    ).toEqual({ enqueued: false, reason: "duplicate" });
    expect(existingFake.documents()).toHaveLength(1);

    const raceFake = createFakeParserDb({
      insertError: { code: "23505", message: "uq_parser_documents_account_message" },
    });
    expect(
      await maybeEnqueueParserFromWhatsApp(baseArgs({ db: raceFake.db })),
    ).toEqual({ enqueued: false, reason: "duplicate" });
    expect(raceFake.documents()).toHaveLength(0);
  });

  it("respects monthly quota buckets", async () => {
    const fake = createFakeParserDb({
      documents: [
        makeDocumentRow({
          id: "11111111-1111-4111-8111-111111111111",
          account_id: ACCOUNT,
          input_kind: "xml",
          created_at: "2026-12-01T00:00:00.000Z",
        }),
      ],
    });
    const result = await maybeEnqueueParserFromWhatsApp(
      baseArgs({
        db: fake.db,
        mediaUrl: DURABLE_XML,
        mediaType: "application/xml",
        deps: {
          env: {
            PARSER_ENABLED: "true",
            PARSER_XML_MONTHLY_CAP: "1",
          } as unknown as NodeJS.ProcessEnv,
          hasModule: ALLOW_ALL,
          now: () => new Date("2026-12-15T12:00:00.000Z"),
        },
      }),
    );
    expect(result).toEqual({ enqueued: false, reason: "cap_reached" });
    expect(fake.documents()).toHaveLength(1);
  });

  it("never throws and logs no document content or filename on failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const throwingDb = {
      from: () => {
        throw new Error("secret supplier 900123456 factura-confidencial.xml");
      },
    } as unknown as SupabaseClient;
    const result = await maybeEnqueueParserFromWhatsApp(
      baseArgs({
        db: throwingDb,
        filename: "factura-confidencial.xml",
      }),
    );
    expect(result).toEqual({ enqueued: false, reason: "error" });
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain("900123456");
    expect(logged).not.toContain("factura-confidencial");
    expect(logged).not.toContain("secret");
    warn.mockRestore();
  });
});
