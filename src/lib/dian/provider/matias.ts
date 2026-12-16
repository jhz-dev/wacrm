// ============================================================
// dian/provider/matias.ts — MATIAS API adapter (LOPEZSOFT SAS).
//
// Skeleton with injectable fetch, configurable base URLs/endpoints and
// timeout. Exact endpoint paths/headers/response fields must be
// confirmed against the MATIAS technical annex / sandbox PoC; all
// provider-specific mapping is encapsulated in this file.
//
// Security:
//  - Never logs tokens, secrets, certificates, request bodies or raw
//    provider responses.
//  - Error messages are sanitized/redacted before leaving the adapter.
//  - `external_id` = invoice id (idempotency across retries).
//  - Webhook HMAC-SHA256 is verified over raw bytes with timing-safe
//    comparison.
// ============================================================

import { createHmac, timingSafeEqual } from "node:crypto";

import {
  decodeBase64Bytes,
  sanitizeProviderError,
  sanitizeProviderPayload,
} from "../credentials";
import {
  dianRequestTimeoutMs,
  PDF_MAX_BYTES,
  XML_MAX_BYTES,
} from "../limits";
import {
  DianProviderError,
  type DianProvider,
  type IssueCreditNoteInput,
  type IssueInvoiceInput,
  type ProviderContext,
  type ProviderDocuments,
  type ProviderFetchDocumentsInput,
  type ProviderIssueResult,
  type ProviderLine,
  type ProviderParty,
  type ProviderStatusInput,
  type ProviderStatusResult,
  type VerifyConnectionResult,
  type WebhookParseInput,
  type WebhookParseResult,
} from "./types";

export const MATIAS_WEBHOOK_SIGNATURE_HEADER = "x-matias-signature";
export const MATIAS_WEBHOOK_EVENT_ID_HEADER = "x-matias-event-id";

export interface MatiasEndpointPaths {
  verify: string;
  issueInvoice: string;
  issueCreditNote: string;
  status: string;
  documents: string;
}

export const MATIAS_DEFAULT_ENDPOINTS: MatiasEndpointPaths = {
  verify: "/v1/account/verify",
  issueInvoice: "/v1/documents/invoice",
  issueCreditNote: "/v1/documents/credit-note",
  status: "/v1/documents/status",
  documents: "/v1/documents/files",
};

export type MatiasFetch = (
  url: string,
  init?: RequestInit,
) => Promise<Response>;

export interface MatiasProviderOptions {
  fetch?: MatiasFetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  endpoints?: Partial<MatiasEndpointPaths>;
  baseUrl?: string;
  testBaseUrl?: string;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function pickObject(value: unknown): Record<string, unknown> {
  const root = asObject(value);
  const nested = root.data;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    return { ...root, ...asObject(nested) };
  }
  return root;
}

function firstString(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return null;
}

function firstNumber(
  obj: Record<string, unknown>,
  keys: readonly string[],
): number | null {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "number" && Number.isSafeInteger(value)) {
      return value;
    }
    if (typeof value === "string" && /^\d+$/.test(value.trim())) {
      const parsed = Number(value.trim());
      if (Number.isSafeInteger(parsed)) return parsed;
    }
  }
  return null;
}

function mapStatus(raw: string | null): "submitted" | "accepted" | "rejected" {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (
    normalized === "accepted" ||
    normalized === "approved" ||
    normalized === "aprobada" ||
    normalized === "aceptada"
  ) {
    return "accepted";
  }
  if (
    normalized === "rejected" ||
    normalized === "rechazada" ||
    normalized === "rechazado"
  ) {
    return "rejected";
  }
  return "submitted";
}

function mapParty(party: ProviderParty): Record<string, unknown> {
  return {
    legal_name: party.legalName,
    trade_name: party.tradeName ?? null,
    organization_type: party.organizationType ?? null,
    document_type: party.documentType,
    document_number: party.documentNumber,
    dv: party.dv ?? null,
    tax_level_code: party.taxLevelCode ?? null,
    tax_responsibilities: party.taxResponsibilities ?? [],
    municipality_code: party.municipalityCode ?? null,
    municipality_name: party.municipalityName ?? null,
    department_name: party.departmentName ?? null,
    address: party.address ?? null,
    email: party.email ?? null,
    phone: party.phone ?? null,
  };
}

