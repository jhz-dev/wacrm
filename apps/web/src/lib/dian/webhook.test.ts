import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

import { encryptSecret } from "./credentials";
import { createFakeDianDb, makeConfigRow, makeInvoiceRow } from "./fake-db.test-helper";
import { FakeDianProvider } from "./provider/fake";
import { handleDianWebhook } from "./webhook";

const ACC = "acc-1";
const SECRET = "synthetic-webhook-secret-456";
const CUFE = "c".repeat(96);
const INVOICE_ID = "11111111-1111-4111-8111-111111111111";

function seedDb(secretEnc: string | null = encryptSecret(SECRET)) {
  return createFakeDianDb({
    accounts: [{ id: ACC, owner_user_id: "owner-1" }],
    dian_configs: [
      makeConfigRow({
        id: "cfg-1",
        account_id: ACC,
        provider: "matias",
        environment: "test",
        status: "validated",
        provider_account_ref: "sub-1",
        provider_webhook_secret_enc: secretEnc,
      }),
    ],
    dian_invoices: [
      makeInvoiceRow({
        id: INVOICE_ID,
        account_id: ACC,
        status: "submitted",
        submitted_at: "2026-12-15T10:00:00.000Z",
        provider: "matias",
        provider_environment: "test",
      }),
    ],
    dian_outbox: [],
  });
}

function signedRequest(
  body: Record<string, unknown>,
  options: { secret?: string; signature?: string | null } = {},
): Request {
  const raw = JSON.stringify(body);
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (options.signature !== null) {
    const sig =
      options.signature ??
      `sha256=${createHmac("sha256", options.secret ?? SECRET).update(raw).digest("hex")}`;
    headers["x-matias-signature"] = sig;
  }
  return new Request("http://t/api/dian/webhook", {
    method: "POST",
    headers,
    body: raw,
  });
}

