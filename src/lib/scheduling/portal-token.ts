// ============================================================
// scheduling/portal-token.ts — stateless HMAC-signed tokens for the
// public self-service portal (/b/<token>, /api/portal/*).
//
// Token format:
//   base64url(JSON payload) + "." + base64url(HMAC-SHA256(payload))
// Payload: { v: 1, aid, apid, exp, scope: 'portal' }
//   aid  — account id (UUID)
//   apid — appointment id (UUID)
//   exp  — unix seconds
//
// Security properties:
//   - Server-only (node:crypto). The signing key is derived from
//     SCHEDULING_PORTAL_SECRET with domain separation; missing/empty
//     secret fails CLOSED (no tokens, no links).
//   - Signature verified with timingSafeEqual before the payload is
//     trusted; malformed/oversized tokens are rejected cheaply.
//   - Tokens are never stored; revocation is implicit via appointment
//     status (cancelled/completed/no_show/expired) and portal policy.
//   - No secrets/PII in the payload beyond tenant + appointment ids.
// ============================================================

import { createHmac, timingSafeEqual } from "node:crypto";

const PORTAL_TOKEN_VERSION = 1 as const;
const PORTAL_SCOPE = "portal" as const;
const DOMAIN_SEPARATION = "chatteo:scheduling-portal:v1";
const MAX_TOKEN_LENGTH = 2048;
const MAX_PAYLOAD_LENGTH = 512;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Minimum token lifetime — keeps links usable shortly before an appointment. */
export const PORTAL_TOKEN_MIN_TTL_MS = 7 * DAY_MS;
/** Hard cap on token lifetime regardless of appointment date. */
export const PORTAL_TOKEN_MAX_TTL_MS = 90 * DAY_MS;
/** Tokens stay valid 48h after the appointment start by default. */
export const PORTAL_TOKEN_POST_APPOINTMENT_MS = 48 * HOUR_MS;

export interface PortalTokenPayload {
  v: typeof PORTAL_TOKEN_VERSION;
  aid: string;
  apid: string;
  /** Unix seconds. */
  exp: number;
  scope: typeof PORTAL_SCOPE;
}

export type PortalTokenFailure =
  | "missing_secret"
  | "malformed"
  | "invalid_signature"
  | "invalid_payload"
  | "expired";

export type PortalTokenVerifyResult =
  | { ok: true; payload: PortalTokenPayload }
  | { ok: false; reason: PortalTokenFailure };

export function getPortalSecret(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const raw = env.SCHEDULING_PORTAL_SECRET;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isPortalTokenConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return getPortalSecret(env) !== null;
}

/**
 * Derive a fixed 32-byte HMAC key from the configured secret with domain
 * separation so the raw env value is never used directly as a key and a
 * future reuse of the same secret elsewhere produces unrelated tags.
 */
function derivePortalKey(secret: string): Buffer {
  return createHmac("sha256", secret).update(DOMAIN_SEPARATION).digest();
}

function signPayloadSegment(payloadSegment: string, secret: string): Buffer {
  return createHmac("sha256", derivePortalKey(secret))
    .update(payloadSegment)
    .digest();
}

/**
 * exp = max(issued + 7d, min(starts_at + 48h, issued + 90d))
 *
 * - Appointment soon: floor at 7 days after issuance.
 * - Appointment far away: hard cap at 90 days after issuance.
 * - Normal case: 48h after the appointment start.
 */
export function computePortalTokenExpiry(
  startsAt: string | Date,
  issuedAt: Date = new Date(),
): Date {
  const issuedMs = issuedAt.getTime();
  const startMs =
    startsAt instanceof Date ? startsAt.getTime() : Date.parse(startsAt);
  if (!Number.isFinite(issuedMs)) {
    throw new TypeError("computePortalTokenExpiry: issuedAt inválido");
  }
  const startCandidate = Number.isFinite(startMs)
    ? startMs + PORTAL_TOKEN_POST_APPOINTMENT_MS
    : issuedMs + PORTAL_TOKEN_MIN_TTL_MS;
  const capped = Math.min(startCandidate, issuedMs + PORTAL_TOKEN_MAX_TTL_MS);
  const expMs = Math.max(issuedMs + PORTAL_TOKEN_MIN_TTL_MS, capped);
  return new Date(expMs);
}

export interface CreatePortalTokenArgs {
  accountId: string;
  appointmentId: string;
  startsAt: string | Date;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}

export type CreatePortalTokenResult =
  | { ok: true; token: string; exp: number; expires_at: string }
  | { ok: false; reason: "missing_secret" | "invalid_claims" };

