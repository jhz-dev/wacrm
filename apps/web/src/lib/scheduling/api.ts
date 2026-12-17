// ============================================================
// scheduling/api.ts — server-side helpers shared by the dashboard
// scheduling route handlers.
//
// Keeps the route files thin: session + module + kill-switch gating,
// per-user rate limiting, JSON body/field validation and mapping of
// domain error codes to stable HTTP statuses + localized copy.
// ============================================================

import { NextResponse } from "next/server";

import { ForbiddenError, type AccountContext } from "@/lib/auth/account";
import { hasMinRole, type AccountRole } from "@/lib/auth/roles";
import { isUuid } from "@/lib/api/v1/pagination";
import { requireModule } from "@/lib/billing/require-module";
import { getT, type Translate } from "@/lib/i18n/translate";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

import { schedulingGloballyEnabled } from "./gate";
import type {
  AvailabilityErrorCode,
  BookingErrorCode,
  SchedulingAvailabilityRuleInput,
  SchedulingServiceInput,
  SchedulingServicePatch,
  SchedulingSettingsInput,
  SchedulingStaffInput,
  SchedulingStaffPatch,
  SchedulingTimeOffInput,
  TimeOffKind,
} from "./types";

const tGate = getT("Billing.gate");
const tModules = getT("Billing.modules");
const tAuth = getT("LibErrors.auth");

// ------------------------------------------------------------
// Auth + module + flag + role gate (fail-closed)
// ------------------------------------------------------------
export async function requireSchedulingContext(
  minRole: AccountRole = "viewer",
): Promise<AccountContext> {
  const ctx = await requireModule("scheduling");
  if (!hasMinRole(ctx.role, minRole)) {
    throw new ForbiddenError(
      tAuth("requiresRole", { min: tAuth(`roleNames.${minRole}`) }),
    );
  }
  if (
    !(await schedulingGloballyEnabled({
      userId: ctx.userId,
      accountId: ctx.accountId,
    }))
  ) {
    throw new ForbiddenError(
      tGate("denied", { module: tModules("scheduling") }),
    );
  }
  return ctx;
}

/** Returns a 429 response when the per-user scheduling budget is spent. */
export function enforceSchedulingRateLimit(
  bucket: string,
  userId: string,
): NextResponse | null {
  const limit = checkRateLimit(
    `scheduling:${bucket}:${userId}`,
    RATE_LIMITS.schedulingAction,
  );
  return limit.success ? null : rateLimitResponse(limit);
}

// ------------------------------------------------------------
// Error codes → HTTP status + localized message
// ------------------------------------------------------------
export type SchedulingApiErrorCode =
  | BookingErrorCode
  | AvailabilityErrorCode
  | "rule_not_found"
  | "time_off_not_found";

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set([
  "service_not_found",
  "service_inactive",
  "staff_not_found",
  "staff_not_assigned",
  "contact_not_found",
  "conversation_not_found",
  "invalid_source",
  "invalid_actor",
  "invalid_slot",
  "invalid_notes",
  "invalid_reason",
  "classes_not_supported",
  "deposit_unavailable",
  "deposit_link_failed",
  "calendar_unavailable",
  "outside_availability",
  "time_off",
  "min_notice",
  "max_future",
  "slot_taken",
  "hold_not_found",
  "hold_expired",
  "hold_mismatch",
  "not_found",
  "invalid_status",
  "policy_window",
  "idempotency_conflict",
  "conflict",
  "invalid_request",
  "no_staff",
  "invalid_range",
  "date_in_past",
  "range_too_long",
  "query_failed",
  "rule_not_found",
  "time_off_not_found",
]);

const NOT_FOUND_CODES: ReadonlySet<string> = new Set([
  "service_not_found",
  "staff_not_found",
  "contact_not_found",
  "conversation_not_found",
  "hold_not_found",
  "not_found",
  "no_staff",
  "rule_not_found",
  "time_off_not_found",
]);

const CONFLICT_CODES: ReadonlySet<string> = new Set([
  "slot_taken",
  "hold_expired",
  "hold_mismatch",
  "idempotency_conflict",
  "policy_window",
  "invalid_status",
  "deposit_link_failed",
  "conflict",
]);

