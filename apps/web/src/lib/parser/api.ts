// ============================================================
// parser/api.ts — shared helpers for the parser route handlers.
//
// Centralizes fail-closed auth/module/flag gating, per-user rate
// limiting and mapping of domain error codes to stable HTTP statuses
// with localized copy (Api.parser.*).
// ============================================================

import { NextResponse } from "next/server";

import {
  ForbiddenError,
  UnauthorizedError,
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

import { parserGloballyEnabled } from "./gate";
import { EXPORT_MAX_DOCUMENTS, EXPORT_MAX_LINES, STORAGE_MAX_BYTES } from "./limits";

const t = getT("Api.parser");
const tGate = getT("Billing.gate");
const tModules = getT("Billing.modules");
const tAuth = getT("LibErrors.auth");

export const PARSER_MULTIPART_MAX_BYTES = STORAGE_MAX_BYTES + 1024 * 1024;

// ------------------------------------------------------------
// Auth + module + role + kill switch (fail-closed)
// ------------------------------------------------------------

/**
 * Every parser endpoint (except the secret-protected cron) resolves
 * context through here:
 *   1. session (401) + `parser` module entitlement, fail-closed,
 *   2. minimum account role (403),
 *   3. global `parser_enabled` DB flag kill switch (403 when off).
 */
export async function requireParserContext(
  minRole: AccountRole = "viewer",
): Promise<AccountContext> {
  let ctx: AccountContext;
  try {
    ctx = await requireModule("parser");
  } catch (err) {
    if (err instanceof UnauthorizedError) throw err;
    if (err instanceof ForbiddenError) throw err;
    // hasModule threw unexpectedly — fail CLOSED as module denied.
    throw new ForbiddenError(
      tGate("denied", { module: tModules("parser") }),
    );
  }
  if (!hasMinRole(ctx.role, minRole)) {
    throw new ForbiddenError(
      tAuth("requiresRole", { min: tAuth(`roleNames.${minRole}`) }),
    );
  }
  if (
    !(await parserGloballyEnabled({
      userId: ctx.userId,
      accountId: ctx.accountId,
    }))
  ) {
    throw new ForbiddenError(t("moduleDisabled"));
  }
  return ctx;
}

// ------------------------------------------------------------
// Rate limiting
// ------------------------------------------------------------

export function parserRateLimitPreset(bucket: string): RateLimitOptions {
  if (bucket.startsWith("upload")) return RATE_LIMITS.parserUpload;
  if (bucket.startsWith("export")) return RATE_LIMITS.parserExport;
  return RATE_LIMITS.parserAction;
}

/** Returns a 429 response when the per-user parser budget is spent. */
export function enforceParserRateLimit(
  bucket: string,
  userId: string,
): NextResponse | null {
  const limit = checkRateLimit(
    `parser:${bucket}:${userId}`,
    parserRateLimitPreset(bucket),
  );
  return limit.success ? null : rateLimitResponse(limit);
}

// ------------------------------------------------------------
// Error codes → HTTP status + localized message
// ------------------------------------------------------------

interface ErrorDefinition {
  status: number;
  key: string;
}

const ERROR_DEFINITIONS: Record<string, ErrorDefinition> = {
  invalid_form: { status: 400, key: "invalidForm" },
  missing_file: { status: 400, key: "missingFile" },
  empty_file: { status: 400, key: "emptyFile" },
  invalid_body: { status: 400, key: "invalidBody" },
  validation_failed: { status: 400, key: "validationFailed" },
  invalid_format: { status: 400, key: "invalidFormat" },
  invalid_filters: { status: 400, key: "invalidFilters" },
  export_too_large: { status: 400, key: "exportTooLarge" },
  invalid_id: { status: 400, key: "invalidId" },
  not_found: { status: 404, key: "notFound" },
  export_not_found: { status: 404, key: "exportNotFound" },
  invalid_status: { status: 409, key: "invalidStatus" },
  duplicate_cufe: { status: 409, key: "duplicateCufe" },
  conflict: { status: 409, key: "conflict" },
  too_large: { status: 413, key: "tooLarge" },
  unsupported_type: { status: 415, key: "unsupportedType" },
  xml_unsafe: { status: 422, key: "xmlUnsafe" },
  parser_cap_reached: { status: 429, key: "capReached" },
  save_failed: { status: 500, key: "saveFailed" },
  delete_failed: { status: 500, key: "deleteFailed" },
  load_failed: { status: 500, key: "loadFailed" },
  query_failed: { status: 500, key: "loadFailed" },
  storage_error: { status: 500, key: "storageFailed" },
  export_failed: { status: 500, key: "exportFailed" },
};

export function parserErrorStatus(code: string): number {
  return ERROR_DEFINITIONS[code]?.status ?? 500;
}

export function parserErrorResponse(code: string): NextResponse {
  const definition = ERROR_DEFINITIONS[code];
  if (!definition) {
    return NextResponse.json(
      { error: t("saveFailed"), code: "save_failed" },
      { status: 500 },
    );
  }
  const values =
    code === "export_too_large"
      ? { maxDocs: EXPORT_MAX_DOCUMENTS, maxLines: EXPORT_MAX_LINES }
      : undefined;
  return NextResponse.json(
    { error: t(definition.key, values), code },
    { status: definition.status },
  );
}

// ------------------------------------------------------------
// Request parsing helpers
// ------------------------------------------------------------

export type ParseResult<T> = { ok: true; value: T } | { ok: false };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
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

export interface UploadedFileLike {
  name: string;
  type: string;
  size: number;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

export function isUploadedFileLike(value: unknown): value is UploadedFileLike {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.name === "string" &&
    typeof candidate.type === "string" &&
    typeof candidate.size === "number" &&
    typeof candidate.arrayBuffer === "function"
  );
}

export function isValidDateOnly(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function validationErrorResponse(): NextResponse {
  return parserErrorResponse("validation_failed");
}

export function invalidBodyResponse(): NextResponse {
  return parserErrorResponse("invalid_body");
}

export function notFoundResponse(): NextResponse {
  return parserErrorResponse("not_found");
}
