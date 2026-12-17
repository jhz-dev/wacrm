// ============================================================
// dian/api.ts — shared helpers for DIAN API routes.
//
// Fail-closed gate: session + `dian` module entitlement + minimum
// role + global dian_enabled DB flag kill switch. Errors map to stable HTTP
// statuses with localized copy under Api.dian.*
// ============================================================

import { NextResponse } from "next/server";

import {
  ForbiddenError,
  UnauthorizedError,
  toErrorResponse,
  type AccountContext,
} from "@/lib/auth/account";
import { hasMinRole, type AccountRole } from "@/lib/auth/roles";
import { requireModule } from "@/lib/billing/require-module";
import { getT } from "@/lib/i18n/translate";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
  type RateLimitOptions,
} from "@/lib/rate-limit";

import { dianGloballyEnabled } from "./gate";
import { DianError } from "./types";

const t = getT("Api.dian");
const tGate = getT("Billing.gate");
const tModules = getT("Billing.modules");
const tAuth = getT("LibErrors.auth");

export type DianRateLimitBucket = "read" | "write" | "issue";

export async function requireDianContext(
  minRole: AccountRole = "viewer",
): Promise<AccountContext> {
  let ctx: AccountContext;
  try {
    ctx = await requireModule("dian");
  } catch (err) {
    if (err instanceof UnauthorizedError) throw err;
    if (err instanceof ForbiddenError) throw err;
    throw new ForbiddenError(
      tGate("denied", { module: tModules("dian") }),
    );
  }
  if (!hasMinRole(ctx.role, minRole)) {
    throw new ForbiddenError(
      tAuth("requiresRole", { min: tAuth(`roleNames.${minRole}`) }),
    );
  }
  if (
    !(await dianGloballyEnabled({
      userId: ctx.userId,
      accountId: ctx.accountId,
    }))
  ) {
    throw new ForbiddenError(t("moduleDisabled"));
  }
  return ctx;
}

export function dianRateLimitPreset(bucket: DianRateLimitBucket): RateLimitOptions {
  switch (bucket) {
    case "read":
      return RATE_LIMITS.dianRead;
    case "issue":
      return RATE_LIMITS.dianIssue;
    case "write":
    default:
      return RATE_LIMITS.dianWrite;
  }
}

export function enforceDianRateLimit(
  bucket: DianRateLimitBucket,
  key: string,
): NextResponse | null {
  const limit = checkRateLimit(
    `dian:${bucket}:${key}`,
    dianRateLimitPreset(bucket),
  );
  return limit.success ? null : rateLimitResponse(limit);
}

interface ErrorDefinition {
  status: number;
  key: string;
}

