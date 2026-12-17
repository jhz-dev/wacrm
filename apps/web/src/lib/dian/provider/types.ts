// ============================================================
// dian/provider/types.ts — normalized provider contract.
//
// Adapters translate between Chatteo's domain DTOs and each provider
// API. Contexts carry decrypted credentials only in server memory and
// are never logged/serialized. `externalId` is the idempotency key
// (invoice id) sent to providers.
// ============================================================

import type { DianInvoiceTotals } from "./totals";
import type {
  DianDocumentType,
  DianEnvironment,
  DianErrorOptions,
  DianProviderName,
  DianWithholdingRates,
} from "../types";
import { DianError } from "../types";

export interface ProviderContext {
  environment: DianEnvironment;
  providerAccountRef: string | null;
  providerToken: string;
  webhookSecret?: string | null;
  softwareId?: string | null;
  softwarePin?: string | null;
  companyUuid?: string | null;
  certificateBase64?: string | null;
  certificatePassword?: string | null;
}

export interface ProviderParty {
  legalName: string;
  tradeName?: string | null;
  organizationType?: string | null;
  documentType: string;
  documentNumber: string;
  dv?: string | null;
  taxLevelCode?: string | null;
  taxResponsibilities?: string[];
  municipalityCode?: string | null;
  municipalityName?: string | null;
  departmentName?: string | null;
  address?: string | null;
  email?: string | null;
  phone?: string | null;
}

export interface ProviderLine {
  lineNumber: number;
  description: string;
  itemCode?: string | null;
  unitCode: string;
  quantityMicros: number;
  unitPriceCents: number;
  grossCents: number;
  discountCents: number;
  taxBaseCents: number;
  taxType: string;
  taxRateBp: number;
  taxCents: number;
  lineTotalCents: number;
}

export type { DianInvoiceTotals } from "./totals";

export interface ProviderReferredInvoice {
  invoiceId: string;
  cufe: string;
  reason?: string | null;
}

export interface IssueInvoiceInput {
  externalId: string;
  idempotencyKey?: string | null;
  documentType: "invoice" | "credit_note";
  issueDate: string;
  currency: "COP";
  issuer: ProviderParty;
  customer: ProviderParty;
  items: ProviderLine[];
  totals: DianInvoiceTotals;
  withholdingRates?: DianWithholdingRates;
  notes?: string | null;
  referred?: ProviderReferredInvoice | null;
}

export interface IssueCreditNoteInput
  extends Omit<IssueInvoiceInput, "documentType" | "referred"> {
  documentType: "credit_note";
  referred: ProviderReferredInvoice;
}

export type ProviderDocumentStatus = "submitted" | "accepted" | "rejected";

export interface ProviderIssueResult {
  providerDocumentId: string | null;
  prefix?: string | null;
  number?: number | null;
  cufe: string | null;
  status: ProviderDocumentStatus;
  rejectionReason?: string | null;
  sanitizedResponse: unknown;
}

export interface ProviderStatusInput {
  providerDocumentId?: string | null;
  externalId: string;
}

export interface ProviderStatusResult {
  providerDocumentId?: string | null;
  status: ProviderDocumentStatus | "not_found";
  prefix?: string | null;
  number?: number | null;
  cufe?: string | null;
  rejectionReason?: string | null;
  sanitizedResponse: unknown;
}

export interface ProviderFetchDocumentsInput {
  providerDocumentId: string;
  externalId?: string | null;
  documentType: DianDocumentType;
}

export interface ProviderDocuments {
  xml: Uint8Array;
  pdf: Uint8Array;
  cufe?: string | null;
}

export interface VerifyConnectionResult {
  ok: boolean;
  environment: DianEnvironment;
  providerAccountRef?: string | null;
  certificateExpiresAt?: string | null;
  message?: string | null;
  sanitizedResponse?: unknown;
}

export interface WebhookParseInput {
  rawBody: Uint8Array;
  headers: Headers;
  secret: string;
}

export interface WebhookParseResult {
  valid: boolean;
  eventId: string | null;
  eventType: string | null;
  routingKey?: string | null;
  providerAccountRef?: string | null;
  providerDocumentId?: string | null;
  externalId?: string | null;
  status?: ProviderDocumentStatus | null;
  cufe?: string | null;
  rejectionReason?: string | null;
  sanitizedPayload: unknown;
}

export interface DianProvider {
  readonly name: DianProviderName;
  verifyConnection(ctx: ProviderContext): Promise<VerifyConnectionResult>;
  issueInvoice(
    input: IssueInvoiceInput,
    ctx: ProviderContext,
  ): Promise<ProviderIssueResult>;
  issueCreditNote(
    input: IssueCreditNoteInput,
    ctx: ProviderContext,
  ): Promise<ProviderIssueResult>;
  getInvoiceStatus(
    input: ProviderStatusInput,
    ctx: ProviderContext,
  ): Promise<ProviderStatusResult>;
  fetchDocuments(
    input: ProviderFetchDocumentsInput,
    ctx: ProviderContext,
  ): Promise<ProviderDocuments>;
  parseWebhook(input: WebhookParseInput): Promise<WebhookParseResult>;
}

export class DianProviderError extends DianError {
  constructor(
    code: string,
    message?: string,
    options: DianErrorOptions = {},
  ) {
    super(code, message, options);
    this.name = "DianProviderError";
  }
}

export function isDianProviderError(err: unknown): err is DianProviderError {
  return err instanceof DianProviderError;
}
