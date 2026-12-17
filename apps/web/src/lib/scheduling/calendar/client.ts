// ============================================================
// scheduling/calendar/client.ts — Google Calendar REST API helper.
//
// Server-only. All calls use an injectable fetch + configurable API
// base (GOOGLE_CALENDAR_API_BASE, default official v3 endpoint) so
// tests never hit the network.
//
// Security/privacy:
//  - Never logs tokens, event titles/descriptions or attendees.
//  - Own mirror events carry extendedProperties.private
//    chatteoAppointmentId / chatteoAccountId and a deterministic
//    base32hex event id so inserts are idempotent across retries.
//  - Calendar event bodies contain no appointment notes (PHI) and no
//    contact data.
// ============================================================

import { createHash } from "node:crypto";

import {
  getGoogleApiBase,
  GOOGLE_API_TIMEOUT_MS,
  type GoogleFetch,
} from "./oauth";

export type GoogleCalendarErrorCode =
  | "needs_reauth"
  | "conflict"
  | "not_found"
  | "gone"
  | "rate_limited"
  | "forbidden"
  | "server_error"
  | "invalid_response"
  | "network_error"
  | "api_error";

export class GoogleCalendarApiError extends Error {
  readonly code: GoogleCalendarErrorCode;
  readonly status: number | null;
  readonly retryAfterMs: number | null;

  constructor(
    code: GoogleCalendarErrorCode,
    status: number | null = null,
    retryAfterMs: number | null = null,
  ) {
    super(`google_calendar_error:${code}`);
    this.name = "GoogleCalendarApiError";
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export function isGoogleCalendarApiError(
  err: unknown,
): err is GoogleCalendarApiError {
  return err instanceof GoogleCalendarApiError;
}

export function isRetryableGoogleErrorCode(
  code: GoogleCalendarErrorCode,
): boolean {
  return (
    code === "rate_limited" ||
    code === "server_error" ||
    code === "network_error" ||
    code === "api_error" ||
    code === "conflict"
  );
}

export function isAuthGoogleErrorCode(code: GoogleCalendarErrorCode): boolean {
  return code === "needs_reauth";
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(seconds * 1000, 15 * 60 * 1000);
  }
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) {
    const diff = dateMs - Date.now();
    if (diff > 0) return Math.min(diff, 15 * 60 * 1000);
  }
  return null;
}

function mapHttpError(
  status: number,
  body: unknown,
  retryAfter: string | null,
): GoogleCalendarApiError {
  const retryAfterMs = parseRetryAfterMs(retryAfter);
  if (status === 401) return new GoogleCalendarApiError("needs_reauth", 401);
  if (status === 409) return new GoogleCalendarApiError("conflict", 409);
  if (status === 404) return new GoogleCalendarApiError("not_found", 404);
  if (status === 410) return new GoogleCalendarApiError("gone", 410);
  if (status === 429) {
    return new GoogleCalendarApiError("rate_limited", 429, retryAfterMs);
  }
  if (status === 403) {
    const errorObj =
      body && typeof body === "object"
        ? ((body as Record<string, unknown>).error as Record<string, unknown> | undefined)
        : undefined;
    const errors = Array.isArray(errorObj?.errors)
      ? (errorObj?.errors as Array<Record<string, unknown>>)
      : [];
    const reasons = errors
      .map((entry) => (typeof entry.reason === "string" ? entry.reason : ""))
      .filter(Boolean);
    if (
      reasons.some((reason) =>
        ["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded"].includes(
          reason,
        ),
      )
    ) {
      return new GoogleCalendarApiError("rate_limited", 403, retryAfterMs);
    }
    if (reasons.includes("insufficientPermissions")) {
      return new GoogleCalendarApiError("needs_reauth", 403);
    }
    return new GoogleCalendarApiError("forbidden", 403);
  }
  if (status >= 500) {
    return new GoogleCalendarApiError("server_error", status, retryAfterMs);
  }
  return new GoogleCalendarApiError("api_error", status, retryAfterMs);
}

