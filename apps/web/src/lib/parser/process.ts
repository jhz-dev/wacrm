// ============================================================
// parser/process.ts — document processing pipeline.
//
// Downloads the original with a hard size cap, sniffs bytes
// authoritatively, routes XML/ZIP to the deterministic DIAN parser
// (zero AI cost) and PDF/images to platform AI extraction, validates
// arithmetic, persists extracted/lines/validation/cost and final
// status. PDF/image always end in needs_review; failures are requeued
// with backoff or marked failed via queue.ts.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";
import { extractText, getDocumentProxy } from "unpdf";

import { estimateChatCost } from "@/lib/ai/pricing";
import {
  buildReceiptMatch,
  syncReceiptReviewState,
} from "@/lib/payments/receipts";

import {
  extractFromImage,
  extractFromPdfText,
  extractReceiptFromImage,
  extractReceiptFromPdfText,
  type LlmExtractionDeps,
} from "./extract-llm";
import {
  MAX_LINES,
  PDF_MAX_TEXT_CHARS,
  PDF_MIN_TEXT_CHARS,
  STORAGE_MAX_BYTES,
  parserKindLimit,
  parserMaxAttempts,
  parserMaxPdfPages,
} from "./limits";
import {
  classifyParserFailure,
  markFailure,
  updateParserDocument,
} from "./queue";
import { sha256Hex, sniffBytes } from "./sniff";
import {
  assertAccountPath,
  downloadObject,
  type ParserStorageClient,
} from "./storage";
import {
  ParserError,
  type CanonicalDocument,
  type CanonicalLine,
  type ParserDocumentRow,
  type ParserStatus,
} from "./types";
import { validateCanonical } from "./validation";
import { parseUbl } from "./xml";
import { extractSingleXmlFromZip } from "./zip";

export interface PdfTextResult {
  text: string;
  pages: number;
}

export interface ProcessDeps {
  downloadObject?: (
    db: ParserStorageClient,
    bucket: string,
    path: string,
    maxBytes?: number,
  ) => Promise<Uint8Array>;
  extractPdfText?: (
    bytes: Uint8Array,
    maxPages: number,
  ) => Promise<PdfTextResult>;
  extractFromPdfText?: typeof extractFromPdfText;
  extractFromImage?: typeof extractFromImage;
  extractReceiptFromPdfText?: typeof extractReceiptFromPdfText;
  extractReceiptFromImage?: typeof extractReceiptFromImage;
  maxAttempts?: number;
  maxPdfPages?: number;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
}

export interface ProcessOutcome {
  status: "parsed" | "needs_review" | "failed" | "requeued";
  documentId: string;
  errorCode?: string;
}

function sanitizePdfText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim();
}

/** Default unpdf wrapper: bounded page count + merged text extraction. */
export async function extractPdfText(
  bytes: Uint8Array,
  maxPages: number = parserMaxPdfPages(),
): Promise<PdfTextResult> {
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | null = null;
  try {
    pdf = await getDocumentProxy(bytes);
    const pageCount =
      typeof pdf.numPages === "number" && Number.isFinite(pdf.numPages)
        ? pdf.numPages
        : 0;
    if (pageCount > maxPages) {
      throw new ParserError("too_large", "PDF has too many pages");
    }
    const extracted = await extractText(pdf, { mergePages: true });
    const merged = Array.isArray(extracted.text)
      ? extracted.text.join("\n")
      : extracted.text ?? "";
    const totalPages =
      typeof extracted.totalPages === "number"
        ? extracted.totalPages
        : pageCount;
    if (totalPages > maxPages) {
      throw new ParserError("too_large", "PDF has too many pages");
    }
    return { text: sanitizePdfText(merged), pages: totalPages };
  } catch (err) {
    if (err instanceof ParserError) throw err;
    throw new ParserError("pdf_invalid", "Could not read PDF");
  } finally {
    if (pdf) {
      try {
        await pdf.loadingTask.destroy();
      } catch {
        // best-effort cleanup
      }
    }
  }
}

function isDuplicateCufeError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as {
    code?: unknown;
    message?: unknown;
    details?: unknown;
  };
  const code = typeof record.code === "string" ? record.code : "";
  const text = `${typeof record.message === "string" ? record.message : ""} ${
    typeof record.details === "string" ? record.details : ""
  }`;
  if (code === "23505") return true;
  return /uq_parser_documents_account_cufe/i.test(text);
}

