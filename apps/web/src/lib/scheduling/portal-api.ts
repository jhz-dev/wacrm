// ============================================================
// scheduling/portal-api.ts — shared HTTP helpers for the public
// scheduling portal routes (/api/portal/appointments/[token]/*).
//
// - Every response sets Cache-Control: no-store + X-Robots-Tag: noindex
//   (tokens live in the URL and responses contain appointment data).
// - Rate limiting is per IP+token and per appointment (in-memory,
//   same single-instance caveat as the rest of the repo).
// - Error codes map to localized messages without leaking internals.
// ============================================================

import { createHash } from "node:crypto";
import { NextResponse } from "next/server";

import { getT } from "@/lib/i18n/translate";
import {
  checkRateLimit,
  getClientIp,
  RATE_LIMITS,
  type RateLimitOptions,
} from "@/lib/rate-limit";

import { portalErrorStatus } from "./portal";
import { verifyPortalToken } from "./portal-token";

const tApi = getT("Api.scheduling");
const tLib = getT("LibErrors");

export const PORTAL_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store, max-age=0",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
};

export function portalJson(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): NextResponse {
  return NextResponse.json(body, {
    status: init.status ?? 200,
    headers: { ...PORTAL_HEADERS, ...(init.headers ?? {}) },
  });
}

const PORTAL_ERROR_MESSAGE_KEYS: Record<string, string> = {
  portal_not_configured: "portal.notConfigured",
  invalid_token: "portal.invalidToken",
  token_expired: "portal.tokenExpired",
  portal_disabled: "portal.portalDisabled",
  module_inactive: "portal.moduleInactive",
  not_found: "portal.notFound",
  query_failed: "portal.loadFailed",
  invalid_request: "invalidBody",
};

const BOOKING_ERROR_KEYS: ReadonlySet<string> = new Set([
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
  "calendar_unavailable",
  "outside_availability",
  "time_off",
  "min_notice",
  "max_future",
  "slot_taken",
  "hold_not_found",
  "hold_expired",
  "hold_mismatch",
  "invalid_status",
  "policy_window",
  "idempotency_conflict",
  "conflict",
  "no_staff",
  "invalid_range",
  "date_in_past",
  "range_too_long",
]);

export function portalErrorResponse(
  code: string,
  statusOverride?: number,
): NextResponse {
  const portalKey = PORTAL_ERROR_MESSAGE_KEYS[code];
  let message: string;
  if (portalKey) {
    message = tApi(portalKey);
  } else if (BOOKING_ERROR_KEYS.has(code)) {
    message = tApi(`errors.${code}`);
  } else {
    message = tApi("errors.conflict");
  }
  return portalJson(
    { error: message, code },
    { status: statusOverride ?? portalErrorStatus(code) },
  );
}

export function portalValidationError(): NextResponse {
  return portalJson(
    { error: tApi("validationFailed"), code: "invalid_request" },
    { status: 400 },
  );
}

export function portalRateLimitedResponse(
  limit: { reset: number; limit: number; remaining: number },
): NextResponse {
  const retryAfterSec = Math.max(
    1,
    Math.ceil((limit.reset - Date.now()) / 1000),
  );
  return portalJson(
    {
      error: tLib("rateLimitExceeded"),
      code: "rate_limited",
      retry_after_seconds: retryAfterSec,
    },
    {
      status: 429,
      headers: {
        "Retry-After": String(retryAfterSec),
        "X-RateLimit-Limit": String(limit.limit),
        "X-RateLimit-Remaining": String(limit.remaining),
        "X-RateLimit-Reset": String(Math.ceil(limit.reset / 1000)),
      },
    },
  );
}

export type PortalRateBucket = "view" | "action";

function limitFor(kind: PortalRateBucket): RateLimitOptions {
  return kind === "view" ? RATE_LIMITS.portalView : RATE_LIMITS.portalAction;
}

/**
 * Enforce per-IP+token and (when the token verifies) per-appointment
 * budgets. Returns a ready 429 response or null when allowed.
 */
export function enforcePortalRateLimit(
  request: Request,
  token: string,
  kind: PortalRateBucket,
  env: NodeJS.ProcessEnv = process.env,
): NextResponse | null {
  const limitOptions = limitFor(kind);
  const ip = getClientIp(request);
  const tokenTag = createHash("sha256")
    .update(typeof token === "string" ? token : "")
    .digest("hex")
    .slice(0, 24);
  const ipLimit = checkRateLimit(
    `portal:${kind}:ip:${ip}:${tokenTag}`,
    limitOptions,
  );
  if (!ipLimit.success) return portalRateLimitedResponse(ipLimit);

  const verified = verifyPortalToken(
    typeof token === "string" ? token : "",
    { env },
  );
  if (verified.ok) {
    const appointmentLimit = checkRateLimit(
      `portal:${kind}:appointment:${verified.payload.aid}:${verified.payload.apid}`,
      limitOptions,
    );
    if (!appointmentLimit.success) {
      return portalRateLimitedResponse(appointmentLimit);
    }
  }
  return null;
}
