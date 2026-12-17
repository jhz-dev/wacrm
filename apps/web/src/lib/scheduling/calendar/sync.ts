// ============================================================
// scheduling/calendar/sync.ts — Google Calendar outbox push,
// busy-block pull and watch/cron orchestration.
//
// Server-only. Tables (migration 099):
//   - calendar_integrations (tokens encrypted, status, watch/sync state)
//   - calendar_busy_blocks (ranges only, unique per external event)
//
// Outbox: appointment_events rows with event_type booked/rescheduled/
// cancelled/deposit_paid are claimed atomically (attempts bump + lease), processed
// in bounded batches, retried with bounded exponential backoff (max 5
// attempts) and finally marked failed. Google auth failures mark the
// integration needs_reauth (fail-closed availability + UI warning).
// The appointment itself is never reverted: Chatteo is the source of
// truth and sync failures surface in calendar_sync_status/error.
//
// Pull: events.list incremental with syncToken (410 Gone → full resync
// in a bounded window), own mirror events skipped, only busy ranges
// stored. Watch channels are renewed 24h before expiry; polling every
// cron run (5 min) is the fallback when no public webhook URL exists.
//
// Privacy: logs include only ids + safe error codes; never tokens,
// event titles/descriptions, appointment notes or contact data.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import type { EvaluationContext } from "@chatteo/feature-flags";

import type { FeatureFlagChecker } from "@/lib/feature-flags/server";

import { schedulingGoogleSyncEnabled } from "../gate";
import type {
  CalendarIntegrationSafe,
  CalendarIntegrationStatus,
} from "../types";
import {
  deleteEvent,
  googleEventIdForAppointment,
  insertEvent,
  isGoogleCalendarApiError,
  listEvents,
  patchEvent,
  type GoogleCalendarEvent,
} from "./client";
import { extractBusyIntervals } from "./busy";
import { decryptToken, encryptToken } from "./encrypt";
import {
  exchangeCodeForTokens,
  refreshAccessToken,
  revokeGoogleToken,
  type GoogleFetch,
} from "./oauth";
import {
  createWatchChannel,
  generateWatchChannel,
  stopWatchChannel,
  watchNeedsRenewal,
  resolveWebhookUrl,
} from "./watch";

export const CALENDAR_OUTBOX_MAX_ATTEMPTS = 5;
export const CALENDAR_OUTBOX_BATCH_SIZE = 25;
export const CALENDAR_OUTBOX_CLAIM_LEASE_MS = 5 * 60 * 1000;
export const CALENDAR_RETRY_BASE_MS = 60 * 1000;
export const CALENDAR_RETRY_MAX_MS = 60 * 60 * 1000;
export const CALENDAR_BUSY_SYNC_INTERVAL_MS = 5 * 60 * 1000;
export const CALENDAR_BUSY_SYNC_BATCH_SIZE = 20;
export const CALENDAR_SYNC_PAST_DAYS = 1;
export const CALENDAR_SYNC_FUTURE_DAYS = 90;
export const CALENDAR_MAX_LIST_PAGES = 20;

export const CALENDAR_OUTBOX_EVENT_TYPES = [
  "booked",
  "rescheduled",
  "cancelled",
  "deposit_paid",
] as const;

export interface CalendarIntegrationRow {
  id: string;
  account_id: string;
  staff_id: string;
  provider: "google";
  provider_account_email: string | null;
  calendar_id: string;
  access_token_enc: string | null;
  refresh_token_enc: string | null;
  token_expires_at: string | null;
  scopes: string[] | null;
  status: CalendarIntegrationStatus;
  watch_channel_id: string | null;
  watch_resource_id: string | null;
  watch_token_hash: string | null;
  watch_expires_at: string | null;
  sync_token: string | null;
  sync_requested_at: string | null;
  last_synced_at: string | null;
  last_error: string | null;
  connected_by: string | null;
  created_at?: string;
  updated_at?: string;
}

interface AppointmentRow {
  id: string;
  account_id: string;
  staff_id: string;
  service_id: string;
  starts_at: string;
  ends_at: string;
  timezone: string | null;
  status: string;
  external_provider: string | null;
  external_event_id: string | null;
  calendar_sync_status: string | null;
  calendar_sync_error: string | null;
}

interface OutboxEventRow {
  id: string;
  account_id: string;
  appointment_id: string;
  event_type: string;
  payload: Record<string, unknown> | null;
  calendar_attempts: number | null;
  calendar_processed_at: string | null;
  calendar_next_attempt_at: string | null;
  calendar_error: string | null;
  created_at?: string;
}

export interface CalendarOutboxCounters {
  synced: number;
  failed: number;
}

export interface CalendarCronCounters {
  synced: number;
  failed: number;
  watch_renewed: number;
}

interface CalendarOperationOptions {
  now?: Date;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: GoogleFetch;
  isEnabled?: FeatureFlagChecker;
}

async function googleSyncEnabled(
  ctx: EvaluationContext,
  options: CalendarOperationOptions,
): Promise<boolean> {
  return schedulingGoogleSyncEnabled(
    ctx,
    options.isEnabled ? { isEnabled: options.isEnabled } : {},
  );
}

function safeLogError(context: string, fields: Record<string, string | number | null | undefined>): void {
  const safe: Record<string, string | number | null> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== null) safe[key] = value;
  }
  console.error(`[scheduling calendar] ${context}:`, JSON.stringify(safe));
}

export function calendarRetryDelayMs(attempt: number, minMs = 0): number {
  const exponent = Math.max(0, Math.min(10, attempt - 1));
  const base = Math.min(
    CALENDAR_RETRY_BASE_MS * Math.pow(2, exponent),
    CALENDAR_RETRY_MAX_MS,
  );
  return Math.min(CALENDAR_RETRY_MAX_MS, Math.max(base, minMs));
}