async function replaceDocumentLines(
  db: SupabaseClient,
  doc: ParserDocumentRow,
  lines: CanonicalLine[],
): Promise<void> {
  const deleted = await db
    .from("parser_document_lines")
    .delete()
    .eq("document_id", doc.id)
    .eq("account_id", doc.account_id);
  if ((deleted as { error?: unknown } | null)?.error) {
    throw new ParserError("processing_error", "Could not replace lines", {
      transient: true,
    });
  }
  if (lines.length === 0) return;
  const rows = lines.slice(0, MAX_LINES).map((line) => ({
    account_id: doc.account_id,
    document_id: doc.id,
    line_number: line.line_number,
    description: line.description,
    item_code: line.item_code,
    unit_code: line.unit_code,
    quantity: line.quantity,
    unit_price: line.unit_price,
    discount_amount: line.discount_amount,
    charge_amount: line.charge_amount,
    tax_base: line.tax_base,
    tax_rate: line.tax_rate,
    tax_amount: line.tax_amount,
    withholding_amount: line.withholding_amount,
    line_total: line.line_total,
    tax_code: line.tax_code,
    taxes: line.taxes,
  }));
  const inserted = await db.from("parser_document_lines").insert(rows);
  if ((inserted as { error?: unknown } | null)?.error) {
    throw new ParserError("processing_error", "Could not persist lines", {
      transient: true,
    });
  }
}

function logSafeSafe(
  level: "warn" | "error",
  payload: Record<string, string | undefined>,
): void {
  const message = JSON.stringify(payload);
  if (level === "warn") console.warn("[parser]", message);
  else console.error("[parser]", message);
}

function costFields(
  model: string,
  usage: { promptTokens: number; completionTokens: number } | null,
): {
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cost_usd: number | null;
  cost_cop: number | null;
  usd_cop_rate: number | null;
} {
  if (!usage) {
    return {
      prompt_tokens: null,
      completion_tokens: null,
      cost_usd: null,
      cost_cop: null,
      usd_cop_rate: null,
    };
  }
  const cost = estimateChatCost({
    model,
    usage: {
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens: usage.promptTokens + usage.completionTokens,
    },
  });
  return {
    prompt_tokens: usage.promptTokens,
    completion_tokens: usage.completionTokens,
    cost_usd: cost?.costUsd ?? null,
    cost_cop: cost ? Math.round(cost.costCop * 100) / 100 : null,
    usd_cop_rate: cost?.usdCopRate ?? null,
  };
}

async function persistExtraction(args: {
  db: SupabaseClient;
  doc: ParserDocumentRow;
  ownMeta: {
    input_kind: string;
    detected_mime: string;
    size_bytes: number;
    sha256: string;
  };
  canonical: CanonicalDocument;
  status: ParserStatus;
  extractionMethod: "xml" | "llm_text" | "llm_vision";
  ai?: {
    provider: string;
    model: string;
    usage: { promptTokens: number; completionTokens: number } | null;
  };
  now: Date;
}): Promise<void> {
  const { db, doc, ownMeta, canonical, status, extractionMethod, ai, now } =
    args;
  const validation = validateCanonical(canonical);
  const cufe = canonical.cufe ? canonical.cufe.toLowerCase() : null;
  const costs = ai
    ? costFields(ai.model, ai.usage)
    : {
        prompt_tokens: null,
        completion_tokens: null,
        cost_usd: null,
        cost_cop: null,
        usd_cop_rate: null,
      };
  const patch = {
    ...ownMeta,
    doc_type: canonical.document_type,
    status,
    extraction_method: extractionMethod,
    provider: ai?.provider ?? null,
    model: ai?.model ?? null,
    ...costs,
    cufe,
    extracted: canonical,
    validation,
    error_code: null,
    error_message: null,
    locked_at: null,
    locked_by: null,
    lease_until: null,
    updated_at: now.toISOString(),
  };
  const { error } = await updateParserDocument(db, doc, patch);
  if (error) {
    if (isDuplicateCufeError(error)) {
      throw new ParserError("duplicate_cufe", "CUFE already exists in this account");
    }
    throw new ParserError("processing_error", "Could not persist document", {
      transient: true,
    });
  }
  await replaceDocumentLines(db, doc, canonical.lines);
}

const EMPTY_COSTS = {
  prompt_tokens: null,
  completion_tokens: null,
  cost_usd: null,
  cost_cop: null,
  usd_cop_rate: null,
} as const;

