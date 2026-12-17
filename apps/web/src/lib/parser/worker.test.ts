import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { processParserDocument } from "./process";
import { ParserError, type ParserDocumentRow } from "./types";
import { claimNextDocument, reapExpiredLeases } from "./queue";
import { drainParserQueue } from "./worker";

function makeDoc(id: string, overrides: Partial<ParserDocumentRow> = {}): ParserDocumentRow {
  return {
    id,
    account_id: "acc-1",
    source_channel: "web_upload",
    input_kind: "xml",
    doc_type: null,
    status: "processing",
    purpose: "parser",
    payment_request_id: null,
    contact_id: null,
    conversation_id: null,
    message_id: null,
    uploaded_by: null,
    storage_bucket: "parser-documents",
    storage_path: `account-acc-1/documents/${id}.xml`,
    original_filename: null,
    declared_mime: null,
    detected_mime: null,
    size_bytes: 0,
    sha256: null,
    extraction_method: null,
    provider: null,
    model: null,
    prompt_tokens: null,
    completion_tokens: null,
    cost_usd: null,
    cost_cop: null,
    usd_cop_rate: null,
    cufe: null,
    extracted: null,
    validation: null,
    review_note: null,
    reviewed_by: null,
    reviewed_at: null,
    attempts: 1,
    error_code: null,
    error_message: null,
    next_attempt_at: "2026-12-15T00:00:00.000Z",
    locked_at: null,
    locked_by: "worker-1",
    lease_until: null,
    retention_until: null,
    created_at: "2026-12-15T00:00:00.000Z",
    updated_at: "2026-12-15T00:00:00.000Z",
    ...overrides,
  };
}

function createWorkerDb(docs: ParserDocumentRow[]) {
  let claimIndex = 0;
  const updates: Record<string, unknown>[] = [];
  const rpcCalls: Array<{ fn: string; args: unknown }> = [];
  const db = {
    rpc: vi.fn(async (fn: string, args: unknown) => {
      rpcCalls.push({ fn, args });
      if (fn === "parser_claim_document") {
        return {
          data: claimIndex < docs.length ? [docs[claimIndex++]] : [],
          error: null,
        };
      }
      if (fn === "parser_reap_expired_leases") {
        return { data: 2, error: null };
      }
      return { data: null, error: { message: "unknown rpc" } };
    }),
    from: () => ({
      update: (patch: Record<string, unknown>) => {
        const builder = {
          eq: () => builder,
          then: (resolve: (value: unknown) => void) => {
            updates.push(patch);
            return Promise.resolve({ error: null }).then(resolve);
          },
        };
        return builder;
      },
    }),
  };
  return { db: db as unknown as SupabaseClient, updates, rpcCalls };
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("parser/queue RPC wrappers", () => {
  it("claimNextDocument calls parser_claim_document with worker/lease", async () => {
    const docs = [makeDoc("doc-1")];
    const { db, rpcCalls } = createWorkerDb(docs);
    const claimed = await claimNextDocument(db, "worker-1", 180);
    expect(claimed?.id).toBe("doc-1");
    expect(rpcCalls[0]).toEqual({
      fn: "parser_claim_document",
      args: { p_worker: "worker-1", p_lease_seconds: 180 },
    });
    await expect(claimNextDocument(db, "worker-1", 180)).resolves.toBeNull();
  });

  it("reapExpiredLeases calls parser_reap_expired_leases and parses count", async () => {
    const { db, rpcCalls } = createWorkerDb([]);
    await expect(reapExpiredLeases(db, 3)).resolves.toBe(2);
    expect(rpcCalls[0]).toEqual({
      fn: "parser_reap_expired_leases",
      args: { p_max_attempts: 3 },
    });
  });
});

describe("parser/worker — drainParserQueue", () => {
  it("drains at most batchSize documents and counts outcomes", async () => {
    const docs = [makeDoc("d1"), makeDoc("d2"), makeDoc("d3")];
    const { db, rpcCalls } = createWorkerDb(docs);
    const processDocument = vi
      .fn()
      .mockResolvedValueOnce({ status: "parsed", documentId: "d1" })
      .mockResolvedValueOnce({ status: "needs_review", documentId: "d2" });

    const result = await drainParserQueue({
      db,
      workerId: "worker-1",
      batchSize: 2,
      processDocument: processDocument as unknown as typeof processParserDocument,
      processDeps: { env: {} as NodeJS.ProcessEnv },
    });
    expect(result).toEqual({
      processed: 2,
      parsed: 1,
      needs_review: 1,
      failed: 0,
      requeued: 0,
    });
    expect(rpcCalls).toHaveLength(2);
    expect(processDocument).toHaveBeenCalledTimes(2);
  });

  it("stops when the queue is empty and counts all outcomes", async () => {
    const docs = [makeDoc("d1"), makeDoc("d2")];
    const { db, rpcCalls } = createWorkerDb(docs);
    const processDocument = vi
      .fn()
      .mockResolvedValueOnce({ status: "failed", documentId: "d1" })
      .mockResolvedValueOnce({ status: "requeued", documentId: "d2" });
    const result = await drainParserQueue({
      db,
      batchSize: 5,
      processDocument: processDocument as unknown as typeof processParserDocument,
    });
    expect(result.processed).toBe(2);
    expect(result.failed).toBe(1);
    expect(result.requeued).toBe(1);
    expect(rpcCalls).toHaveLength(3);
  });

  it("isolates a thrown document error, marks failure and continues the batch", async () => {
    const docs = [makeDoc("d1"), makeDoc("d2")];
    const { db, updates } = createWorkerDb(docs);
    const processDocument = vi
      .fn()
      .mockRejectedValueOnce(
        new ParserError("xml_unsafe", "XML declarations are not allowed"),
      )
      .mockResolvedValueOnce({ status: "parsed", documentId: "d2" });

    const result = await drainParserQueue({
      db,
      batchSize: 2,
      processDocument: processDocument as unknown as typeof processParserDocument,
    });
    expect(result).toMatchObject({
      processed: 2,
      failed: 1,
      parsed: 1,
    });
    expect(updates.at(-1)).toMatchObject({
      status: "failed",
      error_code: "xml_unsafe",
    });
    const warnCalls = (console.warn as unknown as { mock: { calls: unknown[][] } })
      .mock.calls;
    const logged = JSON.stringify(warnCalls);
    expect(logged).toContain("d1");
    expect(logged).toContain("xml_unsafe");
    expect(logged).not.toContain("XML declarations are not allowed");
  });
});