export function safeIntegration(row: CalendarIntegrationRow): CalendarIntegrationSafe {
  return {
    id: row.id,
    account_id: row.account_id,
    staff_id: row.staff_id,
    provider: "google",
    provider_account_email: row.provider_account_email ?? null,
    calendar_id: row.calendar_id || "primary",
    token_expires_at: row.token_expires_at ?? null,
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
    status: row.status,
    watch_expires_at: row.watch_expires_at ?? null,
    last_synced_at: row.last_synced_at ?? null,
    last_error: row.last_error ?? null,
    connected_by: row.connected_by ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function errorCodeOf(err: unknown): string {
  if (isGoogleCalendarApiError(err)) return err.code;
  return "internal_error";
}

function retryAfterOf(err: unknown): number {
  if (isGoogleCalendarApiError(err) && err.retryAfterMs) {
    return err.retryAfterMs;
  }
  return 0;
}

// ------------------------------------------------------------
// Integration queries
// ------------------------------------------------------------

export async function listCalendarIntegrations(
  db: SupabaseClient,
  accountId: string,
): Promise<CalendarIntegrationSafe[]> {
  const { data, error } = await db
    .from("calendar_integrations")
    .select(
      "id, account_id, staff_id, provider, provider_account_email, calendar_id, token_expires_at, scopes, status, watch_expires_at, last_synced_at, last_error, connected_by, created_at, updated_at",
    )
    .eq("account_id", accountId)
    .order("created_at", { ascending: true });
  if (error) {
    safeLogError("list integrations failed", {
      accountId,
      code: error.code ?? "error",
    });
    throw new Error("calendar_list_failed");
  }
  const rows = Array.isArray(data) ? (data as unknown as CalendarIntegrationRow[]) : [];
  return rows.map(safeIntegration);
}

async function loadIntegrationForStaff(
  db: SupabaseClient,
  accountId: string,
  staffId: string,
): Promise<
  | { ok: true; integration: CalendarIntegrationRow | null }
  | { ok: false; code: string }
> {
  const { data, error } = await db
    .from("calendar_integrations")
    .select("*")
    .eq("account_id", accountId)
    .eq("staff_id", staffId)
    .eq("provider", "google")
    .maybeSingle();
  if (error) {
    safeLogError("load integration failed", {
      accountId,
      staffId,
      code: error.code ?? "error",
    });
    return { ok: false, code: "integration_lookup_failed" };
  }
  if (!data || typeof data !== "object") return { ok: true, integration: null };
  return { ok: true, integration: data as CalendarIntegrationRow };
}

async function patchIntegration(
  db: SupabaseClient,
  accountId: string,
  integrationId: string,
  patch: Record<string, unknown>,
): Promise<boolean> {
  const { data, error } = await db
    .from("calendar_integrations")
    .update(patch)
    .eq("id", integrationId)
    .eq("account_id", accountId)
    .select("id")
    .maybeSingle();
  if (error) {
    safeLogError("update integration failed", {
      accountId,
      integrationId,
      code: error.code ?? "error",
    });
    return false;
  }
  return Boolean(data);
}

async function markNeedsReauth(
  db: SupabaseClient,
  integration: Pick<CalendarIntegrationRow, "id" | "account_id">,
  nowIso: string,
  code = "needs_reauth",
): Promise<void> {
  await patchIntegration(db, integration.account_id, integration.id, {
    status: "needs_reauth",
    last_error: code.slice(0, 200),
    updated_at: nowIso,
  });
}

// ------------------------------------------------------------
// Access token refresh
// ------------------------------------------------------------

async function refreshIntegrationToken(
  db: SupabaseClient,
  integration: CalendarIntegrationRow,
  options: CalendarOperationOptions & { nowIso: string },
): Promise<
  | { ok: true; accessToken: string; integration: CalendarIntegrationRow }
  | { ok: false; code: string; auth: boolean }
> {
  if (!integration.refresh_token_enc) {
    await markNeedsReauth(db, integration, options.nowIso);
    return { ok: false, code: "needs_reauth", auth: true };
  }
  let refreshToken: string;
  try {
    refreshToken = decryptToken(integration.refresh_token_enc);
  } catch {
    await markNeedsReauth(db, integration, options.nowIso);
    return { ok: false, code: "needs_reauth", auth: true };
  }

  const refreshed = await refreshAccessToken({
    refreshToken,
    env: options.env ?? process.env,
    fetchImpl: options.fetchImpl,
  });
  if (!refreshed.ok) {
    if (
      refreshed.code === "invalid_grant" ||
      refreshed.code === "unauthorized_client" ||
      refreshed.code === "access_denied"
    ) {
      await markNeedsReauth(db, integration, options.nowIso);
      return { ok: false, code: "needs_reauth", auth: true };
    }
    const code =
      refreshed.code === "invalid_client"
        ? "oauth_not_configured"
        : refreshed.code;
    return { ok: false, code, auth: false };
  }

  const now = options.now ?? new Date();
  let accessTokenEnc: string;
  let refreshTokenEnc = integration.refresh_token_enc;
  try {
    accessTokenEnc = encryptToken(refreshed.tokens.accessToken);
    if (refreshed.tokens.refreshToken) {
      refreshTokenEnc = encryptToken(refreshed.tokens.refreshToken);
    }
  } catch {
    return { ok: false, code: "token_encrypt_failed", auth: false };
  }
  const expiresAt = new Date(
    now.getTime() + refreshed.tokens.expiresInSec * 1000,
  ).toISOString();
  const patch: Record<string, unknown> = {
    access_token_enc: accessTokenEnc,
    refresh_token_enc: refreshTokenEnc,
    token_expires_at: expiresAt,
    updated_at: options.nowIso,
  };
  const saved = await patchIntegration(
    db,
    integration.account_id,
    integration.id,
    patch,
  );
  if (!saved) return { ok: false, code: "token_store_failed", auth: false };
  return {
    ok: true,
    accessToken: refreshed.tokens.accessToken,
    integration: {
      ...integration,
      access_token_enc: accessTokenEnc,
      refresh_token_enc: refreshTokenEnc,
      token_expires_at: expiresAt,
      updated_at: options.nowIso,
    },
  };
}

async function ensureAccessToken(
  db: SupabaseClient,
  integration: CalendarIntegrationRow,
  options: CalendarOperationOptions & { nowIso: string; forceRefresh?: boolean },
): Promise<
  | { ok: true; accessToken: string; integration: CalendarIntegrationRow }
  | { ok: false; code: string; auth: boolean }
> {
  if (integration.status !== "connected") {
    return {
      ok: false,
      code: integration.status === "needs_reauth" ? "needs_reauth" : "calendar_not_connected",
      auth: integration.status === "needs_reauth",
    };
  }
  const now = options.now ?? new Date();
  const expiresMs = integration.token_expires_at
    ? Date.parse(integration.token_expires_at)
    : Number.NaN;
  const useCached =
    !options.forceRefresh &&
    Boolean(integration.access_token_enc) &&
    Number.isFinite(expiresMs) &&
    expiresMs > now.getTime() + 60_000;
  if (useCached && integration.access_token_enc) {
    try {
      const accessToken = decryptToken(integration.access_token_enc);
      if (accessToken) {
        return { ok: true, accessToken, integration };
      }
    } catch {
      // Fall through to refresh the token.
    }
  }
  return refreshIntegrationToken(db, integration, options);
}

// ------------------------------------------------------------
// Busy pull
// ------------------------------------------------------------

interface BusySyncResult {
  ok: boolean;
  code?: string;
  full_resync?: boolean;
  blocks?: number;
}

async function loadOwnEventIds(
  db: SupabaseClient,
  accountId: string,
): Promise<Set<string>> {
  const { data, error } = await db
    .from("appointments")
    .select("external_event_id")
    .eq("account_id", accountId)
    .eq("external_provider", "google");
  if (error) return new Set();
  const ids = new Set<string>();
  for (const row of (Array.isArray(data) ? data : []) as Array<{ external_event_id?: unknown }>) {
    if (typeof row.external_event_id === "string" && row.external_event_id) {
      ids.add(row.external_event_id);
    }
  }
  return ids;
}

async function listAllGoogleEvents(args: {
  accessToken: string;
  calendarId: string;
  syncToken?: string | null;
  timeMin?: string;
  timeMax?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: GoogleFetch;
}): Promise<{
  items: GoogleCalendarEvent[];
  nextSyncToken: string | null;
  usedSyncToken: boolean;
}> {
  const items: GoogleCalendarEvent[] = [];
  let pageToken: string | null = null;
  let nextSyncToken: string | null = null;
  const usedSyncToken = Boolean(args.syncToken);
  for (let page = 0; page < CALENDAR_MAX_LIST_PAGES; page += 1) {
    const result = await listEvents({
      accessToken: args.accessToken,
      calendarId: args.calendarId,
      syncToken: usedSyncToken ? args.syncToken : null,
      timeMin: usedSyncToken ? undefined : args.timeMin,
      timeMax: usedSyncToken ? undefined : args.timeMax,
      pageToken,
      env: args.env,
      fetchImpl: args.fetchImpl,
    });
    items.push(...result.items);
    if (result.nextSyncToken) nextSyncToken = result.nextSyncToken;
    if (!result.nextPageToken) break;
    pageToken = result.nextPageToken;
  }
  return { items, nextSyncToken, usedSyncToken };
}

async function replaceBusyBlocks(
  db: SupabaseClient,
  args: {
    accountId: string;
    integrationId: string;
    intervals: Array<{ external_event_id: string; starts_at: string; ends_at: string }>;
    nowIso: string;
  },
): Promise<boolean> {
  const del = await db
    .from("calendar_busy_blocks")
    .delete()
    .eq("account_id", args.accountId)
    .eq("integration_id", args.integrationId);
  if (del.error) return false;
  if (args.intervals.length === 0) return true;
  const rows = args.intervals.map((interval) => ({
    account_id: args.accountId,
    integration_id: args.integrationId,
    external_event_id: interval.external_event_id,
    starts_at: interval.starts_at,
    ends_at: interval.ends_at,
    updated_at: args.nowIso,
  }));
  const ins = await db.from("calendar_busy_blocks").insert(rows);
  return !ins.error;
}

async function applyIncrementalBusyBlocks(
  db: SupabaseClient,
  args: {
    accountId: string;
    integrationId: string;
    changedEventIds: string[];
    intervals: Array<{ external_event_id: string; starts_at: string; ends_at: string }>;
    nowIso: string;
  },
): Promise<boolean> {
  if (args.changedEventIds.length > 0) {
    for (let i = 0; i < args.changedEventIds.length; i += 100) {
      const chunk = args.changedEventIds.slice(i, i + 100);
      const del = await db
        .from("calendar_busy_blocks")
        .delete()
        .eq("account_id", args.accountId)
        .eq("integration_id", args.integrationId)
        .in("external_event_id", chunk);
      if (del.error) return false;
    }
  }
  if (args.intervals.length === 0) return true;
  const rows = args.intervals.map((interval) => ({
    account_id: args.accountId,
    integration_id: args.integrationId,
    external_event_id: interval.external_event_id,
    starts_at: interval.starts_at,
    ends_at: interval.ends_at,
    updated_at: args.nowIso,
  }));
  const ins = await db.from("calendar_busy_blocks").insert(rows);
  return !ins.error;
}

export async function syncIntegrationBusyEvents(
  db: SupabaseClient,
  integration: CalendarIntegrationRow,
  options: CalendarOperationOptions = {},
): Promise<BusySyncResult> {
  const env = options.env ?? process.env;
  if (!(await googleSyncEnabled({ accountId: integration.account_id }, options))) {
    return { ok: false, code: "disabled" };
  }
  if (integration.status !== "connected") {
    return { ok: false, code: "not_connected" };
  }
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();

  const tokenResult = await ensureAccessToken(db, integration, {
    now,
    nowIso,
    env,
    fetchImpl: options.fetchImpl,
  });
  if (!tokenResult.ok) {
    return { ok: false, code: tokenResult.code };
  }
  let currentIntegration = tokenResult.integration;
  const accessToken = tokenResult.accessToken;

  const ownEventIds = await loadOwnEventIds(db, integration.account_id);
  const timeMin = new Date(
    now.getTime() - CALENDAR_SYNC_PAST_DAYS * 86_400_000,
  ).toISOString();
  const timeMax = new Date(
    now.getTime() + CALENDAR_SYNC_FUTURE_DAYS * 86_400_000,
  ).toISOString();

  let fullResync = false;
  let listed: {
    items: GoogleCalendarEvent[];
    nextSyncToken: string | null;
    usedSyncToken: boolean;
  };
  try {
    if (currentIntegration.sync_token) {
      try {
        listed = await listAllGoogleEvents({
          accessToken,
          calendarId: currentIntegration.calendar_id || "primary",
          syncToken: currentIntegration.sync_token,
          env,
          fetchImpl: options.fetchImpl,
        });
      } catch (err) {
        if (isGoogleCalendarApiError(err) && err.code === "gone") {
          // Expired sync token — clear and perform a full window resync.
          fullResync = true;
          listed = await listAllGoogleEvents({
            accessToken,
            calendarId: currentIntegration.calendar_id || "primary",
            timeMin,
            timeMax,
            env,
            fetchImpl: options.fetchImpl,
          });
        } else if (isGoogleCalendarApiError(err) && err.code === "needs_reauth") {
          // Try one forced token refresh before giving up.
          const refreshed = await ensureAccessToken(db, currentIntegration, {
            now,
            nowIso,
            env,
            fetchImpl: options.fetchImpl,
            forceRefresh: true,
          });
          if (!refreshed.ok) return { ok: false, code: refreshed.code };
          currentIntegration = refreshed.integration;
          listed = await listAllGoogleEvents({
            accessToken: refreshed.accessToken,
            calendarId: currentIntegration.calendar_id || "primary",
            timeMin,
            timeMax,
            env,
            fetchImpl: options.fetchImpl,
          });
        } else {
          throw err;
        }
      }
    } else {
      listed = await listAllGoogleEvents({
        accessToken,
        calendarId: currentIntegration.calendar_id || "primary",
        timeMin,
        timeMax,
        env,
        fetchImpl: options.fetchImpl,
      });
    }
  } catch (err) {
    const code = errorCodeOf(err);
    if (isGoogleCalendarApiError(err) && err.code === "needs_reauth") {
      await markNeedsReauth(db, integration, nowIso);
    } else {
      await patchIntegration(db, integration.account_id, integration.id, {
        last_error: code.slice(0, 200),
        updated_at: nowIso,
      });
    }
    safeLogError("busy sync failed", {
      accountId: integration.account_id,
      integrationId: integration.id,
      code,
    });
    return { ok: false, code };
  }

  const intervals = extractBusyIntervals(listed.items, {
    accountId: integration.account_id,
    ownEventIds,
  });
  const useIncremental = listed.usedSyncToken && !fullResync;
  let stored: boolean;
  if (useIncremental) {
    const changedIds = new Set<string>();
    for (const item of listed.items) {
      if (typeof item.id === "string" && item.id.trim() !== "") {
        changedIds.add(item.id.trim());
      }
    }
    stored = await applyIncrementalBusyBlocks(db, {
      accountId: integration.account_id,
      integrationId: integration.id,
      changedEventIds: [...changedIds],
      intervals,
      nowIso,
    });
  } else {
    stored = await replaceBusyBlocks(db, {
      accountId: integration.account_id,
      integrationId: integration.id,
      intervals,
      nowIso,
    });
  }
  if (!stored) {
    await patchIntegration(db, integration.account_id, integration.id, {
      last_error: "busy_store_failed",
      updated_at: nowIso,
    });
    return { ok: false, code: "busy_store_failed" };
  }

  const nextSyncToken = listed.nextSyncToken ?? currentIntegration.sync_token;
  const updated = await patchIntegration(
    db,
    integration.account_id,
    integration.id,
    {
      status: "connected",
      last_synced_at: nowIso,
      sync_token: nextSyncToken,
      sync_requested_at: null,
      last_error: null,
      updated_at: nowIso,
    },
  );
  if (!updated) return { ok: false, code: "integration_update_failed" };
  return { ok: true, full_resync: fullResync, blocks: intervals.length };
}

// ------------------------------------------------------------
// Outbox push
// ------------------------------------------------------------

async function loadOutboxDueEvents(
  db: SupabaseClient,
  nowIso: string,
  limit: number,
): Promise<OutboxEventRow[]> {
  const typeList = [...CALENDAR_OUTBOX_EVENT_TYPES];
  const dueUnscheduled = await db
    .from("appointment_events")
    .select("*")
    .is("calendar_processed_at", null)
    .in("event_type", typeList)
    .is("calendar_next_attempt_at", null)
    .order("created_at", { ascending: true })
    .limit(limit);
  const dueScheduled = await db
    .from("appointment_events")
    .select("*")
    .is("calendar_processed_at", null)
    .in("event_type", typeList)
    .lte("calendar_next_attempt_at", nowIso)
    .order("created_at", { ascending: true })
    .limit(limit);
  const errors = [dueUnscheduled.error, dueScheduled.error].filter(Boolean);
  if (errors.length > 0) {
    safeLogError("list outbox failed", {
      code: (errors[0]?.code as string | undefined) ?? "error",
    });
    return [];
  }
  const merged = new Map<string, OutboxEventRow>();
  for (const list of [dueUnscheduled.data, dueScheduled.data]) {
    for (const row of (Array.isArray(list) ? list : []) as unknown as OutboxEventRow[]) {
      if (row && typeof row.id === "string") merged.set(row.id, row);
    }
  }
  return [...merged.values()]
    .sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? ""))
    .slice(0, limit);
}