async function processPaymentReceipt(args: {
  db: SupabaseClient;
  doc: ParserDocumentRow;
  bytes: Uint8Array;
  sniff: ReturnType<typeof sniffBytes>;
  ownMeta: {
    input_kind: string;
    detected_mime: string;
    size_bytes: number;
    sha256: string;
  };
  env: NodeJS.ProcessEnv;
  now: Date;
  extractPdf: (
    bytes: Uint8Array,
    maxPages: number,
  ) => Promise<{ text: string; pages: number }>;
  maxPdfPages: number;
  extractReceiptText: typeof extractReceiptFromPdfText;
  extractReceiptImage: typeof extractReceiptFromImage;
}): Promise<ProcessOutcome> {
  const {
    db,
    doc,
    bytes,
    sniff,
    ownMeta,
    env,
    now,
    extractPdf,
    maxPdfPages,
    extractReceiptText,
    extractReceiptImage,
  } = args;

  if (!doc.payment_request_id) {
    throw new ParserError(
      "extraction_failed",
      "Payment request not found for receipt",
    );
  }
  const { data: requestRow, error: requestError } = await db
    .from("manual_payment_requests")
    .select("amount_cents, currency")
    .eq("id", doc.payment_request_id)
    .eq("account_id", doc.account_id)
    .maybeSingle();
  if (requestError) {
    throw new ParserError("processing_error", "Could not load payment request", {
      transient: true,
    });
  }
  const expected = requestRow as { amount_cents?: unknown } | null;
  if (
    !expected ||
    typeof expected.amount_cents !== "number" ||
    !Number.isInteger(expected.amount_cents) ||
    expected.amount_cents <= 0
  ) {
    throw new ParserError(
      "extraction_failed",
      "Payment request not found for receipt",
    );
  }
  const expectedAmountCents = expected.amount_cents;

  const llmDeps: LlmExtractionDeps = { env };
  let llm: Awaited<ReturnType<typeof extractReceiptFromPdfText>>;
  let extractionMethod: "llm_text" | "llm_vision";
  if (sniff.kind === "pdf") {
    const extractedPdf = await extractPdf(bytes, maxPdfPages);
    if (extractedPdf.text.trim().length < PDF_MIN_TEXT_CHARS) {
      throw new ParserError("pdf_no_text", "PDF has no extractable text");
    }
    llm = await extractReceiptText(
      extractedPdf.text.slice(0, PDF_MAX_TEXT_CHARS),
      { pages: extractedPdf.pages, ...llmDeps },
    );
    extractionMethod = "llm_text";
  } else {
    llm = await extractReceiptImage(bytes, sniff.mime, llmDeps);
    extractionMethod = "llm_vision";
  }

  const match = buildReceiptMatch(llm.receipt, expectedAmountCents);
  const costs = llm.usage
    ? costFields(llm.modelUsed, llm.usage)
    : EMPTY_COSTS;
  const { error } = await updateParserDocument(db, doc, {
    ...ownMeta,
    doc_type: null,
    status: "needs_review",
    extraction_method: extractionMethod,
    provider: llm.providerUsed,
    model: llm.modelUsed,
    ...costs,
    cufe: null,
    extracted: llm.receipt,
    validation: null,
    error_code: null,
    error_message: null,
    locked_at: null,
    locked_by: null,
    lease_until: null,
    updated_at: now.toISOString(),
  });
  if (error) {
    throw new ParserError("processing_error", "Could not persist document", {
      transient: true,
    });
  }
  const synced = await syncReceiptReviewState({
    db,
    accountId: doc.account_id,
    parserDocumentId: doc.id,
    status: "needs_review",
    extracted: llm.receipt,
    match,
    now,
  });
  if (!synced.ok) {
    throw new ParserError("processing_error", "Could not sync receipt", {
      transient: true,
    });
  }
  return { status: "needs_review", documentId: doc.id };
}

