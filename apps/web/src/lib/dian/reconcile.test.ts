import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDianDb, makeInvoiceRow } from "./fake-db.test-helper";
import {
  processPendingDianEvents,
  reconcileDianOutbox,
} from "./reconcile";

const ACC = "acc-1";
const INVOICE_ID = "11111111-1111-4111-8111-111111111111";
const CUFE = "d".repeat(96);

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("dian/reconcile — pending events", () => {
  it("re-processes a signed unprocessed event and applies accepted monotonically", async () => {
    const fake = createFakeDianDb({
      accounts: [{ id: ACC, owner_user_id: "owner-1" }],
      dian_invoices: [
        makeInvoiceRow({
          id: INVOICE_ID,
          account_id: ACC,
          status: "submitted",
          submitted_at: "2026-12-15T00:00:00.000Z",
        }),
      ],
      dian_events: [
        {
          id: "ev-1",
          account_id: ACC,
          invoice_id: INVOICE_ID,
          event_type: "invoice.accepted",
          provider_event_id: "provider-evt-1",
          payload: {
            status: "accepted",
            provider_document_id: "doc-1",
            cufe: CUFE,
          },
          signature_verified: true,
          processed_at: null,
          processing_error: null,
        },
        {
          id: "ev-legacy",
          account_id: ACC,
          invoice_id: null,
          event_type: "legacy",
          provider_event_id: null,
          payload: {},
          signature_verified: false,
          processed_at: null,
        },
      ],
      dian_outbox: [],
    });
    const result = await processPendingDianEvents(fake.db, {
      now: () => new Date("2026-12-15T12:00:00.000Z"),
    });
    expect(result.events_processed).toBe(1);
    const invoice = fake.tableRows("dian_invoices")[0];
    expect(invoice.status).toBe("accepted");
    expect(invoice.cufe).toBe(CUFE);
    expect(
      fake
        .tableRows("dian_outbox")
        .some((row) => row.dedupe_key === `docs:${INVOICE_ID}`),
    ).toBe(true);
    expect(fake.tableRows("notifications")).toHaveLength(1);
    expect(fake.tableRows("dian_events").find((row) => row.id === "ev-1")?.processed_at).toBeTruthy();
    // legacy event without provider_event_id is not auto-consumed
    expect(
      fake.tableRows("dian_events").find((row) => row.id === "ev-legacy")?.processed_at,
    ).toBeNull();
  });

  it("records processing_error and leaves the event unprocessed on failure", async () => {
    const fake = createFakeDianDb({
      dian_invoices: [
        makeInvoiceRow({
          id: INVOICE_ID,
          account_id: ACC,
          status: "submitted",
        }),
      ],
      dian_events: [
        {
          id: "ev-bad",
          account_id: ACC,
          invoice_id: INVOICE_ID,
          event_type: "invoice.accepted",
          provider_event_id: "provider-evt-bad",
          payload: { status: "accepted" },
          signature_verified: true,
          processed_at: null,
          processing_error: null,
        },
      ],
    });
    const result = await processPendingDianEvents(fake.db, {
      now: () => new Date("2026-12-15T12:00:00.000Z"),
    });
    expect(result.events_processed).toBe(0);
    const event = fake.tableRows("dian_events")[0];
    expect(event.processed_at).toBeNull();
    expect(String(event.processing_error)).toContain("missing_cufe");
  });
});

describe("dian/reconcile — outbox reconciliation", () => {
  it("requeues queued invoices without active jobs, uncertain invoices and old submitted ones", async () => {
    const fake = createFakeDianDb({
      dian_invoices: [
        makeInvoiceRow({
          id: "inv-queued",
          account_id: ACC,
          status: "queued",
        }),
        makeInvoiceRow({
          id: "inv-queued-active",
          account_id: ACC,
          status: "queued",
        }),
        makeInvoiceRow({
          id: "inv-uncertain",
          account_id: ACC,
          status: "failed",
          error_code: "submission_uncertain",
        }),
        makeInvoiceRow({
          id: "inv-submitted-old",
          account_id: ACC,
          status: "submitted",
          updated_at: "2026-12-15T10:00:00.000Z",
        }),
        makeInvoiceRow({
          id: "inv-submitted-fresh",
          account_id: ACC,
          status: "submitted",
          updated_at: "2026-12-15T11:59:00.000Z",
        }),
      ],
      dian_outbox: [
        {
          id: "active-job",
          account_id: ACC,
          invoice_id: "inv-queued-active",
          job_type: "issue_invoice",
          dedupe_key: "issue:inv-queued-active",
          status: "pending",
          attempts: 0,
          max_attempts: 5,
          next_attempt_at: "2026-12-15T12:00:00.000Z",
        },
      ],
      dian_events: [],
    });
    const result = await reconcileDianOutbox(fake.db, {
      now: () => new Date("2026-12-15T12:00:00.000Z"),
    });
    expect(result.reconciled).toBe(3);
    const jobs = fake.tableRows("dian_outbox");
    expect(
      jobs.find((row) => row.dedupe_key === "issue:inv-queued"),
    ).toMatchObject({ job_type: "issue_invoice", status: "pending" });
    expect(
      jobs.find((row) => row.dedupe_key === "reconcile:inv-uncertain"),
    ).toMatchObject({ job_type: "reconcile_uncertain", status: "pending" });
    const refresh = jobs.find(
      (row) =>
        row.invoice_id === "inv-submitted-old" &&
        row.job_type === "refresh_status",
    );
    expect(refresh).toMatchObject({ status: "pending" });
    expect(
      jobs.some((row) => row.invoice_id === "inv-submitted-fresh"),
    ).toBe(false);
    // active job is not duplicated/reset
    expect(
      jobs.filter((row) => row.dedupe_key === "issue:inv-queued-active"),
    ).toHaveLength(1);
  });
});