async function claimOutboxEvent(
  db: SupabaseClient,
  event: OutboxEventRow,
  now: Date,
): Promise<boolean> {
  const previous = typeof event.calendar_attempts === "number" ? event.calendar_attempts : 0;
  const leaseUntil = new Date(
    now.getTime() + CALENDAR_OUTBOX_CLAIM_LEASE_MS,
  ).toISOString();
  const { data, error } = await db
    .from("appointment_events")
    .update({
      calendar_attempts: previous + 1,
      calendar_next_attempt_at: leaseUntil,
    })
    .eq("id", event.id)
    .eq("account_id", event.account_id)
    .eq("calendar_attempts", previous)
    .is("calendar_processed_at", null)
    .select("id")
    .maybeSingle();
  if (error) {
    safeLogError("claim outbox event failed", {
      accountId: event.account_id,
      eventId: event.id,
      code: error.code ?? "error",
    });
    return false;
  }
  return Boolean(data);
}

async function markOutboxProcessed(
  db: SupabaseClient,
  event: OutboxEventRow,
  nowIso: string,
  errorCode: string | null,
): Promise<void> {
  const { error } = await db
    .from("appointment_events")
    .update({
      calendar_processed_at: nowIso,
      calendar_next_attempt_at: null,
      calendar_error: errorCode,
    })
    .eq("id", event.id)
    .eq("account_id", event.account_id);
  if (error) {
    safeLogError("mark outbox processed failed", {
      accountId: event.account_id,
      eventId: event.id,
      code: error.code ?? "error",
    });
  }
}