function mapLine(line: ProviderLine): Record<string, unknown> {
  return {
    line_number: line.lineNumber,
    description: line.description,
    item_code: line.itemCode ?? null,
    unit_code: line.unitCode,
    quantity_micros: line.quantityMicros,
    unit_price_cents: line.unitPriceCents,
    gross_cents: line.grossCents,
    discount_cents: line.discountCents,
    tax_base_cents: line.taxBaseCents,
    tax_type: line.taxType,
    tax_rate_bp: line.taxRateBp,
    tax_cents: line.taxCents,
    line_total_cents: line.lineTotalCents,
  };
}

function mapIssueBody(
  input: IssueInvoiceInput | IssueCreditNoteInput,
  ctx: ProviderContext,
): Record<string, unknown> {
  return {
    external_id: input.externalId,
    idempotency_key: input.idempotencyKey ?? input.externalId,
    document_type: input.documentType,
    issue_date: input.issueDate,
    currency: input.currency,
    provider_account_ref: ctx.providerAccountRef,
    software_id: ctx.softwareId ?? null,
    issuer: mapParty(input.issuer),
    customer: mapParty(input.customer),
    items: input.items.map(mapLine),
    totals: {
      subtotal_cents: input.totals.subtotalCents,
      discounts_cents: input.totals.discountsCents,
      iva_cents: input.totals.ivaCents,
      inc_cents: input.totals.incCents,
      ica_cents: input.totals.icaCents,
      tax_total_cents: input.totals.taxTotalCents,
      withholding_income_cents: input.totals.withholdingIncomeCents,
      withholding_iva_cents: input.totals.withholdingIvaCents,
      withholding_ica_cents: input.totals.withholdingIcaCents,
      withholding_total_cents: input.totals.withholdingTotalCents,
      total_cents: input.totals.totalCents,
    },
    withholding_rates: input.withholdingRates ?? {},
    notes: input.notes ?? null,
    referred: input.referred
      ? {
          invoice_id: input.referred.invoiceId,
          cufe: input.referred.cufe,
          reason: input.referred.reason ?? null,
        }
      : null,
  };
}