export function createPortalToken(
  args: CreatePortalTokenArgs,
): CreatePortalTokenResult {
  const env = args.env ?? process.env;
  const secret = getPortalSecret(env);
  if (!secret) return { ok: false, reason: "missing_secret" };
  if (
    typeof args.accountId !== "string" ||
    !UUID_RE.test(args.accountId) ||
    typeof args.appointmentId !== "string" ||
    !UUID_RE.test(args.appointmentId)
  ) {
    return { ok: false, reason: "invalid_claims" };
  }
  const now = args.now ?? new Date();
  const expiresAt = computePortalTokenExpiry(args.startsAt, now);
  const exp = Math.floor(expiresAt.getTime() / 1000);
  const payload: PortalTokenPayload = {
    v: PORTAL_TOKEN_VERSION,
    aid: args.accountId,
    apid: args.appointmentId,
    exp,
    scope: PORTAL_SCOPE,
  };
  const payloadSegment = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signature = signPayloadSegment(payloadSegment, secret).toString(
    "base64url",
  );
  return {
    ok: true,
    token: `${payloadSegment}.${signature}`,
    exp,
    expires_at: expiresAt.toISOString(),
  };
}

function decodePayload(segment: string): PortalTokenPayload | null {
  try {
    const raw = Buffer.from(segment, "base64url").toString("utf8");
    if (raw.length === 0 || raw.length > MAX_PAYLOAD_LENGTH) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.v !== PORTAL_TOKEN_VERSION) return null;
    if (obj.scope !== PORTAL_SCOPE) return null;
    if (typeof obj.aid !== "string" || !UUID_RE.test(obj.aid)) return null;
    if (typeof obj.apid !== "string" || !UUID_RE.test(obj.apid)) return null;
    if (
      typeof obj.exp !== "number" ||
      !Number.isInteger(obj.exp) ||
      obj.exp <= 0
    ) {
      return null;
    }
    return {
      v: PORTAL_TOKEN_VERSION,
      aid: obj.aid,
      apid: obj.apid,
      exp: obj.exp,
      scope: PORTAL_SCOPE,
    };
  } catch {
    return null;
  }
}

export function verifyPortalToken(
  token: string,
  options: { now?: Date; env?: NodeJS.ProcessEnv } = {},
): PortalTokenVerifyResult {
  const env = options.env ?? process.env;
  const secret = getPortalSecret(env);
  if (!secret) return { ok: false, reason: "missing_secret" };
  if (typeof token !== "string" || token.length === 0) {
    return { ok: false, reason: "malformed" };
  }
  if (token.length > MAX_TOKEN_LENGTH) {
    return { ok: false, reason: "malformed" };
  }
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, reason: "malformed" };
  }
  const [payloadSegment, signatureSegment] = parts;
  let supplied: Buffer;
  try {
    supplied = Buffer.from(signatureSegment, "base64url");
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const expected = signPayloadSegment(payloadSegment, secret);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return { ok: false, reason: "invalid_signature" };
  }
  const payload = decodePayload(payloadSegment);
  if (!payload) return { ok: false, reason: "invalid_payload" };
  const nowMs = (options.now ?? new Date()).getTime();
  if (!Number.isFinite(nowMs)) {
    return { ok: false, reason: "invalid_payload" };
  }
  if (payload.exp * 1000 <= nowMs) {
    return { ok: false, reason: "expired" };
  }
  return { ok: true, payload };
}

export interface PortalLinkResult {
  token: string;
  url: string;
  exp: number;
  expires_at: string;
}

/**
 * Build a portal link for an appointment. Fail-closed: returns null when
 * the portal is disabled, the secret is missing/non-UUID claims, or
 * NEXT_PUBLIC_SITE_URL (via canonicalUrl) is not configured — never emits
 * a broken/relative link in WhatsApp messages or background jobs.
 */
export function createPortalLink(args: {
  accountId: string;
  appointmentId: string;
  startsAt: string | Date;
  portalEnabled: boolean;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): PortalLinkResult | null {
  if (!args.portalEnabled) return null;
  const env = args.env ?? process.env;
  const siteBase = env.NEXT_PUBLIC_SITE_URL?.trim();
  if (!siteBase) return null;
  const created = createPortalToken({
    accountId: args.accountId,
    appointmentId: args.appointmentId,
    startsAt: args.startsAt,
    now: args.now,
    env,
  });
  if (!created.ok) return null;
  const root = siteBase.replace(/\/+$/, "");
  return {
    token: created.token,
    url: `${root}/b/${created.token}`,
    exp: created.exp,
    expires_at: created.expires_at,
  };
}

/** Convenience alias used by notifications/reminders: returns only the URL. */
export function buildPortalUrlForAppointment(args: {
  accountId: string;
  appointmentId: string;
  startsAt: string | Date;
  portalEnabled: boolean;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): string | null {
  return createPortalLink(args)?.url ?? null;
}