async function markOutboxRetry(
  db: SupabaseClient,
  event: OutboxEventRow,
  args: {
    attempts: number;
    nextAttemptAt: string;
    errorCode: string;
  },
): Promise<void> {
  const { error } = await db
    .from("appointment_events")
    .update({
      calendar_attempts: args.attempts,
      calendar_processed_at: null,
      calendar_next_attempt_at: args.nextAttemptAt,
      calendar_error: args.errorCode,
    })
    .eq("id", event.id)
    .eq("account_id", event.account_id)
    .is("calendar_processed_at", null);
  if (error) {
    safeLogError("mark outbox retry failed", {
      accountId: event.account_id,
      eventId: event.id,
      code: error.code ?? "error",
    });
  }
}

async function updateAppointment(
  db: SupabaseClient,
  accountId: string,
  appointmentId: string,
  patch: Record<string, unknown>,
): Promise<boolean> {
  const { data, error } = await db
    .from("appointments")
    .update(patch)
    .eq("id", appointmentId)
    .eq("account_id", accountId)
    .select("id")
    .maybeSingle();
  if (error) {
    safeLogError("update appointment failed", {
      accountId,
      appointmentId,
      code: error.code ?? "error",
    });
    return false;
  }
  return Boolean(data);
}

async function insertCalendarAuditEvent(
  db: SupabaseClient,
  args: {
    accountId: string;
    appointmentId: string;
    eventType: "calendar_synced" | "calendar_failed";
    payload: Record<string, unknown>;
    nowIso: string;
  },
): Promise<void> {
  const { error } = await db.from("appointment_events").insert({
    account_id: args.accountId,
    appointment_id: args.appointmentId,
    event_type: args.eventType,
    actor_type: "system",
    payload: args.payload,
    calendar_processed_at: args.nowIso,
  });
  if (error) {
    safeLogError("calendar audit event failed", {
      accountId: args.accountId,
      appointmentId: args.appointmentId,
      eventType: args.eventType,
      code: error.code ?? "error",
    });
  }
}

async function loadAppointment(
  db: SupabaseClient,
  accountId: string,
  appointmentId: string,
): Promise<
  | { ok: true; appointment: AppointmentRow | null }
  | { ok: false; code: string }