function eventBody(overrides: Record<string, unknown> = {}) {
  return {
    event_id: "evt-1",
    event_type: "invoice.accepted",
    provider_account_ref: "sub-1",
    external_id: INVOICE_ID,
    provider_document_id: "doc-1",
    status: "accepted",
    cufe: CUFE,
    customer_email: "pii@example.test",
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("dian/webhook — handleDianWebhook", () => {
  it("verifies raw-body HMAC, dedupes, inserts sanitized event and applies status in after()", async () => {
    const fake = seedDb();
    const provider = new FakeDianProvider();
    const deps = {
      db: fake.db,
      providerFactory: () => provider,
      now: () => new Date("2026-12-15T12:00:00.000Z"),
    };
    const request = signedRequest(eventBody());
    const result = await handleDianWebhook(request, deps);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ received: true });
    expect(typeof result.process).toBe("function");
    // Fast response: effects only happen after the callback runs.
    expect(fake.tableRows("dian_invoices")[0].status).toBe("submitted");
    const events = fake.tableRows("dian_events");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      account_id: ACC,
      invoice_id: INVOICE_ID,
      event_type: "invoice.accepted",
      provider_event_id: "evt-1",
      signature_verified: true,
      processed_at: null,
    });
    const payload = events[0].payload as Record<string, unknown>;
    expect(payload.status).toBe("accepted");
    expect(JSON.stringify(payload)).not.toContain("pii@example.test");
    expect(JSON.stringify(payload)).not.toContain(SECRET);

    await result.process?.();
    const invoice = fake.tableRows("dian_invoices")[0];
    expect(invoice.status).toBe("accepted");
    expect(invoice.cufe).toBe(CUFE);
    expect(invoice.accepted_at).toBeTruthy();
    expect(
      fake
        .tableRows("dian_outbox")
        .some(
          (row) =>
            row.dedupe_key === `docs:${INVOICE_ID}` &&
            row.job_type === "fetch_documents",
        ),
    ).toBe(true);
    expect(fake.tableRows("notifications")[0]).toMatchObject({
      account_id: ACC,
      user_id: "owner-1",
      type: "dian_invoice_accepted",
    });
    expect(fake.tableRows("dian_events")[0].processed_at).toBeTruthy();

    // Replay is idempotent: 200, no new event, no process callback.
    const replay = await handleDianWebhook(signedRequest(eventBody()), deps);
    expect(replay.status).toBe(200);
    expect(replay.process).toBeUndefined();
    expect(
      fake
        .tableRows("dian_events")
        .filter((row) => row.provider_event_id === "evt-1"),
    ).toHaveLength(1);
    expect(fake.tableRows("dian_events")).toHaveLength(2);
  });

  it("returns 200 no-op for unknown subaccounts and missing routing refs", async () => {
    const fake = seedDb();
    const provider = new FakeDianProvider();
    const deps = { db: fake.db, providerFactory: () => provider };
    const unknown = await handleDianWebhook(
      signedRequest(eventBody({ provider_account_ref: "unknown-sub" })),
      deps,
    );
    expect(unknown).toMatchObject({ status: 200, body: { received: true } });
    expect(unknown.process).toBeUndefined();
    expect(fake.rows("dian_events")).toEqual([]);
    expect(provider.calls).toEqual([]);

    const noRef = await handleDianWebhook(
      signedRequest(eventBody({ provider_account_ref: undefined })),
      deps,
    );
    expect(noRef.status).toBe(200);
    expect(fake.rows("dian_events")).toEqual([]);
  });

  it("fails closed with an identical 401 when secret is missing or signature is invalid", async () => {
    const fakeMissing = seedDb(null);
    const missing = await handleDianWebhook(signedRequest(eventBody()), {
      db: fakeMissing.db,
      providerFactory: () => new FakeDianProvider(),
    });
    expect(missing.status).toBe(401);
    expect(missing.body).toEqual({ error: "Invalid signature" });
    expect(missing.process).toBeUndefined();
    expect(fakeMissing.rows("dian_events")).toEqual([]);

    const fake = seedDb();
    const provider = new FakeDianProvider();
    const wrong = await handleDianWebhook(
      signedRequest(eventBody(), { signature: `sha256=${"0".repeat(64)}` }),
      { db: fake.db, providerFactory: () => provider },
    );
    const unsigned = await handleDianWebhook(
      signedRequest(eventBody(), { signature: null }),
      { db: fake.db, providerFactory: () => provider },
    );
    expect(wrong.status).toBe(401);
    expect(unsigned.status).toBe(401);
    expect(wrong.body).toEqual(unsigned.body);
    expect(wrong.body).toEqual(missing.body);
    expect(fake.rows("dian_events")).toEqual([]);
    expect(fake.tableRows("dian_invoices")[0].status).toBe("submitted");
  });

  it("rejects invalid JSON (400) and oversized bodies (413) before any effect", async () => {
    const fake = seedDb();
    const provider = new FakeDianProvider();
    const deps = { db: fake.db, providerFactory: () => provider };
    const invalidJson = await handleDianWebhook(
      new Request("http://t/api/dian/webhook", {
        method: "POST",
        body: "{not-json",
      }),
      deps,
    );
    expect(invalidJson.status).toBe(400);

    const huge = "x".repeat(1024 * 1024 + 10);
    const tooLarge = await handleDianWebhook(
      new Request("http://t/api/dian/webhook", {
        method: "POST",
        body: huge,
      }),
      deps,
    );
    expect(tooLarge.status).toBe(413);
    expect(fake.rows("dian_events")).toEqual([]);
    expect(provider.calls).toEqual([]);
  });

  it("handles unknown events safely and derives a deterministic event id when absent", async () => {
    const fake = seedDb();
    const provider = new FakeDianProvider();
    const deps = {
      db: fake.db,
      providerFactory: () => provider,
      now: () => new Date("2026-12-15T12:00:00.000Z"),
    };
    const title = "just-a-notification";
    const result = await handleDianWebhook(
      signedRequest({
        event_type: title,
        provider_account_ref: "sub-1",
        external_id: INVOICE_ID,
      }),
      deps,
    );
    expect(result.status).toBe(200);
    const event = fake.tableRows("dian_events")[0];
    expect(String(event.provider_event_id)).toMatch(/^evt_[0-9a-f]{64}$/);
    await result.process?.();
    expect(fake.tableRows("dian_invoices")[0].status).toBe("submitted");
    expect(fake.tableRows("dian_events")[0].processed_at).toBeTruthy();
  });

  it("never logs raw bodies, secrets or PII", async () => {
    const fake = seedDb();
    const provider = new FakeDianProvider();
    await handleDianWebhook(signedRequest(eventBody()), {
      db: fake.db,
      providerFactory: () => provider,
    });
    await handleDianWebhook(
      signedRequest(eventBody({ event_id: "evt-bad" }), {
        signature: `sha256=${"1".repeat(64)}`,
      }),
      { db: fake.db, providerFactory: () => provider },
    );
    const calls = [
      ...(console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls,
      ...(console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls,
    ];
    const serialized = JSON.stringify(calls);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain("pii@example.test");
    expect(serialized).not.toContain(CUFE);
  });
});
