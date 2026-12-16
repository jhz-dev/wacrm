// ============================================================
// dian/provider/fake.ts — deterministic in-memory provider for tests.
//
// No network. Responses can be queued (accepted/rejected/submitted,
// timeout/network errors, documents, webhooks) and calls are recorded
// without credentials. XML/PDF payloads are synthetic.
// ============================================================

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import {
  DianProviderError,
  type DianProvider,
  type IssueCreditNoteInput,
  type IssueInvoiceInput,
  type ProviderContext,
  type ProviderDocuments,
  type ProviderFetchDocumentsInput,
  type ProviderIssueResult,
  type ProviderStatusInput,
  type ProviderStatusResult,
  type VerifyConnectionResult,
  type WebhookParseInput,
  type WebhookParseResult,
} from "./types";

export interface FakeProviderCall {
  method:
    | "verifyConnection"
    | "issueInvoice"
    | "issueCreditNote"
    | "getInvoiceStatus"
    | "fetchDocuments"
    | "parseWebhook";
  externalId?: string;
  documentType?: string;
  environment?: string;
}

export interface FakeDianProviderOptions {
  verifyResult?: VerifyConnectionResult | Error;
  issueQueue?: Array<Partial<ProviderIssueResult> | Error>;
  creditNoteQueue?: Array<Partial<ProviderIssueResult> | Error>;
  statusQueue?: Array<Partial<ProviderStatusResult> | Error>;
  documentsQueue?: Array<Partial<ProviderDocuments> | Error>;
  webhookSecret?: string;
  webhookResult?: WebhookParseResult;
}

function syntheticCufe(seed: string): string {
  return createHash("sha384").update(seed).digest("hex");
}

function syntheticDocuments(seed: string): ProviderDocuments {
  const encoder = new TextEncoder();
  const xml = encoder.encode(
    `<?xml version="1.0" encoding="UTF-8"?><Invoice><ExternalId>${seed}</ExternalId></Invoice>`,
  );
  const pdf = encoder.encode(`%PDF-1.4\n% synthetic document ${seed}\n%%EOF`);
  return { xml, pdf, cufe: syntheticCufe(seed) };
}

export class FakeDianProvider implements DianProvider {
  readonly name = "matias" as const;
  readonly calls: FakeProviderCall[] = [];
  private readonly options: FakeDianProviderOptions;
  private readonly issueQueue: Array<Partial<ProviderIssueResult> | Error> = [];
  private readonly creditNoteQueue: Array<Partial<ProviderIssueResult> | Error> = [];
  private readonly statusQueue: Array<Partial<ProviderStatusResult> | Error> = [];
  private readonly documentsQueue: Array<Partial<ProviderDocuments> | Error> = [];
  private nextNumber = 1;

  constructor(options: FakeDianProviderOptions = {}) {
    this.options = options;
    this.issueQueue = [...(options.issueQueue ?? [])];
    this.creditNoteQueue = [...(options.creditNoteQueue ?? [])];
    this.statusQueue = [...(options.statusQueue ?? [])];
    this.documentsQueue = [...(options.documentsQueue ?? [])];
  }

  private defaultIssueResult(externalId: string): ProviderIssueResult {
    const number = this.nextNumber;
    this.nextNumber += 1;
    return {
      providerDocumentId: `fake-${externalId}`,
      prefix: "FE",
      number,
      cufe: syntheticCufe(externalId),
      status: "accepted",
      rejectionReason: null,
      sanitizedResponse: { fake: true },
    };
  }

  private consumeIssue(
    queue: Array<Partial<ProviderIssueResult> | Error>,
    externalId: string,
  ): ProviderIssueResult {
    const next = queue.shift();
    if (next instanceof Error) throw next;
    if (next) {
      return {
        ...this.defaultIssueResult(externalId),
        ...next,
      };
    }
    return this.defaultIssueResult(externalId);
  }

  async verifyConnection(
    ctx: ProviderContext,
  ): Promise<VerifyConnectionResult> {
    this.calls.push({ method: "verifyConnection", environment: ctx.environment });
    const configured = this.options.verifyResult;
    if (configured instanceof Error) throw configured;
    return (
      configured ?? {
        ok: true,
        environment: ctx.environment,
        providerAccountRef: ctx.providerAccountRef,
        certificateExpiresAt: null,
        message: null,
      }
    );
  }

