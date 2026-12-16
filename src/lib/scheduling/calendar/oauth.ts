// ============================================================
// scheduling/calendar/oauth.ts — Google OAuth 2.0 + PKCE helpers.
//
// Server-only (node:crypto). All Google network calls go through an
// injectable `fetchImpl` so tests never touch the real network.
//
// - Signed, expiring OAuth state token (HMAC-SHA256 derived from
//   ENCRYPTION_KEY with domain separation) binds account + staff +
//   user + nonce; tampering/expiry fail closed.
// - PKCE S256: verifier travels in a short-lived HttpOnly cookie set on
//   connect; callback requires the matching state + verifier.
// - Scopes are the minimal set needed for push events + busy reads +
//   account email: calendar.events, calendar.freebusy, openid, email.
// - Tokens are returned to the caller for encryption; this module
//   never logs secrets.
// ============================================================

import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const GOOGLE_USERINFO_URL =
  "https://openidconnect.googleapis.com/v1/userinfo";
export const GOOGLE_CALENDAR_API_BASE =
  "https://www.googleapis.com/calendar/v3";

/** Minimal scopes: read/write events, query free/busy, identify the email. */
export const GOOGLE_OAUTH_SCOPES: readonly string[] = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.freebusy",
  "openid",
  "email",
];

export const GOOGLE_OAUTH_STATE_COOKIE = "chatteo_google_oauth_pkce";
export const GOOGLE_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const GOOGLE_OAUTH_COOKIE_PATH = "/api/scheduling/calendar/google";
export const GOOGLE_API_TIMEOUT_MS = 15_000;

const STATE_DOMAIN = "chatteo:scheduling-google-oauth-state:v1";
const MAX_STATE_LENGTH = 2048;
const MAX_PAYLOAD_LENGTH = 512;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export type GoogleOAuthConfigResult =
  | { ok: true; config: GoogleOAuthConfig }
  | { ok: false; reason: "not_configured" };

function trimmed(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

export function resolveGoogleRedirectUri(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const explicit = trimmed(env.GOOGLE_OAUTH_REDIRECT_URI);
  if (explicit) return explicit;
  const site = trimmed(env.NEXT_PUBLIC_SITE_URL);
  if (!site) return null;
  return `${site.replace(/\/+$/, "")}/api/scheduling/calendar/google/callback`;
}

export function getGoogleOAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
): GoogleOAuthConfigResult {
  const clientId = trimmed(env.GOOGLE_CLIENT_ID);
  const clientSecret = trimmed(env.GOOGLE_CLIENT_SECRET);
  const redirectUri = resolveGoogleRedirectUri(env);
  if (!clientId || !clientSecret || !redirectUri) {
    return { ok: false, reason: "not_configured" };
  }
  return { ok: true, config: { clientId, clientSecret, redirectUri } };
}

export function getGoogleApiBase(env: NodeJS.ProcessEnv = process.env): string {
  const override = trimmed(env.GOOGLE_CALENDAR_API_BASE);
  return (override || GOOGLE_CALENDAR_API_BASE).replace(/\/+$/, "");
}

// ------------------------------------------------------------
// Signed OAuth state
// ------------------------------------------------------------

export interface GoogleOAuthStatePayload {
  v: 1;
  /** account id */
  aid: string;
  /** scheduling_staff id */
  sid: string;
  /** auth user id */
  uid: string;
  /** chosen Google calendar id (defaults to "primary") */
  cal?: string;
  nonce: string;
  /** unix seconds */
  exp: number;
}

export type GoogleOAuthStateFailure =
  | "missing_secret"
  | "malformed"
  | "invalid_signature"
  | "invalid_payload"
  | "expired";

export type CreateOAuthStateResult =
  | { ok: true; state: string }
  | { ok: false; reason: "missing_secret" | "invalid_claims" };

export type VerifyOAuthStateResult =
  | { ok: true; payload: GoogleOAuthStatePayload }
  | { ok: false; reason: GoogleOAuthStateFailure };

function getStateSecret(env: NodeJS.ProcessEnv): string | null {
  const key = trimmed(env.ENCRYPTION_KEY);
  return key.length > 0 ? key : null;
}