export function schedulingErrorStatus(code: string): number {
  if (NOT_FOUND_CODES.has(code)) return 404;
  if (CONFLICT_CODES.has(code)) return 409;
  if (code === "calendar_unavailable") return 503;
  if (code === "query_failed") return 500;
  return 400;
}

export function schedulingErrorBody(
  t: Translate,
  code: string,
): { error: string; code: string } {
  const key = KNOWN_ERROR_CODES.has(code) ? code : "conflict";
  return { error: t(`errors.${key}`), code: key };
}

export function schedulingErrorResponse(
  t: Translate,
  code: string,
): NextResponse {
  return NextResponse.json(schedulingErrorBody(t, code), {
    status: schedulingErrorStatus(code),
  });
}

export function validationErrorResponse(t: Translate): NextResponse {
  return NextResponse.json({ error: t("validationFailed") }, { status: 400 });
}

export function invalidBodyResponse(t: Translate): NextResponse {
  return NextResponse.json({ error: t("invalidBody") }, { status: 400 });
}

export function notFoundResponse(t: Translate): NextResponse {
  return NextResponse.json({ error: t("notFound") }, { status: 404 });
}

// ------------------------------------------------------------
// Request parsing helpers
// ------------------------------------------------------------
export type ParseResult<T> = { ok: true; value: T } | { ok: false };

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
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

/** Reads the first present (not undefined) alias from a JSON body. */
export function field(
  body: Record<string, unknown>,
  ...names: string[]
): unknown {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(body, name) && body[name] !== undefined) {
      return body[name];
    }
  }
  return undefined;
}

function hasAny(body: Record<string, unknown>, names: string[]): boolean {
  return field(body, ...names) !== undefined;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNumberArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(isNumber);
}

export const ISO_INSTANT_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/;

export function isValidInstant(value: unknown): value is string {
  return (
    typeof value === "string" &&
    ISO_INSTANT_RE.test(value.trim()) &&
    Number.isFinite(Date.parse(value))
  );
}

export function parseIdempotencyKey(
  body: Record<string, unknown>,
): ParseResult<string | null> {
  const raw = field(
    body,
    "idempotency_key",
    "idempotencyKey",
    "request_id",
    "requestId",
  );
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: null };
  }
  if (typeof raw !== "string" || !isUuid(raw.trim())) {
    return { ok: false };
  }
  return { ok: true, value: raw.trim() };
}

// ------------------------------------------------------------
// Resource input mappers (accept snake_case + camelCase aliases)
// ------------------------------------------------------------
export function parseServiceInput(
  body: Record<string, unknown>,
): ParseResult<Partial<SchedulingServiceInput>> {
  const value: Partial<SchedulingServiceInput> = {};
  const assign = <K extends keyof SchedulingServiceInput>(
    key: K,
    guard: (v: unknown) => boolean,
    names: string[],
  ): boolean => {
    if (!hasAny(body, names)) return true;
    const raw = field(body, ...names);
    if (!guard(raw)) return false;
    (value as Record<string, unknown>)[key] = raw;
    return true;
  };

  if (!assign("name", isString, ["name"])) return { ok: false };
  if (!assign("description", isNullableString, ["description"])) return { ok: false };
  if (!assign("duration_min", isNumber, ["duration_min", "durationMin"])) return { ok: false };
  if (!assign("buffer_before_min", isNumber, ["buffer_before_min", "bufferBeforeMin"])) return { ok: false };
  if (!assign("buffer_after_min", isNumber, ["buffer_after_min", "bufferAfterMin"])) return { ok: false };
  if (!assign("price_cents", (v) => v === null || isNumber(v), ["price_cents", "priceCents"])) return { ok: false };
  if (!assign("active", isBoolean, ["active"])) return { ok: false };
  if (!assign("location_mode", isString, ["location_mode", "locationMode"])) return { ok: false };
  if (!assign("location_text", isNullableString, ["location_text", "locationText"])) return { ok: false };
  if (!assign("color", isNullableString, ["color"])) return { ok: false };
  if (!assign("sort_order", isNumber, ["sort_order", "sortOrder"])) return { ok: false };
  if (!assign("capacity", isNumber, ["capacity"])) return { ok: false };
  if (!assign("deposit_required", isBoolean, ["deposit_required", "depositRequired"])) return { ok: false };
  if (!assign("deposit_type", isString, ["deposit_type", "depositType"])) return { ok: false };
  if (
    !assign(
      "deposit_value",
      (v) => v === null || isNumber(v),
      ["deposit_value", "depositValue"],
    )
  ) {
    return { ok: false };
  }
  return { ok: true, value };
}

