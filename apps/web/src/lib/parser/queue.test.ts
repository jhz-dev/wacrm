import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import { AiError } from "@/lib/ai/types";

import {
  classifyParserFailure,
  markFailure,
  type ParserDocumentPatch,
} from "./queue";
import { ParserError, type ParserDocumentRow } from "./types";

function makeDoc(overrides: Partial<ParserDocumentRow> = {}): ParserDocumentRow {
  return {
    id: "doc-1",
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
    storage_path: "account-acc-1/documents/doc-1.xml",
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

function createUpdateDb(): {
  db: SupabaseClient;
  updates: ParserDocumentPatch[];
} {
  const updates: ParserDocumentPatch[] = [];
  const db = {
    from: () => ({
      update: (patch: ParserDocumentPatch) => {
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
  return { db: db as unknown as SupabaseClient, updates };
}

describe("parser/queue — failure classification", () => {
  it("classifies ParserError transient/permanent by code and flag", () => {
    expect(
      classifyParserFailure(new ParserError("xml_unsafe")),
    ).toMatchObject({ code: "xml_unsafe", transient: false });
    expect(
      classifyParserFailure(new ParserError("duplicate_cufe")),
    ).toMatchObject({ code: "duplicate_cufe", transient: false });
    expect(
      classifyParserFailure(
        new ParserError("llm_invalid_json", "bad", { transient: true }),
      ),
    ).toMatchObject({ code: "llm_invalid_json", transient: true });
  });

  it("classifies AiError timeouts/network/429/5xx/402 as transient and auth as permanent", () => {
    expect(
      classifyParserFailure(new AiError("t", { code: "timeout", status: 504 })),
    ).toMatchObject({ code: "timeout", transient: true });
    expect(
      classifyParserFailure(
        new AiError("n", { code: "network_error", status: 502 }),
      ),
    ).toMatchObject({ code: "network_error", transient: true });
    expect(
      classifyParserFailure(
        new AiError("p", {
          code: "provider_error",
          status: 502,
          upstreamStatus: 429,
        }),
      ),
    ).toMatchObject({ transient: true });
    expect(
      classifyParserFailure(
        new AiError("p", {
          code: "provider_error",
          status: 502,
          upstreamStatus: 402,
        }),
      ),
    ).toMatchObject({ transient: true });
    expect(
      classifyParserFailure(
        new AiError("p", {
          code: "provider_error",
          status: 502,
          upstreamStatus: 500,
        }),
      ),
    ).toMatchObject({ transient: true });
    expect(
      classifyParserFailure(
        new AiError("k", { code: "invalid_key", status: 401 }),
      ),
    ).toMatchObject({ code: "ai_unavailable", transient: false });
  });

  it("classifies unknown errors as transient processing_error", () => {
    expect(classifyParserFailure(new Error("boom"))).toMatchObject({
      code: "processing_error",
      transient: true,
    });
  });
});

describe("parser/queue — markFailure backoff", () => {
  const now = new Date("2026-12-15T12:00:00.000Z");

  it("requeues transient failures with 60s/300s backoff", async () => {
    const { db, updates } = createUpdateDb();
    const first = await markFailure(
      db,
      makeDoc({ attempts: 1 }),
      { code: "timeout", transient: true, message: "timeout" },
      { maxAttempts: 3, now },
    );
    expect(first).toBe("queued");
    expect(updates[0]).toMatchObject({
      status: "queued",
      next_attempt_at: "2026-12-15T12:01:00.000Z",
      error_code: "timeout",
      locked_at: null,
      locked_by: null,
      lease_until: null,
    });

    const second = await markFailure(
      db,
      makeDoc({ attempts: 2 }),
      { code: "timeout", transient: true, message: "timeout" },
      { maxAttempts: 3, now },
    );
    expect(second).toBe("queued");
    expect(updates[1]).toMatchObject({
      status: "queued",
      next_attempt_at: "2026-12-15T12:05:00.000Z",
    });
  });

  it("fails after max attempts with extraction_failed", async () => {
    const { db, updates } = createUpdateDb();
    const status = await markFailure(
      db,
      makeDoc({ attempts: 3 }),
      { code: "timeout", transient: true, message: "timeout" },
      { maxAttempts: 3, now },
    );
    expect(status).toBe("failed");
    expect(updates[0]).toMatchObject({
      status: "failed",
      error_code: "extraction_failed",
      locked_at: null,
      locked_by: null,
      lease_until: null,
    });
  });

  it("fails permanent errors immediately on first attempt", async () => {
    const { db, updates } = createUpdateDb();
    const status = await markFailure(
      db,
      makeDoc({ attempts: 1 }),
      { code: "pdf_no_text", transient: false, message: "pdf_no_text: no text" },
      { maxAttempts: 3, now },
    );
    expect(status).toBe("failed");
    expect(updates[0]).toMatchObject({
      status: "failed",
      error_code: "pdf_no_text",
    });
  });
});
