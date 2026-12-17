import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

import {
  __resetFeatureFlagsCacheForTests,
  __setFeatureFlagForTests,
} from "@/lib/feature-flags/server";
import { encryptSecret } from "./credentials";
import {
  createFakeDianDb,
  makeConfigRow,
  makeInvoiceItemRow,
  makeInvoiceRow,
  makeProfileRow,
} from "./fake-db.test-helper";
import { FakeDianProvider } from "./provider/fake";
import { DianProviderError } from "./provider/types";
import type { DianStorageClient } from "./storage";
import type { DianOutboxRow } from "./types";
import {
  drainDianOutbox,
  processDianJob,
  type DianWorkerDeps,
} from "./worker";

const ACC = "acc-1";
const INVOICE_ID = "11111111-1111-4111-8111-111111111111";
const CONTACT_ID = "22222222-2222-4222-8222-222222222222";
const CUFE = "b".repeat(96);

function makeConfig(overrides: Record<string, unknown> = {}) {
  return makeConfigRow({
    id: "cfg-1",
    account_id: ACC,
    status: "validated",
    environment: "test",
    legal_name: "Emisor Test SAS",
    organization_type: "1",
    document_type_issuer: "31",
    nit: "900123456",
    dv: "8",
    tax_level_code: "48",
    tax_responsibilities: ["O-13"],
    municipality_code: "11001",
    address: "Calle 1 # 2-3",
    email: "emisor@example.test",
    prefix: "FE",
    range_from: 1,
    range_to: 1000,
    provider_token_enc: encryptSecret("synthetic-token"),
    ...overrides,
  });
}

function seedDb(configOverrides: Record<string, unknown> = {}) {
  return createFakeDianDb({
    accounts: [{ id: ACC, owner_user_id: "owner-1" }],
    contacts: [{ id: CONTACT_ID, account_id: ACC, name: "Cliente Test" }],
    dian_configs: [makeConfig(configOverrides)],
    dian_contact_profiles: [
      makeProfileRow({ account_id: ACC, contact_id: CONTACT_ID }),
    ],
    dian_invoices: [
      makeInvoiceRow({
        id: INVOICE_ID,
        account_id: ACC,
        status: "queued",
        contact_id: CONTACT_ID,
        subtotal_cents: 10_000,
        iva_cents: 1_900,
        tax_total_cents: 1_900,
        total_cents: 11_900,
        confirmed_at: "2026-12-15T00:00:00.000Z",
      }),
    ],
    dian_invoice_items: [
      makeInvoiceItemRow({
        account_id: ACC,
        invoice_id: INVOICE_ID,
      }),
    ],
    dian_outbox: [],
  });
}