export function parseServicePatch(
  body: Record<string, unknown>,
): ParseResult<SchedulingServicePatch> {
  const parsed = parseServiceInput(body);
  if (!parsed.ok) return { ok: false };
  return { ok: true, value: parsed.value as SchedulingServicePatch };
}

export function parseStaffInput(
  body: Record<string, unknown>,
): ParseResult<SchedulingStaffInput> {
  const value: SchedulingStaffInput = { name: "" };
  if (!hasAny(body, ["name"])) return { ok: false };
  const name = field(body, "name");
  if (!isString(name)) return { ok: false };
  value.name = name;
  if (hasAny(body, ["user_id", "userId"])) {
    const raw = field(body, "user_id", "userId");
    if (!isNullableString(raw)) return { ok: false };
    value.user_id = raw;
  }
  if (hasAny(body, ["title"])) {
    const raw = field(body, "title");
    if (!isNullableString(raw)) return { ok: false };
    value.title = raw;
  }
  if (hasAny(body, ["timezone"])) {
    const raw = field(body, "timezone");
    if (!isString(raw)) return { ok: false };
    value.timezone = raw;
  }
  if (hasAny(body, ["color"])) {
    const raw = field(body, "color");
    if (!isNullableString(raw)) return { ok: false };
    value.color = raw;
  }
  if (hasAny(body, ["active"])) {
    const raw = field(body, "active");
    if (!isBoolean(raw)) return { ok: false };
    value.active = raw;
  }
  if (hasAny(body, ["sort_order", "sortOrder"])) {
    const raw = field(body, "sort_order", "sortOrder");
    if (!isNumber(raw)) return { ok: false };
    value.sort_order = raw;
  }
  return { ok: true, value };
}

export function parseStaffPatch(
  body: Record<string, unknown>,
): ParseResult<SchedulingStaffPatch> {
  const value: SchedulingStaffPatch = {};
  const hasField = [
    "name",
    "user_id",
    "userId",
    "title",
    "timezone",
    "color",
    "active",
    "sort_order",
    "sortOrder",
  ].some((name) =>
    Object.prototype.hasOwnProperty.call(body, name) && body[name] !== undefined,
  );
  if (!hasField) return { ok: true, value };

  const name = field(body, "name");
  if (name !== undefined) {
    if (!isString(name)) return { ok: false };
    value.name = name;
  }
  const userId = field(body, "user_id", "userId");
  if (userId !== undefined) {
    if (!isNullableString(userId)) return { ok: false };
    value.user_id = userId;
  }
  const title = field(body, "title");
  if (title !== undefined) {
    if (!isNullableString(title)) return { ok: false };
    value.title = title;
  }
  const timezone = field(body, "timezone");
  if (timezone !== undefined) {
    if (!isString(timezone)) return { ok: false };
    value.timezone = timezone;
  }
  const color = field(body, "color");
  if (color !== undefined) {
    if (!isNullableString(color)) return { ok: false };
    value.color = color;
  }
  const active = field(body, "active");
  if (active !== undefined) {
    if (!isBoolean(active)) return { ok: false };
    value.active = active;
  }
  const sortOrder = field(body, "sort_order", "sortOrder");
  if (sortOrder !== undefined) {
    if (!isNumber(sortOrder)) return { ok: false };
    value.sort_order = sortOrder;
  }
  return { ok: true, value };
}

