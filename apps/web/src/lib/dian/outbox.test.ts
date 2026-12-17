import { describe, expect, it } from "vitest";

import {
  assertSafeOutboxPayload,
  claimNextOutboxJob,
  completeOutboxJob,
  computeOutboxBackoffMs,
  enqueueOutboxJob,
  failOutboxJob,
  reapExpiredOutbox,
  resetOutboxJobForRetry,
} from "./outbox";
import { enqueueOutboxJob as enqueueFromQueue } from "./queue";
import { createFakeDianDb, makeInvoiceRow } from "./fake-db.test-helper";
import type { DianOutboxRow } from "./types";

function makeJob(overrides: Partial<DianOutboxRow> = {}): DianOutboxRow {
  return {
    id: "job-1",
    account_id: "acc-1",
    invoice_id: "inv-1",
    job_type: "refresh_status",
    dedupe_key: null,
    payload: {},
    status: "processing",
    attempts: 1,
    max_attempts: 5,
    next_attempt_at: "2026-12-15T00:00:00.000Z",
    locked_at: "2026-12-15T00:00:00.000Z",
    locked_by: "worker-1",
    lease_until: "2026-12-15T00:02:00.000Z",
    last_error_code: null,
    last_error_message: null,
    completed_at: null,
    created_at: "2026-12-15T00:00:00.000Z",
    updated_at: "2026-12-15T00:00:00.000Z",
    ...overrides,
  };
}

describe("dian/outbox — claim/reap RPC wrappers", () => {
  it("claims via RPC and returns first row or null", async () => {
    const job = makeJob();
    const fake = createFakeDianDb({ rpcResult: { data: [job], error: null } });
    const claimed = await claimNextOutboxJob(fake.db, "worker-1", 120);
    expect(claimed?.id).toBe("job-1");
    expect(fake.rpcCalls).toEqual([
      {
        name: "dian_claim_outbox_job",
        args: { p_worker: "worker-1", p_lease_seconds: 120 },
      },
    ]);

    const empty = createFakeDianDb({ rpcResult: { data: [], error: null } });
    await expect(claimNextOutboxJob(empty.db, "worker-1")).resolves.toBeNull();

    const failed = createFakeDianDb({
      rpcResult: { data: null, error: { message: "boom" } },
    });
    await expect(claimNextOutboxJob(failed.db, "worker-1")).rejects.toMatchObject({
      code: "outbox_claim_failed",
      transient: true,
    });
  });

  it("reaps expired outbox jobs via RPC", async () => {
    const fake = createFakeDianDb({ rpcResult: { data: 2, error: null } });
    await expect(reapExpiredOutbox(fake.db, 5)).resolves.toBe(2);
    expect(fake.rpcCalls[0]).toEqual({
      name: "dian_reap_expired_outbox",
      args: { p_max_attempts: 5 },
    });
    const failed = createFakeDianDb({
      rpcResult: { data: null, error: { message: "boom" } },
    });
    await expect(reapExpiredOutbox(failed.db)).rejects.toMatchObject({
      code: "outbox_reap_failed",
    });
  });
});