> {
  const { data, error } = await db
    .from("appointments")
    .select("*")
    .eq("id", appointmentId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) {
    return { ok: false, code: "appointment_lookup_failed" };
  }
  if (!data || typeof data !== "object") {
    return { ok: true, appointment: null };
  }
  return { ok: true, appointment: data as AppointmentRow };
}

async function loadServiceName(
  db: SupabaseClient,
  accountId: string,
  serviceId: string,
): Promise<string | null> {
  const { data, error } = await db
    .from("scheduling_services")
    .select("name")
    .eq("id", serviceId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error || !data || typeof data !== "object") return null;
  const name = (data as { name?: unknown }).name;
  return typeof name === "string" && name.trim() !== "" ? name.trim() : null;
}

type EventOutcome = "synced" | "failed" | "skipped";

async function failOutboxEvent(
  db: SupabaseClient,
  args: {
    event: OutboxEventRow;
    appointment: AppointmentRow;
    attempts: number;
    code: string;
    retryAfterMs: number;
    now: Date;
    nowIso: string;
  },
): Promise<"failed"> {
  const terminal = args.attempts >= CALENDAR_OUTBOX_MAX_ATTEMPTS;
  if (terminal) {
    await markOutboxProcessed(db, args.event, args.nowIso, args.code);
    await updateAppointment(db, args.appointment.account_id, args.appointment.id, {
      calendar_sync_status: "failed",
      calendar_sync_error: args.code.slice(0, 200),
      updated_at: args.nowIso,
    });
    await insertCalendarAuditEvent(db, {
      accountId: args.appointment.account_id,
      appointmentId: args.appointment.id,
      eventType: "calendar_failed",
      payload: {
        source_event_type: args.event.event_type,
        code: args.code,
        attempts: args.attempts,
      },
      nowIso: args.nowIso,
    });
  } else {
    const delay = calendarRetryDelayMs(args.attempts, args.retryAfterMs);
    const nextAttemptAt = new Date(args.now.getTime() + delay).toISOString();
    await markOutboxRetry(db, args.event, {
      attempts: args.attempts,
      nextAttemptAt,
      errorCode: args.code,
    });
    await updateAppointment(db, args.appointment.account_id, args.appointment.id, {
      calendar_sync_status: "pending",
      calendar_sync_error: args.code.slice(0, 200),
      updated_at: args.nowIso,
    });
  }
  safeLogError("outbox event failed", {
    accountId: args.event.account_id,
    appointmentId: args.event.appointment_id,
    eventId: args.event.id,
    code: args.code,
    attempts: args.attempts,
    terminal: terminal ? 1 : 0,
  });
  return "failed";
}

