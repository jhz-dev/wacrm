import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  __resetFeatureFlagsCacheForTests,
  __setFeatureFlagForTests,
} from "@/lib/feature-flags/server";
import { SendMessageError } from "@/lib/whatsapp/send-message";

import { enqueueDelivery, processDeliveryJob } from "./delivery";
import {
  createFakeDianDb,
  makeConfigRow,
  makeInvoiceRow,
  makeProfileRow,
} from "./fake-db.test-helper";
import type { DianStorageClient } from "./storage";
import { DianError, type DianInvoiceRow, type DianOutboxRow } from "./types";
import { processDianJob } from "./worker";

const ACC = "acc-1";
const OTHER = "acc-2";
const INVOICE_ID = "11111111-1111-4111-8111-111111111111";
const CONTACT_ID = "22222222-2222-4222-8222-222222222222";
const CONV_ID = "44444444-4444-4444-8444-444444444444";
const CUFE = "c".repeat(96);
const NOW = new Date("2026-12-15T12:00:00.000Z");
const ENV_OFF = {} as unknown as NodeJS.ProcessEnv;
const ENV_EMAIL = {
  DIAN_EMAIL_FROM: "facturacion@example.test",
  RESEND_API_KEY: "re_synthetic_key",
} as unknown as NodeJS.ProcessEnv;

function acceptedInvoice(
  overrides: Partial<DianInvoiceRow> = {},
): DianInvoiceRow {
  return makeInvoiceRow({
    id: INVOICE_ID,
    account_id: ACC,
    document_type: "invoice",
    status: "accepted",
    contact_id: CONTACT_ID,
    conversation_id: CONV_ID,
    prefix: "FE",
    number: 42,
    cufe: CUFE,
    total_cents: 11_900,
    subtotal_cents: 10_000,
    iva_cents: 1_900,
    tax_total_cents: 1_900,
    accepted_at: "2026-12-15T10:00:00.000Z",
    xml_path: `account-${ACC}/invoices/${INVOICE_ID}/document.xml`,
    pdf_path: `account-${ACC}/invoices/${INVOICE_ID}/document.pdf`,
    ...overrides,
  });
}

function setup(overrides: {
  invoice?: Partial<DianInvoiceRow>;
  conversation?: Record<string, unknown> | null;
  contactEmail?: string | null;
  profileEmail?: string | null;
  env?: NodeJS.ProcessEnv;
} = {}) {
  const conversation =
    overrides.conversation === undefined
      ? {
          id: CONV_ID,
          account_id: ACC,
          contact_id: CONTACT_ID,
          last_inbound_at: "2026-12-15T10:00:00.000Z",
        }
      : overrides.conversation;
  return createFakeDianDb({
    accounts: [{ id: ACC, owner_user_id: "owner-1" }],
    contacts: [
      {
        id: CONTACT_ID,
        account_id: ACC,
        name: "Cliente Test",
        email:
          overrides.contactEmail === undefined
            ? "cliente@example.test"
            : overrides.contactEmail,
      },
    ],
    conversations: conversation ? [conversation] : [],
    dian_configs: [
      makeConfigRow({
        id: "cfg-1",
        account_id: ACC,
        status: "validated",
        environment: "test",
        legal_name: "Emisor Test SAS",
        email: "emisor@example.test",
      }),
    ],
    dian_contact_profiles: [
      makeProfileRow({
        account_id: ACC,
        contact_id: CONTACT_ID,
        email:
          overrides.profileEmail === undefined
            ? "perfil@example.test"
            : overrides.profileEmail,
      }),
    ],
    dian_invoices: [acceptedInvoice(overrides.invoice)],
    dian_outbox: [],
    dian_events: [],
  });
}