function extractErrorMessage(body: unknown, fallback: string): string {
  const obj = pickObject(body);
  const message = firstString(obj, [
    "message",
    "error_message",
    "error",
    "detail",
    "motivo",
  ]);
  if (message) return message;
  const errorObj = asObject(obj.error);
  const nested = firstString(errorObj, ["message", "code", "detail"]);
  return nested ?? fallback;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function isAmbiguousStatus(status: number): boolean {
  return status >= 500;
}

export class MatiasDianProvider implements DianProvider {
  readonly name = "matias" as const;
  private readonly fetchImpl: MatiasFetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly endpoints: MatiasEndpointPaths;
  private readonly baseUrlOverride: string | undefined;
  private readonly testBaseUrlOverride: string | undefined;

  constructor(options: MatiasProviderOptions = {}) {
    this.fetchImpl =
      options.fetch ?? ((url, init) => fetch(url, init));
    this.env = options.env ?? process.env;
    this.timeoutMs =
      options.timeoutMs ?? dianRequestTimeoutMs(this.env);
    this.endpoints = {
      ...MATIAS_DEFAULT_ENDPOINTS,
      ...(options.endpoints ?? {}),
    };
    this.baseUrlOverride = options.baseUrl;
    this.testBaseUrlOverride = options.testBaseUrl;
  }

  private baseUrl(environment: ProviderContext["environment"]): string {
    const raw =
      environment === "prod"
        ? this.baseUrlOverride ?? this.env.MATIAS_API_BASE_URL
        : this.testBaseUrlOverride ?? this.env.MATIAS_API_TEST_BASE_URL;
    const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
    if (!trimmed) {
      throw new DianProviderError(
        "not_configured",
        "MATIAS API base URL is not configured",
      );
    }
    return trimmed;
  }

  private secrets(ctx: ProviderContext): (string | null | undefined)[] {
    return [
      ctx.providerToken,
      ctx.webhookSecret,
      ctx.softwarePin,
      ctx.certificateBase64,
      ctx.certificatePassword,
    ];
  }

  private headers(ctx: ProviderContext): Record<string, string> {
    if (!ctx.providerToken || !ctx.providerToken.trim()) {
      throw new DianProviderError(
        "not_configured",
        "MATIAS provider token is missing",
      );
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${ctx.providerToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (ctx.providerAccountRef) {
      headers["X-Matias-Account-Ref"] = ctx.providerAccountRef;
    }
    if (ctx.softwareId) {
      headers["X-Matias-Software-Id"] = ctx.softwareId;
    }
    if (ctx.companyUuid) {
      headers["X-Matias-Company-UUID"] = ctx.companyUuid;
    }
    return headers;
  }

  private async requestJson(
    path: string,
    body: Record<string, unknown>,
    ctx: ProviderContext,
    options: { submission?: boolean } = {},
  ): Promise<{ status: number; body: unknown; sanitized: unknown }> {
    const url = `${this.baseUrl(ctx.environment)}${path}`;
    const requestHeaders = this.headers(ctx);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      const name =
        error && typeof error === "object" && "name" in error
          ? String((error as { name?: unknown }).name)
          : "";
      if (name === "AbortError" || controller.signal.aborted) {
        throw new DianProviderError("timeout", "MATIAS request timed out", {
          transient: true,
          ambiguous: options.submission === true,
        });
      }
      throw new DianProviderError(
        "network_error",
        sanitizeProviderError(error, this.secrets(ctx)),
        {
          transient: true,
          ambiguous: options.submission === true,
        },
      );
    } finally {
      clearTimeout(timer);
    }

    let rawText = "";
    try {
      rawText = await response.text();
    } catch {
      rawText = "";
    }
    let parsed: unknown = null;
    if (rawText.trim().length > 0) {
      try {
        parsed = JSON.parse(rawText) as unknown;
      } catch {
        parsed = null;
      }
    }
    const sanitized = sanitizeProviderPayload(parsed ?? {}, this.secrets(ctx));

    if (!response.ok) {
      const rawMessage = extractErrorMessage(
        parsed,
        rawText.slice(0, 200) || `HTTP ${response.status}`,
      );
      const message = sanitizeProviderError(rawMessage, this.secrets(ctx));
      const code =
        response.status === 400 || response.status === 409 || response.status === 422
          ? "validation_error"
          : response.status === 401
            ? "unauthorized"
            : response.status === 403
              ? "forbidden"
              : response.status === 404
                ? "not_found"
                : response.status === 429
                  ? "rate_limited"
                  : response.status >= 500
                    ? "server_error"
                    : "api_error";
      throw new DianProviderError(
        code,
        `MATIAS API error (${response.status}): ${message}`,
        {
          transient: isRetryableStatus(response.status),
          ambiguous:
            options.submission === true && isAmbiguousStatus(response.status),
          httpStatus: response.status,
        },
      );
    }
    if (parsed === null && rawText.trim().length > 0) {
      throw new DianProviderError(
        "invalid_response",
        "MATIAS API returned a non-JSON response",
        { transient: true },
      );
    }
    return { status: response.status, body: parsed, sanitized };
  }

  async verifyConnection(
    ctx: ProviderContext,
  ): Promise<VerifyConnectionResult> {
    try {
      const body: Record<string, unknown> = {
        environment: ctx.environment,
        provider_account_ref: ctx.providerAccountRef,
        software_id: ctx.softwareId ?? null,
        company_uuid: ctx.companyUuid ?? null,
      };
      const { body: responseBody, sanitized } = await this.requestJson(
        this.endpoints.verify,
        body,
        ctx,
      );
      const obj = pickObject(responseBody);
      const ok = obj.ok === false || obj.success === false ? false : true;
      return {
        ok,
        environment: ctx.environment,
        providerAccountRef:
          firstString(obj, [
            "provider_account_ref",
            "account_ref",
            "client_uuid",
            "company_uuid",
          ]) ?? ctx.providerAccountRef,
        certificateExpiresAt: firstString(obj, [
          "certificate_expires_at",
          "cert_expires_at",
        ]),
        message: ok
          ? null
          : sanitizeProviderError(
              extractErrorMessage(responseBody, "Connection rejected"),
              this.secrets(ctx),
            ),
        sanitizedResponse: sanitized,
      };
    } catch (error) {
      if (error instanceof DianProviderError) {
        return {
          ok: false,
          environment: ctx.environment,
          message: sanitizeProviderError(error, this.secrets(ctx)),
        };
      }
      return {
        ok: false,
        environment: ctx.environment,
        message: "Connection failed",
      };
    }
  }

  private mapIssueResult(
    responseBody: unknown,
    sanitized: unknown,
  ): ProviderIssueResult {
    const obj = pickObject(responseBody);
    const status = mapStatus(
      firstString(obj, ["status", "estado", "state"]),
    );
    const cufe = firstString(obj, ["cufe", "cufe_id"]);
    const rejectionReason =
      status === "rejected"
        ? firstString(obj, [
            "rejection_reason",
            "reason",
            "motivo",
            "error_message",
            "message",
          ])
        : null;
    return {
      providerDocumentId: firstString(obj, [
        "provider_document_id",
        "document_id",
        "id",
        "uuid",
      ]),
      prefix: firstString(obj, ["prefix", "serie", "prefijo"]),
      number: firstNumber(obj, ["number", "consecutive", "numero", "consecutivo"]),
      cufe,
      status,
      rejectionReason,
      sanitizedResponse: sanitized,
    };
  }

  private async issueDocument(
    input: IssueInvoiceInput | IssueCreditNoteInput,
    ctx: ProviderContext,
    endpoint: string,
  ): Promise<ProviderIssueResult> {
    const { body, sanitized } = await this.requestJson(
      endpoint,
      mapIssueBody(input, ctx),
      ctx,
      { submission: true },
    );
    const obj = pickObject(body);
    if (obj.ok === false || obj.success === false) {
      const message = sanitizeProviderError(
        extractErrorMessage(body, "Provider rejected the request"),
        this.secrets(ctx),
      );
      throw new DianProviderError("validation_error", message, {
        httpStatus: 422,
      });
    }
    return this.mapIssueResult(body, sanitized);
  }

  async issueInvoice(
    input: IssueInvoiceInput,
    ctx: ProviderContext,
  ): Promise<ProviderIssueResult> {
    return this.issueDocument(input, ctx, this.endpoints.issueInvoice);
  }

  async issueCreditNote(
    input: IssueCreditNoteInput,
    ctx: ProviderContext,
  ): Promise<ProviderIssueResult> {
    return this.issueDocument(input, ctx, this.endpoints.issueCreditNote);
  }

  async getInvoiceStatus(
    input: ProviderStatusInput,
    ctx: ProviderContext,
  ): Promise<ProviderStatusResult> {
    try {
      const { body, sanitized } = await this.requestJson(
        this.endpoints.status,
        {
          provider_document_id: input.providerDocumentId ?? null,
          external_id: input.externalId,
        },
        ctx,
      );
      const obj = pickObject(body);
      const rawStatus = firstString(obj, ["status", "estado", "state"]);
      const mapped =
        rawStatus && rawStatus.trim().toLowerCase() === "not_found"
          ? "not_found"
          : mapStatus(rawStatus);
      return {
        providerDocumentId:
          firstString(obj, [
            "provider_document_id",
            "document_id",
            "id",
            "uuid",
          ]) ?? input.providerDocumentId ?? null,
        status: mapped,
        prefix: firstString(obj, ["prefix", "serie", "prefijo"]),
        number: firstNumber(obj, [
          "number",
          "consecutive",
          "numero",
          "consecutivo",
        ]),
        cufe: firstString(obj, ["cufe", "cufe_id"]),
        rejectionReason:
          mapped === "rejected"
            ? firstString(obj, [
                "rejection_reason",
                "reason",
                "motivo",
                "error_message",
                "message",
              ])
            : null,
        sanitizedResponse: sanitized,
      };
    } catch (error) {
      if (error instanceof DianProviderError && error.code === "not_found") {
        return {
          providerDocumentId: input.providerDocumentId ?? null,
          status: "not_found",
          sanitizedResponse: {},
        };
      }
      throw error;
    }
  }

  async fetchDocuments(
    input: ProviderFetchDocumentsInput,
    ctx: ProviderContext,
  ): Promise<ProviderDocuments> {
    const { body, sanitized } = await this.requestJson(
      this.endpoints.documents,
      {
        provider_document_id: input.providerDocumentId,
        external_id: input.externalId ?? null,
        document_type: input.documentType,
      },
      ctx,
    );
    const obj = pickObject(body);
    const xmlRaw = firstString(obj, ["xml_base64", "xml"]);
    const pdfRaw = firstString(obj, ["pdf_base64", "pdf"]);
    const xml = xmlRaw ? decodeBase64Bytes(xmlRaw) : null;
    const pdf = pdfRaw ? decodeBase64Bytes(pdfRaw) : null;
    if (!xml || !pdf) {
      throw new DianProviderError(
        "invalid_response",
        "MATIAS document response is missing XML/PDF",
        { transient: true },
      );
    }
    if (xml.byteLength > XML_MAX_BYTES || pdf.byteLength > PDF_MAX_BYTES) {
      throw new DianProviderError("too_large", "Provider document exceeds size limit");
    }
    const cufe = firstString(obj, ["cufe", "cufe_id"]);
    void sanitized;
    return { xml, pdf, cufe };
  }

  async parseWebhook(input: WebhookParseInput): Promise<WebhookParseResult> {
    const invalid: WebhookParseResult = {
      valid: false,
      eventId: null,
      eventType: null,
      sanitizedPayload: {},
    };
    if (!input.secret || input.secret.length === 0) return invalid;
    const header =
      input.headers.get(MATIAS_WEBHOOK_SIGNATURE_HEADER) ??
      input.headers.get("x-signature");
    if (!header) return invalid;
    const provided = header.trim().replace(/^sha256=/i, "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(provided)) return invalid;
    const expected = createHmac("sha256", input.secret)
      .update(Buffer.from(input.rawBody))
      .digest("hex");
    const providedBuf = Buffer.from(provided, "hex");
    const expectedBuf = Buffer.from(expected, "hex");
    if (
      providedBuf.length !== expectedBuf.length ||
      !timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return invalid;
    }

    let parsed: unknown;
    try {
      const text = new TextDecoder().decode(input.rawBody);
      parsed = JSON.parse(text) as unknown;
    } catch {
      return invalid;
    }
    const obj = asObject(parsed);
    const nested = obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)
      ? asObject(obj.data)
      : obj;
    const merged = { ...obj, ...nested };
    const eventId =
      firstString(merged, ["event_id", "eventId", "id"]) ??
      input.headers.get(MATIAS_WEBHOOK_EVENT_ID_HEADER);
    const eventType = firstString(merged, [
      "event_type",
      "eventType",
      "type",
    ]);
    const statusRaw = firstString(merged, ["status", "estado", "state"]);
    const sanitizedPayload = sanitizeProviderPayload(parsed, [input.secret]);
    return {
      valid: true,
      eventId,
      eventType,
      routingKey: firstString(merged, ["routing_key", "routingKey", "subaccount"]),
      providerAccountRef: firstString(merged, [
        "provider_account_ref",
        "client_uuid",
        "company_uuid",
        "subaccount",
      ]),
      providerDocumentId: firstString(merged, [
        "provider_document_id",
        "document_id",
      ]),
      externalId: firstString(merged, ["external_id", "externalId", "invoice_id"]),
      status: statusRaw ? mapStatus(statusRaw) : null,
      cufe: firstString(merged, ["cufe", "cufe_id"]),
      rejectionReason:
        firstString(merged, [
          "rejection_reason",
          "reason",
          "motivo",
        ]) ?? null,
      sanitizedPayload,
    };
  }
}