async function processSingleOutboxEvent(
  db: SupabaseClient,
  event: OutboxEventRow,
  options: CalendarOperationOptions,
): Promise<EventOutcome> {
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const nowIso = now.toISOString();
  const attempts =
    (typeof event.calendar_attempts === "number" ? event.calendar_attempts : 0) + 1;

  const apptResult = await loadAppointment(
    db,
    event.account_id,
    event.appointment_id,
  );
  if (!apptResult.ok) {
    await failOutboxEvent(db, {
      event,
      appointment: {
        id: event.appointment_id,
        account_id: event.account_id,
        staff_id: "",
        service_id: "",
        starts_at: "",
        ends_at: "",
        timezone: null,
        status: "confirmed",
        external_provider: null,
        external_event_id: null,
        calendar_sync_status: "pending",
        calendar_sync_error: null,
      },
      attempts,
      code: apptResult.code,
      retryAfterMs: 0,
      now,
      nowIso,
    });
    return "failed";
  }
  const appointment = apptResult.appointment;
  if (!appointment) {
    await markOutboxProcessed(db, event, nowIso, "appointment_not_found");
    return "skipped";
  }

  // --- Cancellation: delete the mirrored event, clear busy/link ---
  if (event.event_type === "cancelled") {
    if (
      appointment.external_provider === "google" &&
      appointment.external_event_id
    ) {
      const integrationResult = await loadIntegrationForStaff(
        db,
        appointment.account_id,
        appointment.staff_id,
      );
      if (!integrationResult.ok) {
        return failOutboxEvent(db, {
          event,
          appointment,
          attempts,
          code: integrationResult.code,
          retryAfterMs: 0,
          now,
          nowIso,
        });
      }
      const integration = integrationResult.integration;
      if (!integration || integration.status !== "connected") {
        await updateAppointment(db, appointment.account_id, appointment.id, {
          external_provider: null,
          external_event_id: null,
          calendar_sync_status: "not_applicable",
          calendar_sync_error: null,
          updated_at: nowIso,
        });
        await markOutboxProcessed(db, event, nowIso, null);
        return "synced";
      }
      const tokenResult = await ensureAccessToken(db, integration, {
        now,
        nowIso,
        env,
        fetchImpl: options.fetchImpl,
      });
      if (!tokenResult.ok) {
        return failOutboxEvent(db, {
          event,
          appointment,
          attempts,
          code: tokenResult.code,
          retryAfterMs: 0,
          now,
          nowIso,
        });
      }
      try {
        await deleteEvent({
          accessToken: tokenResult.accessToken,
          calendarId: tokenResult.integration.calendar_id || "primary",
          eventId: appointment.external_event_id,
          env,
          fetchImpl: options.fetchImpl,
        });
      } catch (err) {
        if (isGoogleCalendarApiError(err) && err.code === "needs_reauth") {
          await markNeedsReauth(db, integration, nowIso);
        }
        return failOutboxEvent(db, {
          event,
          appointment,
          attempts,
          code: errorCodeOf(err),
          retryAfterMs: retryAfterOf(err),
          now,
          nowIso,
        });
      }
    }
    await updateAppointment(db, appointment.account_id, appointment.id, {
      external_provider: null,
      external_event_id: null,
      calendar_sync_status: "not_applicable",
      calendar_sync_error: null,
      updated_at: nowIso,
    });
    await markOutboxProcessed(db, event, nowIso, null);
    await insertCalendarAuditEvent(db, {
      accountId: appointment.account_id,
      appointmentId: appointment.id,
      eventType: "calendar_synced",
      payload: { action: "cancelled_deleted" },
      nowIso,
    });
    return "synced";
  }

  // --- Booked / rescheduled / deposit_paid: insert or patch mirror event ---
  if (appointment.status !== "confirmed" && appointment.status !== "pending_payment") {
    await markOutboxProcessed(db, event, nowIso, null);
    return "skipped";
  }

  const integrationResult = await loadIntegrationForStaff(
    db,
    appointment.account_id,
    appointment.staff_id,
  );
  if (!integrationResult.ok) {
    return failOutboxEvent(db, {
      event,
      appointment,
      attempts,
      code: integrationResult.code,
      retryAfterMs: 0,
      now,
      nowIso,
    });
  }
  const integration = integrationResult.integration;
  if (
    !integration ||
    integration.status === "revoked" ||
    integration.status === "disconnected"
  ) {
    await updateAppointment(db, appointment.account_id, appointment.id, {
      calendar_sync_status: "not_applicable",
      calendar_sync_error: null,
      updated_at: nowIso,
    });
    await markOutboxProcessed(db, event, nowIso, null);
    return "synced";
  }
  if (integration.status !== "connected") {
    return failOutboxEvent(db, {
      event,
      appointment,
      attempts,
      code: integration.status === "needs_reauth" ? "needs_reauth" : "calendar_error",
      retryAfterMs: 0,
      now,
      nowIso,
    });
  }

  const tokenResult = await ensureAccessToken(db, integration, {
    now,
    nowIso,
    env,
    fetchImpl: options.fetchImpl,
  });
  if (!tokenResult.ok) {
    return failOutboxEvent(db, {
      event,
      appointment,
      attempts,
      code: tokenResult.code,
      retryAfterMs: 0,
      now,
      nowIso,
    });
  }
  let accessToken = tokenResult.accessToken;
  let currentIntegration = tokenResult.integration;

  let existingEventId: string | null =
    appointment.external_provider === "google" && appointment.external_event_id
      ? appointment.external_event_id
      : null;

  // Staff moved on reschedule: best-effort delete on the old calendar.
  const payload = event.payload && typeof event.payload === "object" ? event.payload : {};
  const oldStaffId =
    typeof payload.old_staff_id === "string" ? payload.old_staff_id : null;
  if (
    event.event_type === "rescheduled" &&
    oldStaffId &&
    oldStaffId !== appointment.staff_id &&
    existingEventId
  ) {
    const oldIntegrationResult = await loadIntegrationForStaff(
      db,
      appointment.account_id,
      oldStaffId,
    );
    if (oldIntegrationResult.ok && oldIntegrationResult.integration) {
      const oldIntegration = oldIntegrationResult.integration;
      if (oldIntegration.status === "connected" && oldIntegration.id !== integration.id) {
        const oldToken = await ensureAccessToken(db, oldIntegration, {
          now,
          nowIso,
          env,
          fetchImpl: options.fetchImpl,
        });
        if (oldToken.ok) {
          try {
            await deleteEvent({
              accessToken: oldToken.accessToken,
              calendarId: oldToken.integration.calendar_id || "primary",
              eventId: existingEventId,
              env,
              fetchImpl: options.fetchImpl,
            });
          } catch (err) {
            safeLogError("old calendar delete failed", {
              accountId: appointment.account_id,
              appointmentId: appointment.id,
              code: errorCodeOf(err),
            });
            if (isGoogleCalendarApiError(err) && err.code === "needs_reauth") {
              await markNeedsReauth(db, oldIntegration, nowIso);
            }
          }
        }
      }
    }
    existingEventId = null;
  }

  const serviceName = await loadServiceName(
    db,
    appointment.account_id,
    appointment.service_id,
  );
  const eventPayload = {
    appointmentId: appointment.id,
    accountId: appointment.account_id,
    startsAt: appointment.starts_at,
    endsAt: appointment.ends_at,
    timezone: appointment.timezone,
    summary: serviceName ? `Cita: ${serviceName}` : "Cita",
  };
  const calendarId = currentIntegration.calendar_id || "primary";
  const deterministicId = googleEventIdForAppointment(appointment.id);

  const runWrite = async (token: string): Promise<{ id: string }> => {
    if (existingEventId) {
      try {
        return await patchEvent({
          accessToken: token,
          calendarId,
          eventId: existingEventId,
          payload: eventPayload,
          env,
          fetchImpl: options.fetchImpl,
        });
      } catch (err) {
        if (isGoogleCalendarApiError(err) && err.code === "not_found") {
          // Externally deleted — recreate idempotently.
          return await insertEvent({
            accessToken: token,
            calendarId,
            payload: eventPayload,
            eventId: deterministicId,
            env,
            fetchImpl: options.fetchImpl,
          });
        }
        throw err;
      }
    }
    try {
      return await insertEvent({
        accessToken: token,
        calendarId,
        payload: eventPayload,
        eventId: deterministicId,
        env,
        fetchImpl: options.fetchImpl,
      });
    } catch (err) {
      if (isGoogleCalendarApiError(err) && err.code === "conflict") {
        // A previous attempt inserted the deterministic id but the
        // response was lost — converge by patching it.
        return await patchEvent({
          accessToken: token,
          calendarId,
          eventId: deterministicId,
          payload: eventPayload,
          env,
          fetchImpl: options.fetchImpl,
        });
      }
      throw err;
    }
  };

  let written: { id: string };
  try {
    written = await runWrite(accessToken);
  } catch (err) {
    if (isGoogleCalendarApiError(err) && err.code === "needs_reauth") {
      const refreshed = await ensureAccessToken(db, currentIntegration, {
        now,
        nowIso,
        env,
        fetchImpl: options.fetchImpl,
        forceRefresh: true,
      });
      if (!refreshed.ok) {
        return failOutboxEvent(db, {
          event,
          appointment,
          attempts,
          code: refreshed.code,
          retryAfterMs: 0,
          now,
          nowIso,
        });
      }
      currentIntegration = refreshed.integration;
      accessToken = refreshed.accessToken;
      try {
        written = await runWrite(accessToken);
      } catch (retryErr) {
        if (isGoogleCalendarApiError(retryErr) && retryErr.code === "needs_reauth") {
          await markNeedsReauth(db, currentIntegration, nowIso);
        }
        return failOutboxEvent(db, {
          event,
          appointment,
          attempts,
          code: errorCodeOf(retryErr),
          retryAfterMs: retryAfterOf(retryErr),
          now,
          nowIso,
        });
      }
    } else {
      return failOutboxEvent(db, {
        event,
        appointment,
        attempts,
        code: errorCodeOf(err),
        retryAfterMs: retryAfterOf(err),
        now,
        nowIso,
      });
    }
  }

  await updateAppointment(db, appointment.account_id, appointment.id, {
    external_provider: "google",
    external_event_id: written.id,
    calendar_sync_status: "synced",
    calendar_sync_error: null,
    updated_at: nowIso,
  });
  await markOutboxProcessed(db, event, nowIso, null);
  await insertCalendarAuditEvent(db, {
    accountId: appointment.account_id,
    appointmentId: appointment.id,
    eventType: "calendar_synced",
    payload: {
      action: existingEventId ? "updated" : "created",
      source_event_type: event.event_type,
    },
    nowIso,
  });
  return "synced";
}