function makeJob(overrides: Partial<DianOutboxRow> = {}): DianOutboxRow {
  return {
    id: "job-issue",
    account_id: ACC,
    invoice_id: INVOICE_ID,
    job_type: "issue_invoice",
    dedupe_key: `issue:${INVOICE_ID}`,
    payload: {},
    status: "processing",
    attempts: 1,
    max_attempts: 5,
    next_attempt_at: "2026-12-15T00:00:00.000Z",
    locked_at: "2026-12-15T00:00:00.000Z",
    locked_by: "worker-test",
    lease_until: "2026-12-15T00:02:00.000Z",
    last_error_code: null,
    last_error_message: null,
    completed_at: null,
    created_at: "2026-12-15T00:00:00.000Z",
    updated_at: "2026-12-15T00:00:00.000Z",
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

function storageStub() {
  const uploads: Array<{
    bucket: string;
    path: string;
    bytes: Uint8Array;
    contentType?: string;
  }> = [];
  const client = {
    storage: {
      from: (bucket: string) => ({
        upload: async (
          path: string,
          bytes: Uint8Array,
          options?: { contentType?: string },
        ) => {
          uploads.push({ bucket, path, bytes, contentType: options?.contentType });
          return { error: null };
        },
        download: async () => ({ data: null, error: "not implemented" }),
        remove: async () => ({ error: null }),
      }),
    },
  } as unknown as DianStorageClient;
  return { client, uploads };
}

function deps(
  provider: FakeDianProvider,
  extra: Partial<DianWorkerDeps> = {},
): DianWorkerDeps {
  return {
    providerFactory: () => provider,
    hasModule: async () => true,
    now: () => new Date("2026-12-15T12:00:00.000Z"),
    ...extra,
  };
}

beforeEach(() => {
  __resetFeatureFlagsCacheForTests();
  __setFeatureFlagForTests("dian_enabled", true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  __resetFeatureFlagsCacheForTests();
});

describe("dian/worker — issue job", () => {
  it("issues, persists accepted fields, notifies and enqueues fetch_documents", async () => {
    const fake = seedDb();
    const provider = new FakeDianProvider();
    const issueJob = pushJob(fake, makeJob());
    const outcome = await processDianJob(
      fake.db,
      issueJob,
      deps(provider),
    );
    expect(outcome).toEqual({ outcome: "ok" });
    expect(provider.calls[0]).toMatchObject({
      method: "issueInvoice",
      externalId: INVOICE_ID,
      environment: "test",
    });
    const invoice = fake.tableRows("dian_invoices")[0];
    expect(invoice.status).toBe("accepted");
    expect(invoice.cufe).toMatch(/^[0-9a-f]{96}$/);
    expect(invoice.provider_document_id).toBe(`fake-${INVOICE_ID}`);
    expect(invoice.provider).toBe("matias");
    expect(invoice.provider_environment).toBe("test");
    expect(invoice.prefix).toBe("FE");
    expect(invoice.number).toBe(1);
    expect(invoice.accepted_at).toBeTruthy();
    expect(invoice.attempts).toBe(1);

    const job = fake.tableRows("dian_outbox").find((row) => row.id === "job-issue");
    expect(job?.status).toBe("done");
    const docsJob = fake
      .tableRows("dian_outbox")
      .find((row) => row.dedupe_key === `docs:${INVOICE_ID}`);
    expect(docsJob).toMatchObject({ job_type: "fetch_documents", status: "pending" });
    expect(fake.tableRows("notifications")).toHaveLength(1);
    expect(fake.tableRows("notifications")[0]).toMatchObject({
      account_id: ACC,
      user_id: "owner-1",
      type: "dian_invoice_accepted",
    });
    const events = fake.tableRows("dian_events").map((row) => row.event_type);
    expect(events).toContain("accepted");
  });

  it("fetches, validates and stores XML/PDF documents in the private bucket", async () => {
    const fake = seedDb();
    const provider = new FakeDianProvider();
    const storage = storageStub();
    await processDianJob(
      fake.db,
      pushJob(fake, makeJob()),
      deps(provider),
    );
    const docsJobRow = fake
      .tableRows("dian_outbox")
      .find((row) => row.dedupe_key === `docs:${INVOICE_ID}`);
    expect(docsJobRow).toBeTruthy();
    const docsJob = makeJob({
      id: String(docsJobRow?.id),
      job_type: "fetch_documents",
      dedupe_key: `docs:${INVOICE_ID}`,
    });
    const outcome = await processDianJob(
      fake.db,
      docsJob,
      deps(provider, { storage: storage.client }),
    );
    expect(outcome).toEqual({ outcome: "ok", documentsStored: true });
    expect(provider.calls.some((call) => call.method === "fetchDocuments")).toBe(true);
    expect(storage.uploads).toHaveLength(2);
    expect(storage.uploads.map((entry) => entry.path)).toEqual([
      `account-${ACC}/invoices/${INVOICE_ID}/document.xml`,
      `account-${ACC}/invoices/${INVOICE_ID}/document.pdf`,
    ]);
    expect(storage.uploads[0].contentType).toBe("application/xml");
    expect(storage.uploads[1].contentType).toBe("application/pdf");
    const invoice = fake.tableRows("dian_invoices")[0];
    expect(invoice.xml_path).toContain("document.xml");
    expect(invoice.pdf_path).toContain("document.pdf");
    expect(invoice.xml_sha256).toHaveLength(64);
    expect(invoice.pdf_sha256).toHaveLength(64);
    expect(invoice.documents_stored_at).toBeTruthy();
    expect(invoice.xml_sha256).not.toBe(
      createHash("sha256").update("other").digest("hex"),
    );
    expect(fake.tableRows("dian_events").map((row) => row.event_type)).toContain(
      "docs_stored",
    );
  });

  it("marks formal provider rejection rejected and notifies", async () => {
    const fake = seedDb();
    const provider = new FakeDianProvider({
      issueQueue: [
        {
          status: "rejected",
          rejectionReason: "NIT del adquiriente inválido",
        },
      ],
    });
    const outcome = await processDianJob(
      fake.db,
      pushJob(fake, makeJob()),
      deps(provider),
    );
    expect(outcome).toEqual({ outcome: "ok" });
    const invoice = fake.tableRows("dian_invoices")[0];
    expect(invoice.status).toBe("rejected");
    expect(invoice.error_code).toBe("provider_rejected");
    expect(invoice.error_message).toContain("NIT");
    expect(invoice.rejected_at).toBeTruthy();
    expect(fake.tableRows("dian_outbox")[0].status).toBe("done");
    expect(fake.tableRows("notifications")[0]).toMatchObject({
      type: "dian_invoice_rejected",
    });
  });

  it("does not call the provider when config is suspended or prod is not ready", async () => {
    const suspended = seedDb({ status: "suspended" });
    const providerA = new FakeDianProvider();
    const outcomeA = await processDianJob(
      suspended.db,
      pushJob(suspended, makeJob()),
      deps(providerA),
    );
    expect(outcomeA).toEqual({ outcome: "failed" });
    expect(providerA.calls).toEqual([]);
    expect(suspended.tableRows("dian_invoices")[0]).toMatchObject({
      status: "failed",
      error_code: "config_not_ready",
    });
    expect(suspended.tableRows("dian_outbox")[0].status).toBe("done");

    const prodDraft = seedDb({ status: "validated", environment: "prod" });
    const providerB = new FakeDianProvider();
    await processDianJob(
      prodDraft.db,
      pushJob(prodDraft, makeJob()),
      deps(providerB),
    );
    expect(providerB.calls).toEqual([]);
    expect(prodDraft.tableRows("dian_invoices")[0].status).toBe("failed");
    expect(prodDraft.tableRows("dian_invoices")[0].error_code).toBe(
      "environment_prod_requires_ready",
    );
  });

  it("does not call the provider when the account lacks the module", async () => {
    const fake = seedDb();
    const provider = new FakeDianProvider();
    const outcome = await processDianJob(
      fake.db,
      pushJob(fake, makeJob()),
      deps(provider, { hasModule: async () => false }),
    );
    expect(outcome).toEqual({ outcome: "failed" });
    expect(provider.calls).toEqual([]);
    expect(fake.tableRows("dian_invoices")[0]).toMatchObject({
      status: "failed",
      error_code: "module_disabled",
    });
  });

  it("maps transient errors to backed-off retries and permanent errors to failed", async () => {
    const transientDb = seedDb();
    const transientProvider = new FakeDianProvider({
      issueQueue: [
        new DianProviderError("rate_limited", "429", {
          transient: true,
          ambiguous: false,
        }),
      ],
    });
    const retried = await processDianJob(
      transientDb.db,
      pushJob(transientDb, makeJob()),
      deps(transientProvider),
    );
    expect(retried).toEqual({ outcome: "retried" });
    const job = transientDb.tableRows("dian_outbox")[0];
    expect(job.status).toBe("pending");
    expect(job.last_error_code).toBe("rate_limited");
    expect(String(job.next_attempt_at) > "2026-12-15T12:00:00.000Z").toBe(true);
    expect(transientDb.tableRows("dian_invoices")[0]).toMatchObject({
      status: "queued",
      error_code: "rate_limited",
    });

    const permanentDb = seedDb();
    const permanentProvider = new FakeDianProvider({
      issueQueue: [
        new DianProviderError("validation_error", "bad invoice", {
          transient: false,
        }),
      ],
    });
    const failed = await processDianJob(
      permanentDb.db,
      pushJob(permanentDb, makeJob()),
      deps(permanentProvider),
    );
    expect(failed).toEqual({ outcome: "failed" });
    expect(permanentDb.tableRows("dian_invoices")[0]).toMatchObject({
      status: "failed",
      error_code: "validation_error",
    });
    expect(permanentDb.tableRows("dian_outbox")[0].status).toBe("failed");
  });

  it("marks ambiguous submission timeout/5xx as submission_uncertain with NO auto issue retry", async () => {
    const fake = seedDb();
    const provider = new FakeDianProvider({
      issueQueue: [
        new DianProviderError("timeout", "timed out", {
          transient: true,
          ambiguous: true,
        }),
      ],
      statusQueue: [{ status: "not_found", sanitizedResponse: {} }],
    });
    const outcome = await processDianJob(
      fake.db,
      pushJob(fake, makeJob()),
      deps(provider),
    );
    expect(outcome).toEqual({ outcome: "failed" });
    const invoice = fake.tableRows("dian_invoices")[0];
    expect(invoice.status).toBe("failed");
    expect(invoice.error_code).toBe("submission_uncertain");
    expect(invoice.next_attempt_at).toBeNull();
    const issueJob = fake
      .tableRows("dian_outbox")
      .find((row) => row.dedupe_key === `issue:${INVOICE_ID}`);
    expect(issueJob?.status).toBe("failed");
    const reconcileJob = fake
      .tableRows("dian_outbox")
      .find((row) => row.dedupe_key === `reconcile:${INVOICE_ID}`);
    expect(reconcileJob).toMatchObject({
      job_type: "reconcile_uncertain",
      status: "pending",
    });
    expect(reconcileJob?.payload).toMatchObject({ relaunch: false });
    expect(fake.tableRows("notifications")[0]).toMatchObject({
      type: "dian_invoice_uncertain",
    });
    expect(
      fake.tableRows("dian_events").map((row) => row.event_type),
    ).toContain("failed");

    // Reconcile lookup not_found must leave the invoice failed and NOT relaunch issue.
    const reconcileOutcome = await processDianJob(
      fake.db,
      makeJob({
        id: String(reconcileJob?.id),
        job_type: "reconcile_uncertain",
        dedupe_key: `reconcile:${INVOICE_ID}`,
        payload: { relaunch: false },
      }),
      deps(provider),
    );
    expect(reconcileOutcome.outcome).toBe("ok");
    expect(fake.tableRows("dian_invoices")[0]).toMatchObject({
      status: "failed",
      error_code: "submission_uncertain",
    });
    const issueCallCount = provider.calls.filter(
      (call) => call.method === "issueInvoice",
    ).length;
    expect(issueCallCount).toBe(1);
    expect(fake.tableRows("dian_events").map((row) => row.event_type)).toContain(
      "reconcile_not_found",
    );
  });
});

describe("dian/worker — reconcile/refresh/flag", () => {
  it("relaunches issuance only after reconcile lookup confirms not_found with relaunch:true", async () => {
    const fake = seedDb();
    fake.tableRows("dian_invoices")[0].status = "failed";
    fake.tableRows("dian_invoices")[0].error_code = "submission_uncertain";
    pushJob(
      fake,
      makeJob({
        id: "issue-1",
        status: "failed",
        attempts: 5,
        dedupe_key: `issue:${INVOICE_ID}`,
      }),
    );
    pushJob(
      fake,
      makeJob({
        id: "rec-1",
        job_type: "reconcile_uncertain",
        dedupe_key: `reconcile:${INVOICE_ID}`,
        payload: { relaunch: true },
      }),
    );
    const provider = new FakeDianProvider({
      statusQueue: [{ status: "not_found", sanitizedResponse: {} }],
    });
    const outcome = await processDianJob(
      fake.db,
      makeJob({
        id: "rec-1",
        job_type: "reconcile_uncertain",
        dedupe_key: `reconcile:${INVOICE_ID}`,
        payload: { relaunch: true },
      }),
      deps(provider),
    );
    expect(outcome).toEqual({ outcome: "ok", reconciled: true });
    expect(provider.calls[0].method).toBe("getInvoiceStatus");
    const invoice = fake.tableRows("dian_invoices")[0];
    expect(invoice.status).toBe("queued");
    expect(invoice.error_code).toBeNull();
    const issueJob = fake
      .tableRows("dian_outbox")
      .find((row) => row.dedupe_key === `issue:${INVOICE_ID}`);
    expect(issueJob).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("promotes a reconciled uncertain invoice when the provider reports accepted", async () => {
    const fake = seedDb();
    fake.tableRows("dian_invoices")[0].status = "failed";
    fake.tableRows("dian_invoices")[0].error_code = "submission_uncertain";
    const provider = new FakeDianProvider({
      statusQueue: [
        {
          status: "accepted",
          providerDocumentId: "doc-9",
          prefix: "FE",
          number: 9,
          cufe: CUFE,
          sanitizedResponse: { ok: true },
        },
      ],
    });
    const outcome = await processDianJob(
      fake.db,
      pushJob(
        fake,
        makeJob({
          job_type: "reconcile_uncertain",
          dedupe_key: `reconcile:${INVOICE_ID}`,
        }),
      ),
      deps(provider),
    );
    expect(outcome).toEqual({ outcome: "ok", reconciled: true });
    const invoice = fake.tableRows("dian_invoices")[0];
    expect(invoice.status).toBe("accepted");
    expect(invoice.cufe).toBe(CUFE);
    expect(invoice.error_code).toBeNull();
    expect(
      fake
        .tableRows("dian_outbox")
        .some((row) => row.dedupe_key === `docs:${INVOICE_ID}`),
    ).toBe(true);
  });

  it("refreshes submitted invoices through getInvoiceStatus", async () => {
    const fake = seedDb();
    fake.tableRows("dian_invoices")[0].status = "submitted";
    fake.tableRows("dian_invoices")[0].submitted_at = "2026-12-15T00:00:00.000Z";
    const provider = new FakeDianProvider({
      statusQueue: [
        {
          status: "accepted",
          providerDocumentId: "doc-9",
          cufe: CUFE,
          sanitizedResponse: {},
        },
      ],
    });
    const outcome = await processDianJob(
      fake.db,
      pushJob(
        fake,
        makeJob({ job_type: "refresh_status", dedupe_key: `refresh:${INVOICE_ID}:1` }),
      ),
      deps(provider),
    );
    expect(outcome).toEqual({ outcome: "ok", reconciled: true });
    expect(fake.tableRows("dian_invoices")[0].status).toBe("accepted");
  });

  it("kill switch off is fail-closed: drain claims nothing; direct job is deferred", async () => {
    const fake = seedDb();
    const switchJob = pushJob(fake, makeJob());
    const provider = new FakeDianProvider();
    __setFeatureFlagForTests("dian_enabled", false);
    const drained = await drainDianOutbox({
      db: fake.db,
      providerFactory: () => provider,
      hasModule: async () => true,
    });
    expect(drained.processed).toBe(0);
    expect(fake.rpcCalls).toEqual([]);
    expect(provider.calls).toEqual([]);

    const deferred = await processDianJob(fake.db, switchJob, {
      ...deps(provider),
    });
    expect(deferred).toEqual({ outcome: "skipped" });
    expect(provider.calls).toEqual([]);
    const job = fake.tableRows("dian_outbox")[0];
    expect(job.status).toBe("pending");
    expect(job.attempts).toBe(0);
  });

  it("drainDianOutbox claims and processes a bounded batch", async () => {
    const fake = seedDb();
    const queuedJob = makeJob({ status: "pending", dedupe_key: `issue:${INVOICE_ID}` });
    pushJob(fake, queuedJob);
    const provider = new FakeDianProvider();
    const originalRpc = fake.db.rpc.bind(fake.db);
    void originalRpc;
    const rpcDb = {
      ...fake.db,
      from: fake.db.from.bind(fake.db),
      rpc: async (name: string, args?: unknown) => {
        fake.rpcCalls.push({ name, args });
        if (name === "dian_claim_outbox_job") {
          const pending = fake
            .tableRows("dian_outbox")
            .find(
              (row) =>
                row.status === "pending" &&
                row.dedupe_key === `issue:${INVOICE_ID}`,
            );
          if (!pending) return { data: [], error: null };
          pending.status = "processing";
          pending.attempts = Number(pending.attempts ?? 0) + 1;
          return { data: [pending], error: null };
        }
        return { data: null, error: null };
      },
    } as unknown as typeof fake.db;
    const drained = await drainDianOutbox({
      db: rpcDb,
      workerId: "worker-1",
      batchSize: 3,
      leaseSeconds: 120,
        providerFactory: () => provider,
      hasModule: async () => true,
      now: () => new Date("2026-12-15T12:00:00.000Z"),
    });
    expect(drained.processed).toBe(1);
    expect(drained.jobs_ok).toBe(1);
    expect(fake.tableRows("dian_invoices")[0].status).toBe("accepted");
  });
});