const ERROR_DEFINITIONS: Record<string, ErrorDefinition> = {
  invalid_body: { status: 400, key: "invalidBody" },
  invalid_config: { status: 400, key: "invalidConfig" },
  invalid_secret: { status: 400, key: "invalidSecret" },
  invalid_provider: { status: 400, key: "invalidProvider" },
  invalid_environment: { status: 400, key: "invalidEnvironment" },
  invalid_doc_type: { status: 400, key: "invalidDocType" },
  invalid_doc_number: { status: 400, key: "invalidDocNumber" },
  invalid_nit: { status: 400, key: "invalidNit" },
  invalid_dv: { status: 400, key: "invalidDv" },
  invalid_email: { status: 400, key: "invalidEmail" },
  invalid_municipality: { status: 400, key: "invalidMunicipality" },
  invalid_prefix: { status: 400, key: "invalidPrefix" },
  prefix_missing: { status: 400, key: "prefixMissing" },
  invalid_range: { status: 400, key: "invalidRange" },
  invalid_date: { status: 400, key: "invalidDate" },
  invalid_country: { status: 400, key: "invalidCountry" },
  invalid_contact_profile: { status: 400, key: "invalidContactProfile" },
  invalid_certificate: { status: 400, key: "invalidCertificate" },
  invalid_certificate_type: { status: 415, key: "invalidCertificateType" },
  invalid_idempotency_key: { status: 400, key: "invalidIdempotencyKey" },
  invalid_description: { status: 400, key: "invalidItem" },
  invalid_item_code: { status: 400, key: "invalidItem" },
  invalid_unit_code: { status: 400, key: "invalidItem" },
  invalid_quantity: { status: 400, key: "invalidItem" },
  invalid_amount: { status: 400, key: "invalidItem" },
  invalid_discount: { status: 400, key: "invalidItem" },
  invalid_tax_type: { status: 400, key: "invalidTaxType" },
  invalid_tax_rate: { status: 400, key: "invalidTaxRate" },
  negative_total: { status: 400, key: "invalidTotals" },
  amount_overflow: { status: 400, key: "invalidTotals" },
  items_required: { status: 400, key: "itemsRequired" },
  too_many_items: { status: 400, key: "tooManyItems" },
  notes_too_long: { status: 400, key: "notesTooLong" },
  currency_unsupported: { status: 400, key: "currencyUnsupported" },
  invalid_source: { status: 400, key: "invalidSource" },
  invalid_document_type: { status: 400, key: "invalidDocumentType" },
  unsupported_document_type: { status: 400, key: "invalidDocumentType" },
  confirmation_required: { status: 400, key: "confirmationRequired" },
  credit_note_reason_required: {
    status: 400,
    key: "creditNoteReasonRequired",
  },
  credit_note_reason_too_long: {
    status: 400,
    key: "creditNoteReasonTooLong",
  },
  invalid_channel: { status: 400, key: "invalidChannel" },
  invalid_filters: { status: 400, key: "invalidFilters" },
  invalid_id: { status: 400, key: "invalidId" },
  invalid_kind: { status: 400, key: "invalidKind" },
  invalid_actor: { status: 400, key: "invalidBody" },
  certificate_too_large: { status: 413, key: "certificateTooLarge" },
  too_large: { status: 413, key: "tooLarge" },
  payload_too_large: { status: 413, key: "tooLarge" },
  not_found: { status: 404, key: "notFound" },
  invoice_not_found: { status: 404, key: "invoiceNotFound" },
  contact_not_found: { status: 404, key: "contactNotFound" },
  profile_not_found: { status: 404, key: "profileNotFound" },
  config_not_found: { status: 404, key: "configNotFound" },
  admin_required: { status: 403, key: "adminRequired" },
  module_disabled: { status: 403, key: "moduleDisabled" },
  invalid_status: { status: 409, key: "invalidStatus" },
  invoice_not_draft: { status: 409, key: "invoiceNotDraft" },
  config_not_ready: { status: 409, key: "configNotReady" },
  config_incomplete: { status: 409, key: "configIncomplete" },
  environment_prod_required: { status: 409, key: "environmentProdRequired" },
  environment_prod_requires_ready: { status: 409, key: "environmentProdRequiresReady" },
  certificate_missing: { status: 409, key: "certificateMissing" },
  certificate_expired: { status: 409, key: "certificateExpired" },
  provider_not_verified: { status: 409, key: "providerNotVerified" },
  test_set_required: { status: 409, key: "testSetRequired" },
  contact_profile_incomplete: { status: 409, key: "contactProfileIncomplete" },
  total_mismatch: { status: 409, key: "invalidTotals" },
  invalid_total: { status: 409, key: "invalidTotals" },
  invalid_totals: { status: 409, key: "invalidTotals" },
  retry_not_allowed: { status: 409, key: "retryNotAllowed" },
  submission_uncertain_requires_reconcile: {
    status: 409,
    key: "submissionUncertainRequiresReconcile",
  },
  provider_not_supported: { status: 409, key: "providerNotSupported" },
  not_configured: { status: 409, key: "providerNotConfigured" },
  provider_not_configured: { status: 409, key: "providerNotConfigured" },
  credit_note_requires_accepted_invoice: {
    status: 409,
    key: "creditNoteRequiresAcceptedInvoice",
  },
  credit_note_exceeds_original: {
    status: 409,
    key: "creditNoteExceedsOriginal",
  },
  not_ready: { status: 409, key: "notReady" },
  email_not_configured: { status: 409, key: "emailNotConfigured" },
  outside_window: { status: 409, key: "outsideWindow" },
  whatsapp_not_configured: { status: 409, key: "whatsappNotConfigured" },
  invalid_cufe: { status: 409, key: "invalidCufe" },
  missing_cufe: { status: 409, key: "invalidCufe" },
  storage_error: { status: 500, key: "storageFailed" },
  invoice_read_failed: { status: 500, key: "requestFailed" },
  invoice_create_failed: { status: 500, key: "requestFailed" },
  invoice_update_failed: { status: 500, key: "requestFailed" },
  confirm_failed: { status: 500, key: "requestFailed" },
  config_read_failed: { status: 500, key: "requestFailed" },
  config_write_failed: { status: 500, key: "requestFailed" },
  profile_read_failed: { status: 500, key: "requestFailed" },
  profile_write_failed: { status: 500, key: "requestFailed" },
  profile_delete_failed: { status: 500, key: "requestFailed" },
  outbox_read_failed: { status: 500, key: "requestFailed" },
  outbox_write_failed: { status: 500, key: "requestFailed" },
};

export function dianErrorStatus(code: string): number {
  return ERROR_DEFINITIONS[code]?.status ?? 500;
}

export function dianErrorResponse(err: unknown): NextResponse {
  if (err instanceof DianError) {
    const definition = ERROR_DEFINITIONS[err.code];
    const status = err.httpStatus ?? definition?.status ?? 500;
    const key = definition?.key ?? "requestFailed";
    const payload: Record<string, unknown> = {
      error: t(key),
      code: err.code,
    };
    if (err.issues && err.issues.length > 0) {
      payload.issues = err.issues.map((issue) => ({
        code: issue.code,
        field: issue.field ?? null,
        severity: issue.severity,
      }));
    }
    return NextResponse.json(payload, { status });
  }
  return toErrorResponse(err);
}

export function dianCodeResponse(
  code: string,
  options: { messageKey?: string; status?: number; extra?: Record<string, unknown> } = {},
): NextResponse {
  const definition = ERROR_DEFINITIONS[code];
  const status = options.status ?? definition?.status ?? 500;
  const key = options.messageKey ?? definition?.key ?? "requestFailed";
  return NextResponse.json(
    { error: t(key), code, ...(options.extra ?? {}) },
    { status },
  );
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false };

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function parseJsonBody(
  request: Request,
  options: { allowEmpty?: boolean } = {},
): Promise<ParseResult<Record<string, unknown>>> {
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return { ok: false };
  }
  if (raw.trim() === "") {
    return options.allowEmpty ? { ok: true, value: {} } : { ok: false };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return { ok: false };
    return { ok: true, value: parsed };
  } catch {
    return { ok: false };
  }
}