describe("dian/outbox — enqueue/complete/fail/retry", () => {
  it("enqueues a sanitized job and dedupes on unique conflict", async () => {
    const fake = createFakeDianDb({
      dian_invoices: [makeInvoiceRow({ id: "inv-1", account_id: "acc-1" })],
    });
    const job = await enqueueFromQueue(fake.db, {
      accountId: "acc-1",
      invoiceId: "inv-1",
      jobType: "issue_invoice",
      dedupeKey: "issue:inv-1",
      payload: { reason: "manual" },
    });
    expect(job.job_type).toBe("issue_invoice");
    expect(job.status).toBe("pending");
    expect(job.attempts).toBe(0);
    expect(job.max_attempts).toBe(5);

    const existing = makeJob({
      id: "existing-job",
      dedupe_key: "issue:inv-1",
      job_type: "issue_invoice",
    });
    const duplicateFake = createFakeDianDb({
      dian_outbox: [existing],
      insertError: { code: "23505", message: "duplicate" },
    });
    const deduped = await enqueueOutboxJob(duplicateFake.db, {
      accountId: "acc-1",
      invoiceId: "inv-1",
      jobType: "issue_invoice",
      dedupeKey: "issue:inv-1",
    });
    expect(deduped.id).toBe("existing-job");
  });

  it("rejects unsafe payloads, invalid job types and invalid maxAttempts", async () => {
    const fake = createFakeDianDb();
    expect(() =>
      assertSafeOutboxPayload({ nested: { providerToken: "x" } }),
    ).toThrowError(expect.objectContaining({ code: "unsafe_job_payload" }));
    await expect(
      enqueueOutboxJob(fake.db, {
        accountId: "acc-1",
        jobType: "issue_invoice",
        payload: { api_key: "secret" },
      }),
    ).rejects.toMatchObject({ code: "unsafe_job_payload" });
    await expect(
      enqueueOutboxJob(fake.db, {
        accountId: "acc-1",
        jobType: "refresh_status",
        maxAttempts: 11,
      }),
    ).rejects.toMatchObject({ code: "invalid_max_attempts" });
    await expect(
      enqueueOutboxJob(fake.db, {
        accountId: "acc-1",
        jobType: "unknown" as unknown as "refresh_status",
      }),
    ).rejects.toMatchObject({ code: "invalid_job_type" });
  });

  it("completes a job and clears locks/errors", async () => {
    const job = makeJob({ last_error_code: "timeout" });
    const fake = createFakeDianDb({
      dian_outbox: [job],
      dian_invoices: [makeInvoiceRow()],
    });
    await completeOutboxJob(fake.db, job, {
      now: new Date("2026-12-15T01:00:00Z"),
    });
    const stored = fake.tableRows("dian_outbox")[0];
    expect(stored.status).toBe("done");
    expect(stored.completed_at).toBe("2026-12-15T01:00:00.000Z");
    expect(stored.locked_at).toBeNull();
    expect(stored.last_error_code).toBeNull();
  });

  it("retries transient failures with bounded backoff and fails permanently", async () => {
    const job = makeJob({ attempts: 1, max_attempts: 5 });
    const fake = createFakeDianDb({
      dian_outbox: [{ ...job }],
      dian_invoices: [makeInvoiceRow()],
    });
    const now = new Date("2026-12-15T01:00:00Z");
    const status = await failOutboxJob(
      fake.db,
      job,
      { code: "timeout", transient: true, message: "provider timeout" },
      { now },
    );
    expect(status).toBe("pending");
    let stored = fake.tableRows("dian_outbox")[0];
    expect(stored.status).toBe("pending");
    expect(stored.next_attempt_at).toBe("2026-12-15T01:00:30.000Z");
    expect(stored.last_error_code).toBe("timeout");
    expect(stored.locked_by).toBeNull();

    const status2 = await failOutboxJob(
      fake.db,
      makeJob({ attempts: 2, max_attempts: 5 }),
      { code: "timeout", transient: true },
      { now },
    );
    expect(status2).toBe("pending");
    stored = fake.tableRows("dian_outbox")[0];
    expect(stored.next_attempt_at).toBe("2026-12-15T01:02:00.000Z");

    const maxed = await failOutboxJob(
      fake.db,
      makeJob({ attempts: 5, max_attempts: 5 }),
      { code: "timeout", transient: true },
      { now },
    );
    expect(maxed).toBe("failed");
    stored = fake.tableRows("dian_outbox")[0];
    expect(stored.status).toBe("failed");
    expect(stored.last_error_code).toBe("max_attempts");

    const permanent = await failOutboxJob(
      fake.db,
      makeJob({ attempts: 1, max_attempts: 5 }),
      { code: "validation_error", transient: false, message: "bad data" },
      { now },
    );
    expect(permanent).toBe("failed");
    stored = fake.tableRows("dian_outbox")[0];
    expect(stored.last_error_code).toBe("validation_error");
    expect(stored.last_error_message).toContain("bad data");
  });

  it("resets a failed job for manual retry and clamps backoff", async () => {
    const job = makeJob({
      status: "failed",
      attempts: 5,
      last_error_code: "timeout",
    });
    const fake = createFakeDianDb({
      dian_outbox: [{ ...job }],
      dian_invoices: [makeInvoiceRow()],
    });
    await resetOutboxJobForRetry(fake.db, job, {
      now: new Date("2026-12-15T02:00:00Z"),
      dedupeKey: "retry:job-1",
    });
    const stored = fake.tableRows("dian_outbox")[0];
    expect(stored.status).toBe("pending");
    expect(stored.attempts).toBe(0);
    expect(stored.last_error_code).toBeNull();
    expect(stored.dedupe_key).toBe("retry:job-1");
    expect(stored.next_attempt_at).toBe("2026-12-15T02:00:00.000Z");

    expect(computeOutboxBackoffMs(1)).toBe(30_000);
    expect(computeOutboxBackoffMs(2)).toBe(120_000);
    expect(computeOutboxBackoffMs(3)).toBe(600_000);
    expect(computeOutboxBackoffMs(4)).toBe(3_600_000);
    expect(computeOutboxBackoffMs(5)).toBe(21_600_000);
    expect(computeOutboxBackoffMs(99)).toBe(21_600_000);
    expect(computeOutboxBackoffMs(0)).toBe(30_000);
  });
});