function makeJob(overrides: Partial<DianOutboxRow> = {}): DianOutboxRow {
  return {
    id: "job-send",
    account_id: ACC,
    invoice_id: INVOICE_ID,
    job_type: "send_whatsapp",
    dedupe_key: `send:${INVOICE_ID}:req-1`,
    payload: {
      channel: "whatsapp",
      requestId: "req-1",
      conversationId: CONV_ID,
    },
    status: "processing",
    attempts: 1,
    max_attempts: 5,
    next_attempt_at: "2026-12-15T12:00:00.000Z",
    locked_at: "2026-12-15T12:00:00.000Z",
    locked_by: "worker-test",
    lease_until: "2026-12-15T12:02:00.000Z",
    last_error_code: null,
    last_error_message: null,
    completed_at: null,
    created_at: "2026-12-15T12:00:00.000Z",
    updated_at: "2026-12-15T12:00:00.000Z",
    ...overrides,
  };
}

function pushJob(
  fake: ReturnType<typeof createFakeDianDb>,
  job: DianOutboxRow,
): DianOutboxRow {
  fake
    .tableRows("dian_outbox")
    .push(job as unknown as Record<string, unknown>);
  return job;
}

function storageStub(options: {
  signedUrlError?: boolean;
  downloadError?: boolean;
} = {}) {
  const signCalls: Array<{ path: string; ttl: number }> = [];
  const downloadCalls: string[] = [];
  const client = {
    storage: {
      from: () => ({
        createSignedUrl: async (path: string, ttl: number) => {
          signCalls.push({ path, ttl });
          if (options.signedUrlError) {
            return { data: null, error: "sign failed" };
          }
          return {
            data: {
              signedUrl: `https://storage.example.test/signed/${path}?ttl=${ttl}`,
            },
            error: null,
          };
        },
        download: async (path: string) => {
          downloadCalls.push(path);
          if (options.downloadError) {
            return { data: null, error: "not found" };
          }
          const body = path.endsWith(".xml")
            ? '<?xml version="1.0"?><Invoice/>'
            : "%PDF-1.4\n% synthetic\n%%EOF";
          return { data: new Blob([body]), error: null };
        },
        upload: async () => ({ error: null }),
        remove: async () => ({ error: null }),
      }),
    },
  } as unknown as DianStorageClient;
  return { client, signCalls, downloadCalls };
}

function workerDeps(extra: Record<string, unknown> = {}) {
  return {
    env: ENV_OFF,
    now: () => NOW,
    hasModule: async () => true,
    ...extra,
  };
}

beforeEach(() => {
  __resetFeatureFlagsCacheForTests();
  __setFeatureFlagForTests("dian_enabled", true);
  __setFeatureFlagForTests("dian_email_enabled", true);
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  __resetFeatureFlagsCacheForTests();
});

