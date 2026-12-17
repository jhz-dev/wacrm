import type { SupabaseClient } from "@supabase/supabase-js";
import { zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";

import { AiError } from "@/lib/ai/types";

import {
  attachedDocumentBase64Xml,
  invoiceXml,
  xmlBytes,
} from "./__fixtures__/ubl";
import type { LlmExtractionResult } from "./extract-llm";
import { parseUbl } from "./xml";
import {
  processParserDocument,
  type ProcessDeps,
} from "./process";
import { ParserError, type ParserDocumentRow } from "./types";

interface FakeCall {
  op: string;
  table: string;
  payload?: unknown;
  filters: Record<string, unknown>;
}

function createFakeDb(
  options: {
    failUpdateAt?: number;
    error?: unknown;
    paymentRequest?: Record<string, unknown> | null;
  } = {},
) {
  const calls: FakeCall[] = [];
  let updateCount = 0;
  let failed = false;

  const makeBuilder = (call: FakeCall) => {
    const builder = {
      eq(column: string, value: unknown) {
        call.filters[column] = value;
        return builder;
      },
      then(resolve: (value: unknown) => void, reject?: (err: unknown) => void) {
        calls.push(call);
        if (
          call.op === "update" &&
          options.failUpdateAt !== undefined &&
          !failed
        ) {
          updateCount += 1;
          if (updateCount === options.failUpdateAt) {
            failed = true;
            return Promise.resolve({ error: options.error ?? { code: "500" } }).then(
              resolve,
              reject,
            );
          }
        }
        return Promise.resolve({ error: null }).then(resolve, reject);
      },
    };
    return builder;
  };

  const db = {
    from(table: string) {
      return {
        update(payload: unknown) {
          return makeBuilder({
            op: "update",
            table,
            payload,
            filters: {},
          });
        },
        delete() {
          return makeBuilder({ op: "delete", table, filters: {} });
        },
        insert(payload: unknown) {
          return makeBuilder({ op: "insert", table, payload, filters: {} });
        },
        select() {
          const call: FakeCall = { op: "select", table, filters: {} };
          const builder = {
            eq(column: string, value: unknown) {
              call.filters[column] = value;
              return builder;
            },
            maybeSingle() {
              calls.push(call);
              if (table === "manual_payment_requests") {
                return Promise.resolve({
                  data: options.paymentRequest ?? null,
                  error: null,
                });
              }
              return Promise.resolve({ data: null, error: null });
            },
          };
          return builder;
        },
      };
    },
    rpc() {
      throw new Error("rpc not expected in process tests");
    },
  };
  return { db: db as unknown as SupabaseClient, calls };
}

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
    original_filename: "invoice.xml",
    declared_mime: "application/xml",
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

const NOW = new Date("2026-12-15T12:00:00.000Z");

function updatesFor(calls: FakeCall[]): Record<string, unknown>[] {
  return calls
    .filter((c) => c.op === "update" && c.table === "parser_documents")
    .map((c) => c.payload as Record<string, unknown>);
}

function lineInserts(calls: FakeCall[]): unknown[] {
  return calls
    .filter((c) => c.op === "insert" && c.table === "parser_document_lines")
    .map((c) => c.payload);
}

function cleanDocs() {
  return {
    invoiceDoc: parseUbl(xmlBytes(invoiceXml()))
      .document,
  };
}

async function run(
  bytes: Uint8Array,
  options: {
    doc?: Partial<ParserDocumentRow>;
    deps?: Partial<ProcessDeps>;
    dbOptions?: {
      failUpdateAt?: number;
      error?: unknown;
      paymentRequest?: Record<string, unknown> | null;
    };
  } = {},
) {
  const { db, calls } = createFakeDb(options.dbOptions);
  const downloadObject = vi.fn(async () => bytes);
  const outcome = await processParserDocument(db, makeDoc(options.doc), {
    downloadObject,
    now: () => NOW,
    env: {} as NodeJS.ProcessEnv,
    ...options.deps,
  });
  return { outcome, db, calls, downloadObject };
}

describe("parser/process — XML/ZIP deterministic branch", () => {
  it("parses clean XML to parsed, persists lines/validation and never calls AI", async () => {
    const extractTextSpy = vi.fn();
    const extractImageSpy = vi.fn();
    const { outcome, calls } = await run(xmlBytes(invoiceXml()), {
      deps: {
        extractFromPdfText: extractTextSpy as never,
        extractFromImage: extractImageSpy as never,
      },
    });
    expect(outcome).toMatchObject({ status: "parsed", documentId: "doc-1" });
    expect(extractTextSpy).not.toHaveBeenCalled();
    expect(extractImageSpy).not.toHaveBeenCalled();

    const updates = updatesFor(calls);
    expect(updates.length).toBeGreaterThanOrEqual(2);
    const final = updates[updates.length - 1];
    expect(final).toMatchObject({
      input_kind: "xml",
      detected_mime: "application/xml",
      size_bytes: xmlBytes(invoiceXml()).length,
      extraction_method: "xml",
      doc_type: "invoice",
      status: "parsed",
      provider: null,
      model: null,
      prompt_tokens: null,
      completion_tokens: null,
      cost_usd: null,
      cost_cop: null,
      usd_cop_rate: null,
      error_code: null,
      locked_at: null,
      locked_by: null,
      lease_until: null,
    });
    expect(final.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(final.cufe).toBe("a".repeat(96));
    expect((final.extracted as { number: string }).number).toBe("1001");
    expect((final.validation as { ok: boolean }).ok).toBe(true);
    expect(updates.some((u) => u.status === "parsed")).toBe(true);
    expect(updates.some((u) => u.status === "needs_review")).toBe(false);
    const inserts = lineInserts(calls);
    expect(inserts).toHaveLength(1);
    expect((inserts[0] as unknown[]).length).toBe(2);
    expect((inserts[0] as Array<Record<string, unknown>>)[0]).toMatchObject({
      account_id: "acc-1",
      document_id: "doc-1",
      line_number: 1,
      line_total: "600.00",
    });
    expect(calls.some((c) => c.table === "ai_usage_log")).toBe(false);
  });

  it("marks XML with arithmetic mismatch as needs_review", async () => {
    const { outcome, calls } = await run(
      xmlBytes(invoiceXml({ payable: "1200.00" })),
    );
    expect(outcome.status).toBe("needs_review");
    const updates = updatesFor(calls);
    const final = updates[updates.length - 1];
    expect(final.status).toBe("needs_review");
    expect(
      (final.validation as { issues: Array<{ code: string }> }).issues.map(
        (i) => i.code,
      ),
    ).toContain("arithmetic_payable");
  });

  it("extracts single XML from ZIP and parses AttachedDocument", async () => {
    const xml = attachedDocumentBase64Xml();
    const zip = zipSync({
      "factura.xml": xmlBytes(xml),
      "factura.pdf": xmlBytes("%PDF-1.4 fake"),
    });
    const { outcome, calls } = await run(zip, {
      doc: {
        input_kind: "zip",
        storage_path: "account-acc-1/documents/doc-1.zip",
      },
    });
    expect(outcome.status).toBe("parsed");
    const final = updatesFor(calls).at(-1);
    expect(final).toMatchObject({
      input_kind: "zip",
      detected_mime: "application/zip",
      extraction_method: "xml",
      doc_type: "invoice",
      status: "parsed",
    });
  });

  it("rejects unsafe XML/DOCTYPE as failed xml_unsafe", async () => {
    const { outcome, calls } = await run(
      xmlBytes(
        '<?xml version="1.0"?><!DOCTYPE Invoice [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><Invoice>&xxe;</Invoice>',
      ),
    );
    expect(outcome).toMatchObject({ status: "failed", errorCode: "xml_unsafe" });
    const updates = updatesFor(calls);
    expect(updates.at(-1)).toMatchObject({
      status: "failed",
      error_code: "xml_unsafe",
    });
  });

  it("fails duplicate CUFE without persisting lines", async () => {
    const { outcome, calls } = await run(xmlBytes(invoiceXml()), {
      dbOptions: {
        failUpdateAt: 2,
        error: {
          code: "23505",
          message:
            'duplicate key value violates unique constraint "uq_parser_documents_account_cufe"',
        },
      },
    });
    expect(outcome).toMatchObject({ status: "failed", errorCode: "duplicate_cufe" });
    const updates = updatesFor(calls);
    expect(updates.at(-1)).toMatchObject({
      status: "failed",
      error_code: "duplicate_cufe",
    });
    expect(lineInserts(calls)).toHaveLength(0);
  });
});

describe("parser/process — PDF/image AI branch", () => {
  function pdfDeps(text = "Factura electronica con texto suficiente para procesar. ".repeat(4)) {
    const clean = cleanDocs().invoiceDoc;
    const llmResult: LlmExtractionResult = {
      document: clean,
      usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
      modelUsed: "deepseek/deepseek-v4-flash",
      providerUsed: "openrouter",
      sourceUsed: "platform",
    };
    const extractPdfText = vi.fn(async () => ({ text, pages: 1 }));
    const extractFromPdfText = vi.fn(async () => llmResult);
    return { extractPdfText, extractFromPdfText, llmResult };
  }

  it("PDF text extraction always ends needs_review and captures cost/tokens", async () => {
    const deps = pdfDeps();
    const { outcome, calls } = await run(
      xmlBytes("%PDF-1.4 fake pdf content"),
      {
        doc: { input_kind: "xml", storage_path: "account-acc-1/documents/doc-1.xml" },
        deps: {
          extractPdfText: deps.extractPdfText,
          extractFromPdfText: deps.extractFromPdfText as never,
          extractFromImage: vi.fn() as never,
        },
      },
    );
    expect(outcome.status).toBe("needs_review");
    expect(deps.extractPdfText).toHaveBeenCalled();
    expect(deps.extractFromPdfText).toHaveBeenCalled();
    const final = updatesFor(calls).at(-1)!;
    expect(final).toMatchObject({
      input_kind: "pdf",
      detected_mime: "application/pdf",
      status: "needs_review",
      extraction_method: "llm_text",
      provider: "openrouter",
      model: "deepseek/deepseek-v4-flash",
      prompt_tokens: 1000,
      completion_tokens: 500,
      usd_cop_rate: 3500,
    });
    expect(final.cost_usd as number).toBeGreaterThan(0);
    expect(final.cost_cop as number).toBeGreaterThan(0);
    expect(
      (final.validation as { ok: boolean }).ok,
    ).toBe(true);
    expect(lineInserts(calls)).toHaveLength(1);
    expect(calls.some((c) => c.table === "ai_usage_log")).toBe(false);
  });

  it("fails pdf_no_text without calling the LLM", async () => {
    const extractFromPdfText = vi.fn();
    const extractPdfText = vi.fn(async () => ({ text: "corto", pages: 1 }));
    const { outcome, calls } = await run(xmlBytes("%PDF-1.4 scan"), {
      deps: {
        extractPdfText,
        extractFromPdfText: extractFromPdfText as never,
      },
    });
    expect(outcome).toMatchObject({ status: "failed", errorCode: "pdf_no_text" });
    expect(extractFromPdfText).not.toHaveBeenCalled();
    expect(updatesFor(calls).at(-1)).toMatchObject({
      status: "failed",
      error_code: "pdf_no_text",
    });
  });

  it("image extraction uses llm_vision, needs_review and null cost when usage is null", async () => {
    const clean = cleanDocs().invoiceDoc;
    const extractFromImage = vi.fn(async () => ({
      document: clean,
      usage: null,
      modelUsed: "google/gemini-3.8-flash",
      providerUsed: "openrouter",
      sourceUsed: "platform" as const,
    }));
    const { outcome, calls } = await run(
      new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
      {
        doc: {
          input_kind: "image",
          storage_path: "account-acc-1/documents/doc-1.jpg",
        },
        deps: {
          extractFromImage: extractFromImage as never,
        },
      },
    );
    expect(outcome.status).toBe("needs_review");
    expect(extractFromImage).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      "image/jpeg",
      expect.anything(),
    );
    const final = updatesFor(calls).at(-1);
    expect(final).toMatchObject({
      input_kind: "image",
      detected_mime: "image/jpeg",
      status: "needs_review",
      extraction_method: "llm_vision",
      provider: "openrouter",
      model: "google/gemini-3.8-flash",
      prompt_tokens: null,
      completion_tokens: null,
      cost_usd: null,
      cost_cop: null,
      usd_cop_rate: null,
    });
  });

  it("requeues transient AI failures with backoff and fails after max attempts", async () => {
    const timeout = new AiError("timeout", { code: "timeout", status: 504 });
    const deps = pdfDeps();
    deps.extractFromPdfText.mockRejectedValue(timeout);
    const first = await run(xmlBytes("%PDF-1.4 fake"), {
      doc: { attempts: 1 },
      deps: {
        extractPdfText: deps.extractPdfText,
        extractFromPdfText: deps.extractFromPdfText as never,
      },
    });
    expect(first.outcome).toMatchObject({
      status: "requeued",
      errorCode: "timeout",
    });
    expect(updatesFor(first.calls).at(-1)).toMatchObject({
      status: "queued",
      next_attempt_at: "2026-12-15T12:01:00.000Z",
      error_code: "timeout",
    });

    const last = await run(xmlBytes("%PDF-1.4 fake"), {
      doc: { attempts: 3 },
      deps: {
        extractPdfText: deps.extractPdfText,
        extractFromPdfText: deps.extractFromPdfText as never,
      },
    });
    expect(last.outcome.status).toBe("failed");
    expect(updatesFor(last.calls).at(-1)).toMatchObject({
      status: "failed",
      error_code: "extraction_failed",
    });
  });

  it("fails permanent AI errors immediately (ai_unavailable)", async () => {
    const deps = pdfDeps();
    deps.extractFromPdfText.mockRejectedValue(
      new ParserError("ai_unavailable", "Platform AI is not configured"),
    );
    const { outcome, calls } = await run(xmlBytes("%PDF-1.4 fake"), {
      doc: { attempts: 1 },
      deps: {
        extractPdfText: deps.extractPdfText,
        extractFromPdfText: deps.extractFromPdfText as never,
      },
    });
    expect(outcome).toMatchObject({ status: "failed", errorCode: "ai_unavailable" });
    expect(updatesFor(calls).at(-1)).toMatchObject({
      status: "failed",
      error_code: "ai_unavailable",
    });
  });

  it("requeues transient storage errors and rejects cross-account paths", async () => {
    const storageFailure = await run(new Uint8Array([1]), {
      doc: { attempts: 1 },
      deps: {
        downloadObject: vi.fn(async () => {
          throw new ParserError("storage_error", "Could not download document", {
            transient: true,
          });
        }),
      },
    });
    expect(storageFailure.outcome.status).toBe("requeued");
    expect(updatesFor(storageFailure.calls).at(-1)).toMatchObject({
      status: "queued",
      error_code: "storage_error",
    });

    const downloadSpy = vi.fn(async () => new Uint8Array([1]));
    const cross = await run(new Uint8Array([1]), {
      doc: { storage_path: "account-acc-2/documents/doc-1.xml" },
      deps: { downloadObject: downloadSpy },
    });
    expect(cross.outcome).toMatchObject({
      status: "failed",
      errorCode: "invalid_path",
    });
    expect(downloadSpy).not.toHaveBeenCalled();
  });
});

describe("parser/process — payment_receipt purpose branch", () => {
  const REQUEST_ID = "req-1";
  const EXPECTED_REQUEST = { amount_cents: 5_000_000, currency: "COP" };

  function receiptResult(overrides: { amount?: string | null } = {}) {
    return {
      receipt: {
        amount: overrides.amount === undefined ? "50000.00" : overrides.amount,
        currency: "COP",
        paid_at: "2026-12-15T10:00:00-05:00",
        reference: "REF-1",
        sender_name: "Ana",
        recipient_name: "Comercio",
        recipient_account_last4: "7890",
        bank_name: "Bancolombia",
      },
      usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
      modelUsed: "deepseek/deepseek-v4-flash",
      providerUsed: "openrouter",
      sourceUsed: "platform" as const,
    };
  }

  function receiptUpdates(calls: FakeCall[]): Record<string, unknown>[] {
    return calls
      .filter(
        (c) =>
          c.op === "update" && c.table === "manual_payment_receipts",
      )
      .map((c) => c.payload as Record<string, unknown>);
  }

  function receiptDoc(overrides: Partial<ParserDocumentRow> = {}) {
    return {
      purpose: "payment_receipt" as const,
      input_kind: "pdf" as const,
      doc_type: null,
      payment_request_id: REQUEST_ID,
      storage_path: "account-acc-1/documents/doc-1.pdf",
      original_filename: "comprobante.pdf",
      ...overrides,
    };
  }

  it("PDF receipt ends needs_review, persists extracted/cost and syncs receipt+match", async () => {
    const extractPdfText = vi.fn(async () => ({
      text: "Comprobante de transferencia bancaria por 50000 COP. ".repeat(4),
      pages: 1,
    }));
    const extractReceiptFromPdfText = vi.fn(async () => receiptResult());
    const { outcome, calls } = await run(
      xmlBytes("%PDF-1.4 fake receipt pdf"),
      {
        doc: receiptDoc(),
        dbOptions: { paymentRequest: EXPECTED_REQUEST },
        deps: {
          extractPdfText,
          extractReceiptFromPdfText: extractReceiptFromPdfText as never,
          extractReceiptFromImage: vi.fn() as never,
          extractFromPdfText: vi.fn() as never,
          extractFromImage: vi.fn() as never,
        },
      },
    );
    expect(outcome).toMatchObject({
      status: "needs_review",
      documentId: "doc-1",
    });
    expect(extractReceiptFromPdfText).toHaveBeenCalled();
    expect(lineInserts(calls)).toHaveLength(0);
    const finalDoc = updatesFor(calls).at(-1)!;
    expect(finalDoc).toMatchObject({
      input_kind: "pdf",
      detected_mime: "application/pdf",
      doc_type: null,
      status: "needs_review",
      extraction_method: "llm_text",
      provider: "openrouter",
      model: "deepseek/deepseek-v4-flash",
      prompt_tokens: 100,
      completion_tokens: 50,
      validation: null,
      error_code: null,
    });
    expect(finalDoc.extracted).toMatchObject({
      amount: "50000.00",
      currency: "COP",
      reference: "REF-1",
      recipient_account_last4: "7890",
    });
    expect(finalDoc.cost_usd as number).toBeGreaterThan(0);
    const recUpdates = receiptUpdates(calls);
    expect(recUpdates).toHaveLength(1);
    expect(recUpdates[0]).toMatchObject({
      status: "needs_review",
      extracted: expect.objectContaining({ amount: "50000.00" }),
      match: {
        amount_matches: true,
        expected_amount_cents: 5_000_000,
        extracted_amount_cents: 5_000_000,
        delta_cents: 0,
      },
    });
  });

  it("image receipt mismatch records amount_matches=false with delta", async () => {
    const extractReceiptFromImage = vi.fn(async () =>
      receiptResult({ amount: "45000.00" }),
    );
    const { outcome, calls } = await run(
      new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
      {
        doc: receiptDoc({
          input_kind: "image",
          storage_path: "account-acc-1/documents/doc-1.jpg",
          original_filename: "comprobante.jpg",
        }),
        dbOptions: { paymentRequest: EXPECTED_REQUEST },
        deps: {
          extractReceiptFromImage: extractReceiptFromImage as never,
          extractReceiptFromPdfText: vi.fn() as never,
        },
      },
    );
    expect(outcome.status).toBe("needs_review");
    expect(extractReceiptFromImage).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      "image/jpeg",
      expect.anything(),
    );
    expect(updatesFor(calls).at(-1)).toMatchObject({
      extraction_method: "llm_vision",
      status: "needs_review",
    });
    expect(receiptUpdates(calls)[0]).toMatchObject({
      status: "needs_review",
      match: {
        amount_matches: false,
        expected_amount_cents: 5_000_000,
        extracted_amount_cents: 4_500_000,
        delta_cents: -500_000,
      },
    });
  });

  it("rejects XML/ZIP inputs for receipts and marks receipt failed", async () => {
    const { outcome, calls } = await run(xmlBytes(invoiceXml()), {
      doc: receiptDoc({ input_kind: "xml" }),
      dbOptions: { paymentRequest: EXPECTED_REQUEST },
    });
    expect(outcome).toMatchObject({
      status: "failed",
      errorCode: "unsupported_type",
    });
    expect(receiptUpdates(calls)[0]).toMatchObject({ status: "failed" });
    expect(updatesFor(calls).at(-1)).toMatchObject({
      status: "failed",
      error_code: "unsupported_type",
    });
  });

  it("transient failure requeues and leaves the receipt processing, exhausted fails receipt", async () => {
    const extractPdfText = vi.fn(async () => ({
      text: "Comprobante de transferencia bancaria por 50000 COP. ".repeat(4),
      pages: 1,
    }));
    const timeout = new AiError("timeout", { code: "timeout", status: 504 });
    const extractReceiptFromPdfText = vi.fn(async () => {
      throw timeout;
    });
    const first = await run(xmlBytes("%PDF-1.4 fake"), {
      doc: receiptDoc({ attempts: 1 }),
      dbOptions: { paymentRequest: EXPECTED_REQUEST },
      deps: {
        extractPdfText,
        extractReceiptFromPdfText: extractReceiptFromPdfText as never,
      },
    });
    expect(first.outcome).toMatchObject({
      status: "requeued",
      errorCode: "timeout",
    });
    expect(updatesFor(first.calls).at(-1)).toMatchObject({
      status: "queued",
      error_code: "timeout",
    });
    expect(receiptUpdates(first.calls)).toHaveLength(0);

    const last = await run(xmlBytes("%PDF-1.4 fake"), {
      doc: receiptDoc({ attempts: 3 }),
      dbOptions: { paymentRequest: EXPECTED_REQUEST },
      deps: {
        extractPdfText,
        extractReceiptFromPdfText: extractReceiptFromPdfText as never,
      },
    });
    expect(last.outcome.status).toBe("failed");
    expect(updatesFor(last.calls).at(-1)).toMatchObject({
      status: "failed",
      error_code: "extraction_failed",
    });
    expect(receiptUpdates(last.calls)[0]).toMatchObject({ status: "failed" });
  });

  it("permanent failure (missing request/AI unavailable) marks receipt failed", async () => {
    const missingRequest = await run(xmlBytes("%PDF-1.4 fake"), {
      doc: receiptDoc(),
      dbOptions: { paymentRequest: null },
    });
    expect(missingRequest.outcome).toMatchObject({
      status: "failed",
      errorCode: "extraction_failed",
    });
    expect(receiptUpdates(missingRequest.calls)[0]).toMatchObject({
      status: "failed",
    });

    const extractPdfText = vi.fn(async () => ({
      text: "Comprobante de transferencia bancaria por 50000 COP. ".repeat(4),
      pages: 1,
    }));
    const extractReceiptFromPdfText = vi.fn(async () => {
      throw new ParserError("ai_unavailable", "Platform AI is not configured");
    });
    const unavailable = await run(xmlBytes("%PDF-1.4 fake"), {
      doc: receiptDoc(),
      dbOptions: { paymentRequest: EXPECTED_REQUEST },
      deps: {
        extractPdfText,
        extractReceiptFromPdfText: extractReceiptFromPdfText as never,
      },
    });
    expect(unavailable.outcome).toMatchObject({
      status: "failed",
      errorCode: "ai_unavailable",
    });
    expect(receiptUpdates(unavailable.calls)[0]).toMatchObject({
      status: "failed",
    });
  });
});