export async function googleApiRequest<T>(args: {
  path: string;
  method?: string;
  body?: unknown;
  accessToken: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: GoogleFetch;
}): Promise<T> {
  const base = getGoogleApiBase(args.env ?? process.env);
  const fetchImpl = args.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${args.accessToken}`,
    Accept: "application/json",
  };
  const init: RequestInit = {
    method: args.method ?? "GET",
    headers,
    signal: AbortSignal.timeout(GOOGLE_API_TIMEOUT_MS),
  };
  if (args.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(args.body);
  }

  let res: Response;
  try {
    res = await fetchImpl(`${base}${args.path}`, init);
  } catch {
    throw new GoogleCalendarApiError("network_error", null);
  }

  if (res.status === 204) return null as T;

  let parsed: unknown = null;
  const text = await res.text().catch(() => "");
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    throw mapHttpError(
      res.status,
      parsed,
      res.headers.get("retry-after"),
    );
  }
  if (parsed === null) return null as T;
  return parsed as T;
}

// ------------------------------------------------------------
// Event payloads
// ------------------------------------------------------------

export interface GoogleEventDateTime {
  dateTime?: string;
  date?: string;
  timeZone?: string;
}

export interface GoogleCalendarEvent {
  id?: string;
  status?: string;
  transparency?: string;
  start?: GoogleEventDateTime;
  end?: GoogleEventDateTime;
  extendedProperties?: {
    private?: Record<string, string>;
    shared?: Record<string, string>;
  };
  [key: string]: unknown;
}

export interface GoogleEventListResponse {
  items: GoogleCalendarEvent[];
  nextPageToken: string | null;
  nextSyncToken: string | null;
}

export function calendarResourcePath(calendarId: string, suffix = ""): string {
  return `/calendars/${encodeURIComponent(calendarId)}${suffix}`;
}

/**
 * Deterministic Google event id derived from the appointment id.
 * Google requires base32hex (lowercase a-v + digits 0-9, 5..1024 chars).
 * Replays of the same appointment produce the same id, so an insert
 * retried after a lost response resolves as a 409 conflict we can patch.
 */
export function googleEventIdForAppointment(appointmentId: string): string {
  const digest = createHash("sha256")
    .update(`chatteo:appointment:${appointmentId}`)
    .digest();
  const alphabet = "0123456789abcdefghijklmnopqrstuv";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of digest.subarray(0, 20)) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += alphabet[(value >> bits) & 31];
    }
  }
  if (bits > 0) {
    out += alphabet[(value << (5 - bits)) & 31];
  }
  return `ch${out}`;
}

export interface BuildEventPayloadArgs {
  appointmentId: string;
  accountId: string;
  startsAt: string;
  endsAt: string;
  timezone?: string | null;
  summary?: string | null;
}

interface GoogleEventWriteBody {
  id?: string;
  summary: string;
  start: GoogleEventDateTime;
  end: GoogleEventDateTime;
  extendedProperties: { private: Record<string, string> };
}

export function buildGoogleEventPayload(
  args: BuildEventPayloadArgs,
  options: { includeId?: string } = {},
): GoogleEventWriteBody {
  const starts = new Date(args.startsAt);
  const ends = new Date(args.endsAt);
  if (!Number.isFinite(starts.getTime()) || !Number.isFinite(ends.getTime())) {
    throw new Error("Invalid appointment instant");
  }
  if (ends.getTime() <= starts.getTime()) {
    throw new Error("Appointment end must be after start");
  }
  const start: GoogleEventDateTime = { dateTime: starts.toISOString() };
  const end: GoogleEventDateTime = { dateTime: ends.toISOString() };
  const tz = args.timezone?.trim();
  if (tz) {
    start.timeZone = tz;
    end.timeZone = tz;
  }
  const summary = args.summary?.trim();
  const body: GoogleEventWriteBody = {
    summary: summary ? summary.slice(0, 200) : "Cita",
    start,
    end,
    extendedProperties: {
      private: {
        chatteoAppointmentId: args.appointmentId,
        chatteoAccountId: args.accountId,
      },
    },
  };
  if (options.includeId) body.id = options.includeId;
  return body;
}

export async function insertEvent(args: {
  accessToken: string;
  calendarId: string;
  payload: BuildEventPayloadArgs;
  eventId?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: GoogleFetch;
}): Promise<{ id: string }> {
  const body = buildGoogleEventPayload(args.payload, {
    includeId: args.eventId,
  });
  const result = await googleApiRequest<GoogleCalendarEvent>({
    path: calendarResourcePath(args.calendarId, "/events"),
    method: "POST",
    body,
    accessToken: args.accessToken,
    env: args.env,
    fetchImpl: args.fetchImpl,
  });
  const id =
    result && typeof result.id === "string" && result.id.length > 0
      ? result.id
      : args.eventId ?? "";
  if (!id) throw new GoogleCalendarApiError("invalid_response", null);
  return { id };
}

export async function patchEvent(args: {
  accessToken: string;
  calendarId: string;
  eventId: string;
  payload: BuildEventPayloadArgs;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: GoogleFetch;
}): Promise<{ id: string }> {
  const body = buildGoogleEventPayload(args.payload);
  const result = await googleApiRequest<GoogleCalendarEvent>({
    path: calendarResourcePath(
      args.calendarId,
      `/events/${encodeURIComponent(args.eventId)}`,
    ),
    method: "PATCH",
    body,
    accessToken: args.accessToken,
    env: args.env,
    fetchImpl: args.fetchImpl,
  });
  const id =
    result && typeof result.id === "string" && result.id.length > 0
      ? result.id
      : args.eventId;
  return { id };
}

export async function deleteEvent(args: {
  accessToken: string;
  calendarId: string;
  eventId: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: GoogleFetch;
}): Promise<{ deleted: boolean }> {
  try {
    await googleApiRequest<null>({
      path: calendarResourcePath(
        args.calendarId,
        `/events/${encodeURIComponent(args.eventId)}`,
      ),
      method: "DELETE",
      accessToken: args.accessToken,
      env: args.env,
      fetchImpl: args.fetchImpl,
    });
    return { deleted: true };
  } catch (err) {
    if (isGoogleCalendarApiError(err) && err.code === "not_found") {
      // Already gone — deleting is idempotent.
      return { deleted: true };
    }
    throw err;
  }
}

export async function listEvents(args: {
  accessToken: string;
  calendarId: string;
  syncToken?: string | null;
  timeMin?: string;
  timeMax?: string;
  pageToken?: string | null;
  maxResults?: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: GoogleFetch;
}): Promise<GoogleEventListResponse> {
  const params = new URLSearchParams();
  params.set("singleEvents", "true");
  params.set("showDeleted", "true");
  params.set("maxResults", String(Math.min(2500, Math.max(1, args.maxResults ?? 250))));
  if (args.syncToken) {
    // Google forbids timeMin/timeMax with syncToken (consistent state).
    params.set("syncToken", args.syncToken);
  } else {
    if (args.timeMin) params.set("timeMin", args.timeMin);
    if (args.timeMax) params.set("timeMax", args.timeMax);
  }
  if (args.pageToken) params.set("pageToken", args.pageToken);
  const result = await googleApiRequest<Record<string, unknown>>({
    path: calendarResourcePath(args.calendarId, `/events?${params.toString()}`),
    accessToken: args.accessToken,
    env: args.env,
    fetchImpl: args.fetchImpl,
  });
  if (!result || typeof result !== "object") {
    throw new GoogleCalendarApiError("invalid_response", null);
  }
  const rawItems = Array.isArray(result.items) ? result.items : [];
  const items = rawItems.filter(
    (item): item is GoogleCalendarEvent =>
      Boolean(item) && typeof item === "object" && !Array.isArray(item),
  );
  const nextPageToken =
    typeof result.nextPageToken === "string" && result.nextPageToken.length > 0
      ? result.nextPageToken
      : null;
  const nextSyncToken =
    typeof result.nextSyncToken === "string" && result.nextSyncToken.length > 0
      ? result.nextSyncToken
      : null;
  return { items, nextPageToken, nextSyncToken };
}

export interface GoogleWatchResponse {
  id: string;
  resourceId: string;
  expiration: string | null;
}

export function parseWatchExpiration(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string" && value.trim() !== "") {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && asNumber > 0) {
      return new Date(asNumber).toISOString();
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}