function deriveStateKey(secret: string): Buffer {
  return createHmac("sha256", secret).update(STATE_DOMAIN).digest();
}

function signStateSegment(segment: string, secret: string): Buffer {
  return createHmac("sha256", deriveStateKey(secret)).update(segment).digest();
}

export function createOAuthState(args: {
  accountId: string;
  staffId: string;
  userId: string;
  calendarId?: string | null;
  now?: Date;
  ttlMs?: number;
  env?: NodeJS.ProcessEnv;
}): CreateOAuthStateResult {
  const env = args.env ?? process.env;
  const secret = getStateSecret(env);
  if (!secret) return { ok: false, reason: "missing_secret" };
  if (
    typeof args.accountId !== "string" ||
    !UUID_RE.test(args.accountId) ||
    typeof args.staffId !== "string" ||
    !UUID_RE.test(args.staffId) ||
    typeof args.userId !== "string" ||
    !UUID_RE.test(args.userId)
  ) {
    return { ok: false, reason: "invalid_claims" };
  }
  const calendarId = args.calendarId?.trim();
  if (calendarId !== undefined && (calendarId.length === 0 || calendarId.length > 256)) {
    return { ok: false, reason: "invalid_claims" };
  }
  const nowMs = (args.now ?? new Date()).getTime();
  if (!Number.isFinite(nowMs)) return { ok: false, reason: "invalid_claims" };
  const ttlMs =
    typeof args.ttlMs === "number" && Number.isFinite(args.ttlMs) && args.ttlMs > 0
      ? args.ttlMs
      : GOOGLE_OAUTH_STATE_TTL_MS;
  const payload: GoogleOAuthStatePayload = {
    v: 1,
    aid: args.accountId,
    sid: args.staffId,
    uid: args.userId,
    ...(calendarId ? { cal: calendarId } : {}),
    nonce: randomBytes(16).toString("hex"),
    exp: Math.floor((nowMs + ttlMs) / 1000),
  };
  const segment = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signature = signStateSegment(segment, secret).toString("base64url");
  return { ok: true, state: `${segment}.${signature}` };
}

function decodeStateSegment(segment: string): GoogleOAuthStatePayload | null {
  try {
    const raw = Buffer.from(segment, "base64url").toString("utf8");
    if (raw.length === 0 || raw.length > MAX_PAYLOAD_LENGTH) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.v !== 1) return null;
    if (typeof obj.aid !== "string" || !UUID_RE.test(obj.aid)) return null;
    if (typeof obj.sid !== "string" || !UUID_RE.test(obj.sid)) return null;
    if (typeof obj.uid !== "string" || !UUID_RE.test(obj.uid)) return null;
    if (
      obj.cal !== undefined &&
      (typeof obj.cal !== "string" ||
        obj.cal.trim().length === 0 ||
        obj.cal.length > 256)
    ) {
      return null;
    }
    if (
      typeof obj.nonce !== "string" ||
      obj.nonce.length < 16 ||
      obj.nonce.length > 128
    ) {
      return null;
    }
    if (
      typeof obj.exp !== "number" ||
      !Number.isInteger(obj.exp) ||
      obj.exp <= 0
    ) {
      return null;
    }
    return {
      v: 1,
      aid: obj.aid,
      sid: obj.sid,
      uid: obj.uid,
      ...(typeof obj.cal === "string" ? { cal: obj.cal } : {}),
      nonce: obj.nonce,
      exp: obj.exp,
    };
  } catch {
    return null;
  }
}