describe("dian/delivery — enqueue", () => {
  it("requires an accepted document with stored XML/PDF", async () => {
    const draft = setup({ invoice: { status: "draft" } });
    await expect(
      enqueueDelivery(draft.db, ACC, INVOICE_ID, "user-1", {
        channel: "whatsapp",
        conversationId: CONV_ID,
        requestId: "req-1",
      }),
    ).rejects.toMatchObject({ code: "invalid_status" });

    const noDocs = setup({ invoice: { xml_path: null, pdf_path: null } });
    await expect(
      enqueueDelivery(noDocs.db, ACC, INVOICE_ID, "user-1", {
        channel: "whatsapp",
        conversationId: CONV_ID,
        requestId: "req-1",
      }),
    ).rejects.toMatchObject({ code: "not_ready" });

    await expect(
      enqueueDelivery(draft.db, OTHER, INVOICE_ID, "user-1", {
        channel: "whatsapp",
        conversationId: CONV_ID,
        requestId: "req-1",
      }),
    ).rejects.toMatchObject({ code: "invoice_not_found" });
  });

  it("validates whatsapp conversation belongs to the account/contact", async () => {
    const fake = setup({
      conversation: {
        id: CONV_ID,
        account_id: ACC,
        contact_id: "other-contact",
        last_inbound_at: "2026-12-15T10:00:00.000Z",
      },
    });
    await expect(
      enqueueDelivery(fake.db, ACC, INVOICE_ID, "user-1", {
        channel: "whatsapp",
        conversationId: CONV_ID,
        requestId: "req-1",
      }),
    ).rejects.toMatchObject({ code: "conversation_not_found" });

    const cross = setup({
      conversation: {
        id: CONV_ID,
        account_id: OTHER,
        contact_id: CONTACT_ID,
        last_inbound_at: "2026-12-15T10:00:00.000Z",
      },
    });
    await expect(
      enqueueDelivery(cross.db, ACC, INVOICE_ID, "user-1", {
        channel: "whatsapp",
        conversationId: CONV_ID,
        requestId: "req-1",
      }),
    ).rejects.toMatchObject({ code: "conversation_not_found" });
  });

  it("enqueues send_whatsapp deduped by requestId and records delivery_queued", async () => {
    const fake = setup();
    const first = await enqueueDelivery(
      fake.db,
      ACC,
      INVOICE_ID,
      "user-1",
      {
        channel: "whatsapp",
        conversationId: CONV_ID,
        requestId: "req-1",
      },
      { env: ENV_OFF, now: NOW },
    );
    expect(first.replayed).toBe(false);
    expect(first.job.job_type).toBe("send_whatsapp");
    expect(first.job.dedupe_key).toBe(`send:${INVOICE_ID}:req-1`);
    expect(first.job.payload).toMatchObject({
      channel: "whatsapp",
      requestId: "req-1",
      conversationId: CONV_ID,
    });
    expect(fake.tableRows("dian_outbox")).toHaveLength(1);
    expect(fake.tableRows("dian_events")).toHaveLength(1);
    expect(fake.tableRows("dian_events")[0]).toMatchObject({
      event_type: "delivery_queued",
      payload: { channel: "whatsapp", request_id: "req-1" },
    });

    const replay = await enqueueDelivery(
      fake.db,
      ACC,
      INVOICE_ID,
      "user-1",
      {
        channel: "whatsapp",
        conversationId: CONV_ID,
        requestId: "req-1",
      },
      { env: ENV_OFF, now: NOW },
    );
    expect(replay.replayed).toBe(true);
    expect(replay.job.id).toBe(first.job.id);
    expect(fake.tableRows("dian_outbox")).toHaveLength(1);
    expect(fake.tableRows("dian_events")).toHaveLength(1);

    const second = await enqueueDelivery(
      fake.db,
      ACC,
      INVOICE_ID,
      "user-1",
      {
        channel: "whatsapp",
        conversationId: CONV_ID,
        requestId: "req-2",
      },
      { env: ENV_OFF, now: NOW },
    );
    expect(second.replayed).toBe(false);
    expect(fake.tableRows("dian_outbox")).toHaveLength(2);
  });

  it("requires email configuration and resolves recipient override/contact/profile", async () => {
    const fake = setup();
    await expect(
      enqueueDelivery(fake.db, ACC, INVOICE_ID, "user-1", {
        channel: "email",
        requestId: "req-email",
      }),
    ).rejects.toMatchObject({ code: "email_not_configured" });

    const withOverride = await enqueueDelivery(
      fake.db,
      ACC,
      INVOICE_ID,
      "user-1",
      {
        channel: "email",
        email: "override@example.test",
        requestId: "req-email",
      },
      { env: ENV_EMAIL, now: NOW },
    );
    expect(withOverride.job.job_type).toBe("send_email");
    expect(withOverride.job.payload).toMatchObject({
      channel: "email",
      requestId: "req-email",
      email: "override@example.test",
    });

    const custom = setup({
      contactEmail: "contacto@example.test",
      profileEmail: null,
    });
    const fromContact = await enqueueDelivery(
      custom.db,
      ACC,
      INVOICE_ID,
      "user-1",
      { channel: "email", requestId: "req-email-2" },
      { env: ENV_EMAIL, now: NOW },
    );
    expect(fromContact.job.payload).toMatchObject({
      email: "contacto@example.test",
    });

    const noEmail = setup({ contactEmail: null, profileEmail: null });
    await expect(
      enqueueDelivery(
        noEmail.db,
        ACC,
        INVOICE_ID,
        "user-1",
        { channel: "email", requestId: "req-email-3" },
        { env: ENV_EMAIL, now: NOW },
      ),
    ).rejects.toMatchObject({ code: "invalid_email" });

    await expect(
      enqueueDelivery(
        fake.db,
        ACC,
        INVOICE_ID,
        "user-1",
        { channel: "email", email: "not-an-email", requestId: "req-email-4" },
        { env: ENV_EMAIL, now: NOW },
      ),
    ).rejects.toMatchObject({ code: "invalid_email" });
  });
});