export async function processParserDocument(
  db: SupabaseClient,
  doc: ParserDocumentRow,
  deps: ProcessDeps = {},
): Promise<ProcessOutcome> {
  const env = deps.env ?? process.env;
  const maxAttempts = deps.maxAttempts ?? parserMaxAttempts(env);
  const now = deps.now ?? (() => new Date());
  const download = deps.downloadObject ?? downloadObject;
  const extractPdf = deps.extractPdfText ?? extractPdfText;
  const extractTextFn = deps.extractFromPdfText ?? extractFromPdfText;
  const extractImageFn = deps.extractFromImage ?? extractFromImage;
  const extractReceiptTextFn =
    deps.extractReceiptFromPdfText ?? extractReceiptFromPdfText;
  const extractReceiptImageFn =
    deps.extractReceiptFromImage ?? extractReceiptFromImage;
  const llmDeps: LlmExtractionDeps = { env };

  try {
    if (
      doc.purpose === "payment_receipt" &&
      doc.input_kind !== "pdf" &&
      doc.input_kind !== "image"
    ) {
      throw new ParserError(
        "unsupported_type",
        "Receipt must be a PDF or image",
      );
    }
    assertAccountPath(doc.storage_path, doc.account_id);
    const bytes = await download(
      db as unknown as ParserStorageClient,
      doc.storage_bucket,
      doc.storage_path,
      STORAGE_MAX_BYTES,
    );
    const sniff = sniffBytes(bytes);
    const actualKind = sniff.kind;
    if (bytes.length > parserKindLimit(actualKind)) {
      throw new ParserError("too_large", "Document exceeds size limit");
    }
    const sha256 = sha256Hex(bytes);
    const ownMeta = {
      input_kind: actualKind,
      detected_mime: sniff.mime,
      size_bytes: bytes.length,
      sha256,
    };
    const metaUpdate = await updateParserDocument(db, doc, {
      ...ownMeta,
      updated_at: now().toISOString(),
    });
    if (metaUpdate.error) {
      throw new ParserError("processing_error", "Could not update metadata", {
        transient: true,
      });
    }

    if (doc.purpose === "payment_receipt") {
      if (actualKind !== "pdf" && actualKind !== "image") {
        throw new ParserError(
          "unsupported_type",
          "Receipt must be a PDF or image",
        );
      }
      return await processPaymentReceipt({
        db,
        doc,
        bytes,
        sniff,
        ownMeta,
        env,
        now: now(),
        extractPdf,
        maxPdfPages: deps.maxPdfPages ?? parserMaxPdfPages(env),
        extractReceiptText: extractReceiptTextFn,
        extractReceiptImage: extractReceiptImageFn,
      });
    }

    if (actualKind === "xml" || actualKind === "zip") {
      const xmlBytes =
        actualKind === "zip" ? extractSingleXmlFromZip(bytes) : bytes;
      const parsed = parseUbl(xmlBytes);
      const canonical = parsed.document;
      if (canonical.lines.length > MAX_LINES) {
        throw new ParserError("too_large", "Document has too many lines");
      }
      const validation = validateCanonical(canonical);
      const status: ParserStatus = validation.ok ? "parsed" : "needs_review";
      await persistExtraction({
        db,
        doc,
        ownMeta,
        canonical,
        status,
        extractionMethod: "xml",
        now: now(),
      });
      return { status, documentId: doc.id };
    }

    if (actualKind === "pdf") {
      const extracted = await extractPdf(
        bytes,
        deps.maxPdfPages ?? parserMaxPdfPages(env),
      );
      if (extracted.text.trim().length < PDF_MIN_TEXT_CHARS) {
        throw new ParserError("pdf_no_text", "PDF has no extractable text");
      }
      const llm = await extractTextFn(
        extracted.text.slice(0, PDF_MAX_TEXT_CHARS),
        { pages: extracted.pages, ...llmDeps },
      );
      await persistExtraction({
        db,
        doc,
        ownMeta,
        canonical: llm.document,
        status: "needs_review",
        extractionMethod: "llm_text",
        ai: {
          provider: llm.providerUsed,
          model: llm.modelUsed,
          usage: llm.usage,
        },
        now: now(),
      });
      return { status: "needs_review", documentId: doc.id };
    }

    // image
    const llm = await extractImageFn(bytes, sniff.mime, llmDeps);
    await persistExtraction({
      db,
      doc,
      ownMeta,
      canonical: llm.document,
      status: "needs_review",
      extractionMethod: "llm_vision",
      ai: {
        provider: llm.providerUsed,
        model: llm.modelUsed,
        usage: llm.usage,
      },
      now: now(),
    });
    return { status: "needs_review", documentId: doc.id };
  } catch (err) {
    const failure = classifyParserFailure(err);
    try {
      const failureNow = now();
      const nextStatus = await markFailure(db, doc, failure, {
        maxAttempts,
        now: failureNow,
      });
      if (nextStatus === "queued") {
        // Receipt rows stay 'processing' while the parser retries.
        return {
          status: "requeued",
          documentId: doc.id,
          errorCode: failure.code,
        };
      }
      if (doc.purpose === "payment_receipt") {
        await syncReceiptReviewState({
          db,
          accountId: doc.account_id,
          parserDocumentId: doc.id,
          status: "failed",
          now: failureNow,
        });
      }
      return {
        status: "failed",
        documentId: doc.id,
        errorCode: failure.code,
      };
    } catch {
      logSafeSafe("error", {
        documentId: doc.id,
        accountId: doc.account_id,
        code: failure.code,
        status: "failed",
      });
      return {
        status: "failed",
        documentId: doc.id,
        errorCode: failure.code,
      };
    }
  }
}