export async function processCalendarOutbox(
  db: SupabaseClient,
  options: CalendarOperationOptions & { batchSize?: number } = {},
): Promise<CalendarOutboxCounters> {
  const counters: CalendarOutboxCounters = { synced: 0, failed: 0 };
  const env = options.env ?? process.env;
  if (!(await googleSyncEnabled({}, options))) return counters;
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const batchSize = Math.max(1, options.batchSize ?? CALENDAR_OUTBOX_BATCH_SIZE);
  const due = await loadOutboxDueEvents(db, nowIso, batchSize);
  for (const event of due) {
    if (
      !(await googleSyncEnabled({ accountId: event.account_id }, options))
    ) {
      continue;
    }
    const claimed = await claimOutboxEvent(db, event, now);
    if (!claimed) continue;
    let outcome: EventOutcome;
    try {
      outcome = await processSingleOutboxEvent(db, event, {
        ...options,
        now,
        env,
      });
    } catch (err) {
      const apptResult = await loadAppointment(
        db,
        event.account_id,
        event.appointment_id,
      );
      if (apptResult.ok && apptResult.appointment) {
        outcome = await failOutboxEvent(db, {
          event,
          appointment: apptResult.appointment,
          attempts:
            (typeof event.calendar_attempts === "number"
              ? event.calendar_attempts
              : 0) + 1,
          code: errorCodeOf(err),
          retryAfterMs: retryAfterOf(err),
          now,
          nowIso,
        });
      } else {
        await markOutboxProcessed(db, event, nowIso, errorCodeOf(err));
        outcome = "failed";
      }
    }
    if (outcome === "synced") counters.synced += 1;
    else if (outcome === "failed") counters.failed += 1;
  }
  return counters;
}

// ------------------------------------------------------------
// Watch renewal
// ------------------------------------------------------------

export async function createWatchForIntegration(
  db: SupabaseClient,
  integration: CalendarIntegrationRow,
  options: CalendarOperationOptions = {},
): Promise<boolean> {
  const env = options.env ?? process.env;
  if (!(await googleSyncEnabled({ accountId: integration.account_id }, options))) {
    return false;
  }
  const webhookUrl = resolveWebhookUrl(env);
  if (!webhookUrl) return false;
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const tokenResult = await ensureAccessToken(db, integration, {
    now,
    nowIso,
    env,
    fetchImpl: options.fetchImpl,
  });
  if (!tokenResult.ok) return false;
  const accessToken = tokenResult.accessToken;
  const current = tokenResult.integration;
  const channel = generateWatchChannel();
  try {
    const created = await createWatchChannel({
      accessToken,
      calendarId: current.calendar_id || "primary",
      channelId: channel.channelId,
      token: channel.token,
      webhookUrl,
      now,
      env,
      fetchImpl: options.fetchImpl,
    });
    if (current.watch_channel_id && current.watch_resource_id) {
      await stopWatchChannel({
        accessToken,
        channelId: current.watch_channel_id,
        resourceId: current.watch_resource_id,
        env,
        fetchImpl: options.fetchImpl,
      });
    }
    const saved = await patchIntegration(db, integration.account_id, integration.id, {
      watch_channel_id: created.channelId,
      watch_resource_id: created.resourceId,
      watch_token_hash: channel.tokenHash,
      watch_expires_at: created.expiresAt,
      updated_at: nowIso,
    });
    return saved;
  } catch (err) {
    const code = errorCodeOf(err);
    if (isGoogleCalendarApiError(err) && err.code === "needs_reauth") {
      await markNeedsReauth(db, integration, nowIso);
    } else {
      await patchIntegration(db, integration.account_id, integration.id, {
        last_error: code.slice(0, 200),
        updated_at: nowIso,
      });
    }
    safeLogError("watch creation failed", {
      accountId: integration.account_id,
      integrationId: integration.id,
      code,
    });
    return false;
  }
}

export async function renewExpiringWatches(
  db: SupabaseClient,
  options: CalendarOperationOptions & { batchSize?: number } = {},
): Promise<number> {
  const env = options.env ?? process.env;
  if (!(await googleSyncEnabled({}, options))) return 0;
  const webhookUrl = resolveWebhookUrl(env);
  if (!webhookUrl) return 0;
  const now = options.now ?? new Date();
  const limit = Math.max(1, options.batchSize ?? CALENDAR_BUSY_SYNC_BATCH_SIZE);

  const { data, error } = await db
    .from("calendar_integrations")
    .select("*")
    .eq("status", "connected")
    .limit(limit * 2);
  if (error) {
    safeLogError("list watch integrations failed", {
      code: error.code ?? "error",
    });
    return 0;
  }
  const rows = (Array.isArray(data) ? data : []) as unknown as CalendarIntegrationRow[];
  const due = rows
    .filter((row) => watchNeedsRenewal(row.watch_expires_at, now))
    .slice(0, limit);
  let renewed = 0;
  for (const integration of due) {
    const created = await createWatchForIntegration(db, integration, {
      ...options,
      now,
      env,
    });
    if (created) renewed += 1;
  }
  return renewed;
}

// ------------------------------------------------------------
// Cron orchestration
// ------------------------------------------------------------

export async function processCalendarSyncCron(
  db: SupabaseClient,
  options: CalendarOperationOptions & { batchSize?: number } = {},
): Promise<CalendarCronCounters> {
  const env = options.env ?? process.env;
  const zeros: CalendarCronCounters = { synced: 0, failed: 0, watch_renewed: 0 };
  if (!(await googleSyncEnabled({}, options))) return zeros;
  const now = options.now ?? new Date();

  const outbox = await processCalendarOutbox(db, { ...options, now, env });

  let busySynced = 0;
  let busyFailed = 0;
  const staleBefore = new Date(
    now.getTime() - CALENDAR_BUSY_SYNC_INTERVAL_MS,
  ).toISOString();
  const { data, error } = await db
    .from("calendar_integrations")
    .select("*")
    .eq("status", "connected")
    .limit(CALENDAR_BUSY_SYNC_BATCH_SIZE * 2);
  if (error) {
    safeLogError("list busy sync integrations failed", {
      code: error.code ?? "error",
    });
  } else {
    const rows = (Array.isArray(data) ? data : []) as unknown as CalendarIntegrationRow[];
    const due = rows
      .filter((row) => {
        if (row.sync_requested_at) return true;
        if (!row.last_synced_at) return true;
        const syncedMs = Date.parse(row.last_synced_at);
        if (!Number.isFinite(syncedMs)) return true;
        return syncedMs <= Date.parse(staleBefore);
      })
      .slice(0, CALENDAR_BUSY_SYNC_BATCH_SIZE);
    for (const integration of due) {
      const result = await syncIntegrationBusyEvents(db, integration, {
        now,
        env,
        fetchImpl: options.fetchImpl,
      });
      if (result.ok) busySynced += 1;
      else busyFailed += 1;
    }
  }

  const watchRenewed = await renewExpiringWatches(db, {
    now,
    env,
    fetchImpl: options.fetchImpl,
  });

  return {
    synced: outbox.synced + busySynced,
    failed: outbox.failed + busyFailed,
    watch_renewed: watchRenewed,
  };
}