describe("dian/delivery — worker whatsapp", () => {
  it("signs the PDF with a short TTL and sends a document message", async () => {
    const fake = setup();
    const storage = storageStub();
    const sendWhatsapp = vi.fn(async () => ({
      messageId: "msg-1",
      whatsappMessageId: "wamid.1",
    }));
    const outcome = await processDeliveryJob(
      fake.db,
      pushJob(fake, makeJob()),
      workerDeps({
        storage: storage.client,
        sendWhatsapp,
      }) as Parameters<typeof processDeliveryJob>[2],
    );
    expect(outcome).toEqual({ outcome: "ok" });
    expect(storage.signCalls).toEqual([
      {
        path: `account-${ACC}/invoices/${INVOICE_ID}/document.pdf`,
        ttl: 600,
      },
    ]);
    expect(sendWhatsapp).toHaveBeenCalledWith(
      fake.db,
      ACC,
      expect.objectContaining({
        conversationId: CONV_ID,
        messageType: "document",
        filename: "Factura-FE-42.pdf",
        mediaUrl: expect.stringContaining("https://storage.example.test/signed/"),
        contentText: expect.stringContaining("FE-42"),
        bypassConversationQuota: true,
      }),
    );
    const job = fake.tableRows("dian_outbox").find((row) => row.id === "job-send");
    expect(job?.status).toBe("done");
    const sent = fake.tableRows("dian_events").find(
      (row) => row.event_type === "delivery_sent",
    );
    expect(sent?.payload).toMatchObject({
      channel: "whatsapp",
      request_id: "req-1",
      ok: true,
      message_id: "msg-1",
    });
    expect(JSON.stringify(sent?.payload)).not.toContain("storage.example.test");
    expect(JSON.stringify(sent?.payload)).not.toContain("signed");
  });

  it("fails cleanly outside the 24h window without calling Meta", async () => {
    const fake = setup({
      conversation: {
        id: CONV_ID,
        account_id: ACC,
        contact_id: CONTACT_ID,
        last_inbound_at: "2026-12-14T10:00:00.000Z",
      },
    });
    const sendWhatsapp = vi.fn();
    const outcome = await processDeliveryJob(
      fake.db,
      pushJob(fake, makeJob()),
      workerDeps({
        storage: storageStub().client,
        sendWhatsapp,
      }) as Parameters<typeof processDeliveryJob>[2],
    );
    expect(outcome).toEqual({ outcome: "failed" });
    expect(sendWhatsapp).not.toHaveBeenCalled();
    const job = fake.tableRows("dian_outbox").find((row) => row.id === "job-send");
    expect(job?.status).toBe("failed");
    expect(job?.last_error_code).toBe("outside_window");
    const failed = fake.tableRows("dian_events").find(
      (row) => row.event_type === "delivery_failed",
    );
    expect(failed?.payload).toMatchObject({
      channel: "whatsapp",
      error_code: "outside_window",
      ok: false,
    });
  });

  it("maps Meta send failures to delivery_failed without retries", async () => {
    const fake = setup();
    const sendWhatsapp = vi.fn(async () => {
      throw new SendMessageError("meta_error", "Meta API error: test", 502);
    });
    const outcome = await processDeliveryJob(
      fake.db,
      pushJob(fake, makeJob()),
      workerDeps({
        storage: storageStub().client,
        sendWhatsapp,
      }) as Parameters<typeof processDeliveryJob>[2],
    );
    expect(outcome).toEqual({ outcome: "failed" });
    const job = fake.tableRows("dian_outbox").find((row) => row.id === "job-send");
    expect(job?.status).toBe("failed");
    expect(job?.last_error_code).toBe("send_failed");
    expect(
      fake
        .tableRows("dian_events")
        .some((row) => row.event_type === "delivery_failed"),
    ).toBe(true);
  });

  it("fails cleanly when documents are missing and enqueues fetch_documents", async () => {
    const fake = setup({ invoice: { xml_path: null, pdf_path: null } });
    const sendWhatsapp = vi.fn();
    const outcome = await processDeliveryJob(
      fake.db,
      pushJob(fake, makeJob()),
      workerDeps({
        storage: storageStub().client,
        sendWhatsapp,
      }) as Parameters<typeof processDeliveryJob>[2],
    );
    expect(outcome).toEqual({ outcome: "failed" });
    expect(sendWhatsapp).not.toHaveBeenCalled();
    const deliveryJob = fake
      .tableRows("dian_outbox")
      .find((row) => row.id === "job-send");
    expect(deliveryJob?.status).toBe("failed");
    expect(deliveryJob?.last_error_code).toBe("not_ready");
    const docsJob = fake
      .tableRows("dian_outbox")
      .find((row) => row.dedupe_key === `docs:${INVOICE_ID}`);
    expect(docsJob).toMatchObject({ job_type: "fetch_documents", status: "pending" });
  });

  it("processDianJob routes send_whatsapp to the delivery processor", async () => {
    const fake = setup();
    const sendWhatsapp = vi.fn(async () => ({
      messageId: "msg-route",
      whatsappMessageId: "wamid.route",
    }));
    const outcome = await processDianJob(
      fake.db,
      pushJob(fake, makeJob()),
      workerDeps({
        storage: storageStub().client,
        sendWhatsapp,
      }) as Parameters<typeof processDianJob>[2],
    );
    expect(outcome).toEqual({ outcome: "ok" });
    expect(sendWhatsapp).toHaveBeenCalledTimes(1);
  });
});