  async issueInvoice(
    input: IssueInvoiceInput,
    ctx: ProviderContext,
  ): Promise<ProviderIssueResult> {
    this.calls.push({
      method: "issueInvoice",
      externalId: input.externalId,
      documentType: input.documentType,
      environment: ctx.environment,
    });
    return this.consumeIssue(this.issueQueue, input.externalId);
  }

  async issueCreditNote(
    input: IssueCreditNoteInput,
    ctx: ProviderContext,
  ): Promise<ProviderIssueResult> {
    this.calls.push({
      method: "issueCreditNote",
      externalId: input.externalId,
      documentType: input.documentType,
      environment: ctx.environment,
    });
    return this.consumeIssue(this.creditNoteQueue, input.externalId);
  }

  async getInvoiceStatus(
    input: ProviderStatusInput,
    ctx: ProviderContext,
  ): Promise<ProviderStatusResult> {
    this.calls.push({
      method: "getInvoiceStatus",
      externalId: input.externalId,
      environment: ctx.environment,
    });
    const next = this.statusQueue.shift();
    if (next instanceof Error) throw next;
    if (next) return next as ProviderStatusResult;
    return {
      providerDocumentId: input.providerDocumentId ?? `fake-${input.externalId}`,
      status: "not_found",
      sanitizedResponse: { fake: true },
    };
  }

  async fetchDocuments(
    input: ProviderFetchDocumentsInput,
    ctx: ProviderContext,
  ): Promise<ProviderDocuments> {
    this.calls.push({
      method: "fetchDocuments",
      externalId: input.externalId ?? undefined,
      documentType: input.documentType,
      environment: ctx.environment,
    });
    const next = this.documentsQueue.shift();
    if (next instanceof Error) throw next;
    const seed = input.externalId ?? input.providerDocumentId;
    const base = syntheticDocuments(seed);
    if (!next) return base;
    return {
      ...base,
      ...next,
    };
  }

  async parseWebhook(input: WebhookParseInput): Promise<WebhookParseResult> {
    this.calls.push({ method: "parseWebhook" });
    if (this.options.webhookResult) return this.options.webhookResult;
    const secret = this.options.webhookSecret ?? input.secret;
    const invalid: WebhookParseResult = {
      valid: false,
      eventId: null,
      eventType: null,
      sanitizedPayload: {},
    };
    if (!secret) return invalid;
    const header = input.headers.get("x-matias-signature");
    if (!header) return invalid;
    const provided = header.trim().replace(/^sha256=/i, "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(provided)) return invalid;
    const expected = createHmac("sha256", secret)
      .update(Buffer.from(input.rawBody))
      .digest("hex");
    const a = Buffer.from(provided, "hex");
    const b = Buffer.from(expected, "hex");
    if (a.length !== b.length || !timingSafeEqual(a, b)) return invalid;
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(input.rawBody));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return invalid;
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return invalid;
    }
    const str = (key: string): string | null => {
      const value = body[key];
      return typeof value === "string" && value.length > 0 ? value : null;
    };
    const rawStatus = str("status");
    const status =
      rawStatus === "accepted" || rawStatus === "rejected" || rawStatus === "submitted"
        ? rawStatus
        : null;
    return {
      valid: true,
      eventId: str("event_id") ?? input.headers.get("x-matias-event-id"),
      eventType: str("event_type"),
      providerAccountRef: str("provider_account_ref"),
      providerDocumentId: str("provider_document_id"),
      externalId: str("external_id"),
      status,
      cufe: str("cufe"),
      rejectionReason: str("rejection_reason"),
      sanitizedPayload: {},
    };
  }
}

export function makeFakeProviderError(
  code: string,
  options: { transient?: boolean; ambiguous?: boolean; httpStatus?: number } = {},
): DianProviderError {
  return new DianProviderError(code, code, options);
}

export { syntheticCufe, syntheticDocuments };