export function verifyOAuthState(
  state: string,
  options: { now?: Date; env?: NodeJS.ProcessEnv } = {},
): VerifyOAuthStateResult {
  const env = options.env ?? process.env;
  const secret = getStateSecret(env);
  if (!secret) return { ok: false, reason: "missing_secret" };
  if (typeof state !== "string" || state.length === 0) {
    return { ok: false, reason: "malformed" };
  }
  if (state.length > MAX_STATE_LENGTH) {
    return { ok: false, reason: "malformed" };
  }
  const parts = state.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, reason: "malformed" };
  }
  const [segment, sigSegment] = parts;
  let supplied: Buffer;
  try {
    supplied = Buffer.from(sigSegment, "base64url");
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const expected = signStateSegment(segment, secret);
  if (
    supplied.length !== expected.length ||
    !timingSafeEqual(supplied, expected)
  ) {
    return { ok: false, reason: "invalid_signature" };
  }
  const payload = decodeStateSegment(segment);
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

// ------------------------------------------------------------
// PKCE + cookie helpers
// ------------------------------------------------------------

export interface PkcePair {
  verifier: string;
  challenge: string;
  method: "S256";
}

export function generatePkcePair(): PkcePair {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge, method: "S256" };
}

export function buildPkceCookie(
  verifier: string,
  options: { secure?: boolean; maxAge?: number } = {},
): string {
  const maxAge = options.maxAge ?? Math.floor(GOOGLE_OAUTH_STATE_TTL_MS / 1000);
  const parts = [
    `${GOOGLE_OAUTH_STATE_COOKIE}=${encodeURIComponent(verifier)}`,
    `Path=${GOOGLE_OAUTH_COOKIE_PATH}`,
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildPkceClearCookie(options: { secure?: boolean } = {}): string {
  const parts = [
    `${GOOGLE_OAUTH_STATE_COOKIE}=`,
    `Path=${GOOGLE_OAUTH_COOKIE_PATH}`,
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export function parseCookieValue(
  cookieHeader: string | null | undefined,
  name: string,
): string | null {
  if (typeof cookieHeader !== "string" || cookieHeader.length === 0) {
    return null;
  }
  for (const part of cookieHeader.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    if (key !== name) continue;
    const raw = part.slice(index + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

// ------------------------------------------------------------
// OAuth URL + token endpoints
// ------------------------------------------------------------

export function buildGoogleAuthUrl(args: {
  config: GoogleOAuthConfig;
  state: string;
  codeChallenge: string;
  loginHint?: string | null;
}): string {
  const url = new URL(GOOGLE_AUTH_URL);
  url.searchParams.set("client_id", args.config.clientId);
  url.searchParams.set("redirect_uri", args.config.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_OAUTH_SCOPES.join(" "));
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", args.state);
  url.searchParams.set("code_challenge", args.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (args.loginHint?.trim()) {
    url.searchParams.set("login_hint", args.loginHint.trim());
  }
  return url.toString();
}

export type GoogleOAuthErrorCode =
  | "invalid_grant"
  | "invalid_request"
  | "invalid_client"
  | "unauthorized_client"
  | "access_denied"
  | "invalid_response"
  | "network_error"
  | "provider_error";

export type GoogleFetch = typeof fetch;

export interface GoogleTokenResult {
  accessToken: string;
  refreshToken: string | null;
  expiresInSec: number;
  scopes: string[];
  tokenType: string | null;
  idToken: string | null;
  email: string | null;
}

export type GoogleTokenEndpointResult =
  | { ok: true; tokens: GoogleTokenResult }
  | { ok: false; code: GoogleOAuthErrorCode };

const SAFE_OAUTH_ERRORS = new Set<string>([
  "invalid_grant",
  "invalid_request",
  "invalid_client",
  "unauthorized_client",
  "access_denied",
]);

async function postGoogleForm(
  url: string,
  params: Record<string, string>,
  fetchImpl: GoogleFetch,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; code: GoogleOAuthErrorCode }> {
  const body = new URLSearchParams(params);
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
      signal: AbortSignal.timeout(GOOGLE_API_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, code: "network_error" };
  }

  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }

  if (!res.ok) {
    const obj =
      parsed && typeof parsed === "object"
        ? (parsed as Record<string, unknown>)
        : {};
    const rawError = typeof obj.error === "string" ? obj.error : "";
    const code: GoogleOAuthErrorCode = SAFE_OAUTH_ERRORS.has(rawError)
      ? (rawError as GoogleOAuthErrorCode)
      : "provider_error";
    return { ok: false, code };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, code: "invalid_response" };
  }
  return { ok: true, body: parsed as Record<string, unknown> };
}

export function decodeIdTokenEmail(idToken: string | null | undefined): string | null {
  if (typeof idToken !== "string" || idToken.length === 0) return null;
  const parts = idToken.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const raw = Buffer.from(parts[1], "base64url").toString("utf8");
    if (raw.length === 0 || raw.length > 8192) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const email = (parsed as Record<string, unknown>).email;
    if (typeof email !== "string") return null;
    const trimmedEmail = email.trim();
    if (
      trimmedEmail.length === 0 ||
      trimmedEmail.length > 320 ||
      !trimmedEmail.includes("@")
    ) {
      return null;
    }
    return trimmedEmail;
  } catch {
    return null;
  }
}

function parseTokenBody(
  body: Record<string, unknown>,
  fallbackEmail: string | null = null,
): GoogleTokenEndpointResult {
  const accessToken =
    typeof body.access_token === "string" ? body.access_token : "";
  if (!accessToken) return { ok: false, code: "invalid_response" };
  const refreshToken =
    typeof body.refresh_token === "string" && body.refresh_token.length > 0
      ? body.refresh_token
      : null;
  const expiresInRaw = body.expires_in;
  const expiresInSec =
    typeof expiresInRaw === "number" && Number.isFinite(expiresInRaw) && expiresInRaw > 0
      ? Math.floor(expiresInRaw)
      : typeof expiresInRaw === "string" && Number.isFinite(Number(expiresInRaw)) && Number(expiresInRaw) > 0
        ? Math.floor(Number(expiresInRaw))
        : 3600;
  const scopeText = typeof body.scope === "string" ? body.scope : "";
  const scopes = scopeText
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const idToken = typeof body.id_token === "string" ? body.id_token : null;
  const email = decodeIdTokenEmail(idToken) ?? fallbackEmail;
  return {
    ok: true,
    tokens: {
      accessToken,
      refreshToken,
      expiresInSec,
      scopes,
      tokenType: typeof body.token_type === "string" ? body.token_type : null,
      idToken,
      email,
    },
  };
}

export async function exchangeCodeForTokens(args: {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  config?: GoogleOAuthConfig;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: GoogleFetch;
}): Promise<GoogleTokenEndpointResult> {
  const configResult = args.config
    ? ({ ok: true, config: args.config } as const)
    : getGoogleOAuthConfig(args.env ?? process.env);
  if (!configResult.ok) return { ok: false, code: "invalid_client" };
  const fetchImpl = args.fetchImpl ?? fetch;
  const result = await postGoogleForm(
    GOOGLE_TOKEN_URL,
    {
      grant_type: "authorization_code",
      code: args.code,
      code_verifier: args.codeVerifier,
      client_id: configResult.config.clientId,
      client_secret: configResult.config.clientSecret,
      redirect_uri: args.redirectUri,
    },
    fetchImpl,
  );
  if (!result.ok) return result;
  return parseTokenBody(result.body);
}

export async function refreshAccessToken(args: {
  refreshToken: string;
  config?: GoogleOAuthConfig;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: GoogleFetch;
}): Promise<GoogleTokenEndpointResult> {
  const configResult = args.config
    ? ({ ok: true, config: args.config } as const)
    : getGoogleOAuthConfig(args.env ?? process.env);
  if (!configResult.ok) return { ok: false, code: "invalid_client" };
  const fetchImpl = args.fetchImpl ?? fetch;
  const result = await postGoogleForm(
    GOOGLE_TOKEN_URL,
    {
      grant_type: "refresh_token",
      refresh_token: args.refreshToken,
      client_id: configResult.config.clientId,
      client_secret: configResult.config.clientSecret,
    },
    fetchImpl,
  );
  if (!result.ok) return result;
  return parseTokenBody(result.body);
}

export async function revokeGoogleToken(args: {
  token: string;
  fetchImpl?: GoogleFetch;
}): Promise<boolean> {
  if (!args.token) return false;
  const fetchImpl = args.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(GOOGLE_REVOKE_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ token: args.token }).toString(),
      signal: AbortSignal.timeout(GOOGLE_API_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}