// ------------------------------------------------------------
// Connect / disconnect helpers used by OAuth routes
// ------------------------------------------------------------

export type UpsertIntegrationResult =
  | { ok: true; integration: CalendarIntegrationRow }
  | { ok: false; code: string };

export async function upsertGoogleIntegration(
  db: SupabaseClient,
  args: {
    accountId: string;
    staffId: string;
    providerAccountEmail: string | null;
    calendarId: string;
    accessToken: string;
    refreshToken: string | null;
    expiresInSec: number;
    scopes: readonly string[];
    connectedBy: string;
    now?: Date;
  },
): Promise<UpsertIntegrationResult> {
  const now = args.now ?? new Date();
  const nowIso = now.toISOString();
  const { data: existingData, error: existingError } = await db
    .from("calendar_integrations")
    .select("*")
    .eq("account_id", args.accountId)
    .eq("staff_id", args.staffId)
    .eq("provider", "google")
    .maybeSingle();
  if (existingError) {
    safeLogError("upsert integration lookup failed", {
      accountId: args.accountId,
      staffId: args.staffId,
      code: existingError.code ?? "error",
    });
    return { ok: false, code: "integration_lookup_failed" };
  }
  const existing =
    existingData && typeof existingData === "object"
      ? (existingData as CalendarIntegrationRow)
      : null;

  let accessTokenEnc: string;
  let refreshTokenEnc: string | null = existing?.refresh_token_enc ?? null;
  try {
    accessTokenEnc = encryptToken(args.accessToken);
    if (args.refreshToken) {
      refreshTokenEnc = encryptToken(args.refreshToken);
    }
  } catch {
    return { ok: false, code: "token_encrypt_failed" };
  }
  if (!refreshTokenEnc) {
    return { ok: false, code: "missing_refresh_token" };
  }

  const tokenExpiresAt = new Date(
    now.getTime() + Math.max(1, args.expiresInSec) * 1000,
  ).toISOString();
  const basePatch: Record<string, unknown> = {
    provider_account_email:
      args.providerAccountEmail ?? existing?.provider_account_email ?? null,
    calendar_id: args.calendarId || "primary",
    access_token_enc: accessTokenEnc,
    refresh_token_enc: refreshTokenEnc,
    token_expires_at: tokenExpiresAt,
    scopes: [...args.scopes],
    status: "connected",
    watch_channel_id: null,
    watch_resource_id: null,
    watch_token_hash: null,
    watch_expires_at: null,
    sync_token: null,
    sync_requested_at: null,
    last_synced_at: null,
    last_error: null,
    connected_by: args.connectedBy,
    updated_at: nowIso,
  };

  if (existing) {
    const { data, error } = await db
      .from("calendar_integrations")
      .update(basePatch)
      .eq("id", existing.id)
      .eq("account_id", args.accountId)
      .select("*")
      .maybeSingle();
    if (error) {
      safeLogError("upsert integration update failed", {
        accountId: args.accountId,
        staffId: args.staffId,
        code: error.code ?? "error",
      });
      return { ok: false, code: "integration_store_failed" };
    }
    const row = (data && typeof data === "object"
      ? (data as CalendarIntegrationRow)
      : ({ ...existing, ...basePatch } as CalendarIntegrationRow));
    return { ok: true, integration: row };
  }

  const insertRow = {
    account_id: args.accountId,
    staff_id: args.staffId,
    provider: "google",
    ...basePatch,
  };
  const { data, error } = await db
    .from("calendar_integrations")
    .insert(insertRow)
    .select("*")
    .maybeSingle();
  if (error) {
    safeLogError("upsert integration insert failed", {
      accountId: args.accountId,
      staffId: args.staffId,
      code: error.code ?? "error",
    });
    return { ok: false, code: "integration_store_failed" };
  }
  if (!data || typeof data !== "object") {
    return { ok: false, code: "integration_store_failed" };
  }
  return { ok: true, integration: data as CalendarIntegrationRow };
}

export async function disconnectGoogleIntegration(
  db: SupabaseClient,
  args: {
    accountId: string;
    staffId: string;
    now?: Date;
    env?: NodeJS.ProcessEnv;
    fetchImpl?: GoogleFetch;
  },
): Promise<{ ok: true; integrationId: string; status: "revoked" } | { ok: false; code: string }> {
  const now = args.now ?? new Date();
  const nowIso = now.toISOString();
  const env = args.env ?? process.env;
  const integrationResult = await loadIntegrationForStaff(
    db,
    args.accountId,
    args.staffId,
  );
  if (!integrationResult.ok) return { ok: false, code: integrationResult.code };
  const integration = integrationResult.integration;
  if (!integration) return { ok: false, code: "not_found" };

  // Best-effort revoke + watch stop; never block/local fail on network.
  let tokenForRevoke: string | null = null;
  if (integration.refresh_token_enc) {
    try {
      tokenForRevoke = decryptToken(integration.refresh_token_enc);
    } catch {
      tokenForRevoke = null;
    }
  }
  if (!tokenForRevoke && integration.access_token_enc) {
    try {
      tokenForRevoke = decryptToken(integration.access_token_enc);
    } catch {
      tokenForRevoke = null;
    }
  }
  if (tokenForRevoke) {
    await revokeGoogleToken({ token: tokenForRevoke, fetchImpl: args.fetchImpl });
  }

  if (integration.watch_channel_id && integration.watch_resource_id && integration.access_token_enc) {
    try {
      const accessToken = decryptToken(integration.access_token_enc);
      await stopWatchChannel({
        accessToken,
        channelId: integration.watch_channel_id,
        resourceId: integration.watch_resource_id,
        env,
        fetchImpl: args.fetchImpl,
      });
    } catch {
      // Best effort; busy blocks/tokens are cleared regardless.
    }
  }

  const del = await db
    .from("calendar_busy_blocks")
    .delete()
    .eq("account_id", args.accountId)
    .eq("integration_id", integration.id);
  if (del.error) {
    safeLogError("disconnect clear busy failed", {
      accountId: args.accountId,
      integrationId: integration.id,
      code: del.error.code ?? "error",
    });
  }

  const updated = await patchIntegration(db, args.accountId, integration.id, {
    status: "revoked",
    access_token_enc: null,
    refresh_token_enc: null,
    token_expires_at: null,
    watch_channel_id: null,
    watch_resource_id: null,
    watch_token_hash: null,
    watch_expires_at: null,
    sync_token: null,
    sync_requested_at: null,
    last_synced_at: null,
    last_error: null,
    updated_at: nowIso,
  });
  if (!updated) return { ok: false, code: "integration_update_failed" };
  return { ok: true, integrationId: integration.id, status: "revoked" };
}

export { exchangeCodeForTokens };