export function parseSettingsInput(
  body: Record<string, unknown>,
): ParseResult<SchedulingSettingsInput> {
  const value: SchedulingSettingsInput = {};
  const assign = <K extends keyof SchedulingSettingsInput>(
    key: K,
    guard: (v: unknown) => boolean,
    names: string[],
  ): boolean => {
    if (!hasAny(body, names)) return true;
    const raw = field(body, ...names);
    if (!guard(raw)) return false;
    (value as Record<string, unknown>)[key] = raw;
    return true;
  };

  if (!assign("timezone", isString, ["timezone"])) return { ok: false };
  if (!assign("slot_interval_min", isNumber, ["slot_interval_min", "slotIntervalMin"])) return { ok: false };
  if (!assign("min_notice_min", isNumber, ["min_notice_min", "minNoticeMin"])) return { ok: false };
  if (!assign("max_future_days", isNumber, ["max_future_days", "maxFutureDays"])) return { ok: false };
  if (!assign("hold_ttl_min", isNumber, ["hold_ttl_min", "holdTtlMin"])) return { ok: false };
  if (!assign("deposit_hold_minutes", isNumber, ["deposit_hold_minutes", "depositHoldMinutes"])) return { ok: false };
  if (!assign("reminders_enabled", isBoolean, ["reminders_enabled", "remindersEnabled"])) return { ok: false };
  if (!assign("reminder_offsets_min", isNumberArray, ["reminder_offsets_min", "reminderOffsetsMin"])) return { ok: false };
  if (!assign("reminder_template_name", isNullableString, ["reminder_template_name", "reminderTemplateName"])) return { ok: false };
  if (!assign("reminder_template_language", isNullableString, ["reminder_template_language", "reminderTemplateLanguage"])) return { ok: false };
  if (!assign("cancellation_window_hours", isNumber, ["cancellation_window_hours", "cancellationWindowHours"])) return { ok: false };
  if (!assign("reschedule_window_hours", isNumber, ["reschedule_window_hours", "rescheduleWindowHours"])) return { ok: false };
  if (!assign("cancellation_policy_text", isNullableString, ["cancellation_policy_text", "cancellationPolicyText"])) return { ok: false };
  if (!assign("portal_enabled", isBoolean, ["portal_enabled", "portalEnabled"])) return { ok: false };
  if (!assign("auto_confirm", isBoolean, ["auto_confirm", "autoConfirm"])) return { ok: false };
  return { ok: true, value };
}

export function parseAvailabilityRuleInput(
  body: Record<string, unknown>,
  staffId: string,
): ParseResult<SchedulingAvailabilityRuleInput> {
  const weekday = field(body, "weekday");
  const startLocal = field(body, "start_local", "startLocal");
  const endLocal = field(body, "end_local", "endLocal");
  if (!isNumber(weekday) || !isString(startLocal) || !isString(endLocal)) {
    return { ok: false };
  }
  const validFrom = field(body, "valid_from", "validFrom");
  const validTo = field(body, "valid_to", "validTo");
  if (validFrom !== undefined && !isNullableString(validFrom)) return { ok: false };
  if (validTo !== undefined && !isNullableString(validTo)) return { ok: false };
  return {
    ok: true,
    value: {
      staff_id: staffId,
      weekday,
      start_local: startLocal,
      end_local: endLocal,
      valid_from: (validFrom as string | null | undefined) ?? null,
      valid_to: (validTo as string | null | undefined) ?? null,
    },
  };
}

export function parseTimeOffInput(
  body: Record<string, unknown>,
  staffId?: string,
): ParseResult<SchedulingTimeOffInput> {
  const staffIdRaw = staffId ?? field(body, "staff_id", "staffId");
  if (typeof staffIdRaw !== "string" || !isUuid(staffIdRaw)) {
    return { ok: false };
  }
  const startsAt = field(body, "starts_at", "startsAt");
  const endsAt = field(body, "ends_at", "endsAt");
  if (!isValidInstant(startsAt) || !isValidInstant(endsAt)) {
    return { ok: false };
  }
  const rawKind = field(body, "kind");
  let kind: TimeOffKind = "block";
  if (rawKind !== undefined) {
    if (rawKind !== "block" && rawKind !== "extra") return { ok: false };
    kind = rawKind;
  }
  const reason = field(body, "reason");
  if (reason !== undefined && !isNullableString(reason)) return { ok: false };
  return {
    ok: true,
    value: {
      staff_id: staffIdRaw,
      kind,
      starts_at: startsAt,
      ends_at: endsAt,
      reason: (reason as string | null | undefined) ?? null,
    },
  };
}

export function parseStaffIds(
  body: Record<string, unknown>,
): ParseResult<string[] | undefined> {
  if (!hasAny(body, ["staff_ids", "staffIds"])) {
    return { ok: true, value: undefined };
  }
  const raw = field(body, "staff_ids", "staffIds");
  if (!Array.isArray(raw) || !raw.every((id) => typeof id === "string" && isUuid(id))) {
    return { ok: false };
  }
  return { ok: true, value: raw as string[] };
}