describe("dian/delivery — worker email", () => {
  it("sends XML+PDF attachments via Resend and records a hashed audit event", async () => {
    const fake = setup();
    const storage = storageStub();
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ id: "re_msg_1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const job = makeJob({
      job_type: "send_email",
      payload: {
        channel: "email",
        requestId: "req-1",
        email: "cliente@example.test",
      },
      dedupe_key: `send:${INVOICE_ID}:req-1`,
    });
    const outcome = await processDeliveryJob(
      fake.db,
      pushJob(fake, job),
      {
        env: ENV_EMAIL,
        now: () => NOW,
        hasModule: async () => true,
        storage: storage.client,
        deliveryFetch: fetchMock as unknown as typeof fetch,
      },
    );
    expect(outcome).toEqual({ outcome: "ok" });
    expect(storage.downloadCalls).toEqual([
      `account-${ACC}/invoices/${INVOICE_ID}/document.xml`,
      `account-${ACC}/invoices/${INVOICE_ID}/document.pdf`,
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://api.resend.com/emails");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer re_synthetic_key");
    const body = JSON.parse(String(init.body)) as {
      from: string;
      to: string[];
      subject: string;
      text: string;
      html: string;
      reply_to?: string;
      attachments: Array<{ filename: string; content: string }>;
    };
    expect(body.from).toBe("facturacion@example.test");
    expect(body.to).toEqual(["cliente@example.test"]);
    expect(body.subject).toContain("FE-42");
    expect(body.reply_to).toBe("emisor@example.test");
    expect(body.attachments.map((entry) => entry.filename)).toEqual([
      "Factura-FE-42.pdf",
      "Factura-FE-42.xml",
    ]);
    expect(
      Buffer.from(body.attachments[0].content, "base64").toString("utf8"),
    ).toContain("%PDF-1.4");
    expect(
      Buffer.from(body.attachments[1].content, "base64").toString("utf8"),
    ).toContain("<Invoice/>");

    const doneJob = fake
      .tableRows("dian_outbox")
      .find((row) => row.id === "job-send");
    expect(doneJob?.status).toBe("done");
    const sent = fake.tableRows("dian_events").find(
      (row) => row.event_type === "delivery_sent",
    );
    expect(sent?.payload).toMatchObject({
      channel: "email",
      request_id: "req-1",
      ok: true,
      message_id: "re_msg_1",
    });
    const sentPayload = sent?.payload as Record<string, unknown> | undefined;
    expect(typeof sentPayload?.email_hash).toBe("string");
    expect(JSON.stringify(sent?.payload)).not.toContain("cliente@example.test");
  });

  it("fails with email_not_configured when env is off or Resend key is missing", async () => {
    const fake = setup();
    const job = makeJob({
      job_type: "send_email",
      payload: {
        channel: "email",
        requestId: "req-1",
        email: "cliente@example.test",
      },
    });
    const outcome = await processDeliveryJob(
      fake.db,
      pushJob(fake, job),
      {
        env: ENV_OFF,
        now: () => NOW,
        hasModule: async () => true,
        storage: storageStub().client,
        deliveryFetch: vi.fn() as unknown as typeof fetch,
      },
    );
    expect(outcome).toEqual({ outcome: "failed" });
    const failedJob = fake
      .tableRows("dian_outbox")
      .find((row) => row.id === "job-send");
    expect(failedJob?.status).toBe("failed");
    expect(failedJob?.last_error_code).toBe("email_not_configured");
  });

  it("retries transient Resend errors and fails permanently on 4xx", async () => {
    const transientFake = setup();
    const transientFetch = vi.fn(async () =>
      new Response("server error", { status: 503 }),
    );
    const transientJob = makeJob({
      job_type: "send_email",
      attempts: 1,
      max_attempts: 5,
      payload: {
        channel: "email",
        requestId: "req-1",
        email: "cliente@example.test",
      },
    });
    const transientOutcome = await processDeliveryJob(
      transientFake.db,
      pushJob(transientFake, transientJob),
      {
        env: ENV_EMAIL,
        now: () => NOW,
        hasModule: async () => true,
        storage: storageStub().client,
        deliveryFetch: transientFetch as unknown as typeof fetch,
      },
    );
    expect(transientOutcome).toEqual({ outcome: "retried" });
    const pending = transientFake
      .tableRows("dian_outbox")
      .find((row) => row.id === "job-send");
    expect(pending?.status).toBe("pending");
    expect(pending?.last_error_code).toBe("email_send_failed");
    expect(
      transientFake
        .tableRows("dian_events")
        .some(
          (row) =>
            row.event_type === "delivery_failed" &&
            (row.payload as Record<string, unknown>).transient === true,
        ),
    ).toBe(true);

    const permanentFake = setup();
    const permanentFetch = vi.fn(async () =>
      new Response("bad request", { status: 400 }),
    );
    const permanentJob = makeJob({
      job_type: "send_email",
      attempts: 1,
      max_attempts: 5,
      payload: {
        channel: "email",
        requestId: "req-1",
        email: "cliente@example.test",
      },
    });
    const permanentOutcome = await processDeliveryJob(
      permanentFake.db,
      pushJob(permanentFake, permanentJob),
      {
        env: ENV_EMAIL,
        now: () => NOW,
        hasModule: async () => true,
        storage: storageStub().client,
        deliveryFetch: permanentFetch as unknown as typeof fetch,
      },
    );
    expect(permanentOutcome).toEqual({ outcome: "failed" });
    const failed = permanentFake
      .tableRows("dian_outbox")
      .find((row) => row.id === "job-send");
    expect(failed?.status).toBe("failed");
    expect(failed?.last_error_code).toBe("email_rejected");
  });

  it("fails clearly when a delivery job references a missing invoice", async () => {
    const fake = setup();
    const job = makeJob({ invoice_id: "missing-invoice" });
    const outcome = await processDeliveryJob(
      fake.db,
      pushJob(fake, job),
      workerDeps() as Parameters<typeof processDeliveryJob>[2],
    );
    expect(outcome).toEqual({ outcome: "failed" });
    const row = fake
      .tableRows("dian_outbox")
      .find((entry) => entry.id === "job-send");
    expect(row?.last_error_code).toBe("invoice_not_found");
  });

  it("rejects invalid channels and invalid request ids at enqueue", async () => {
    const fake = setup();
    await expect(
      enqueueDelivery(fake.db, ACC, INVOICE_ID, "user-1", {
        channel: "sms" as "whatsapp",
        requestId: "req-1",
      }),
    ).rejects.toBeInstanceOf(DianError);
    await expect(
      enqueueDelivery(fake.db, ACC, INVOICE_ID, "user-1", {
        channel: "whatsapp",
        conversationId: CONV_ID,
        requestId: "   ",
      }),
    ).rejects.toMatchObject({ code: "invalid_body" });
  });
});
