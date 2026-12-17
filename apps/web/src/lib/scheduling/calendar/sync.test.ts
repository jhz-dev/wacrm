import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";
import {
  __resetFeatureFlagsCacheForTests,
  __setFeatureFlagForTests,
} from "@/lib/feature-flags/server";

import { encryptToken } from "./encrypt";
import {
  calendarRetryDelayMs,
  createWatchForIntegration,
  disconnectGoogleIntegration,
  processCalendarOutbox,
  processCalendarSyncCron,
  renewExpiringWatches,
  syncIntegrationBusyEvents,
  upsertGoogleIntegration,
  type CalendarIntegrationRow,
} from "./sync";
import { hashWatchToken } from "./watch";

const ACCOUNT_ID = "acc-1";
const STAFF_ID = "22222222-2222-4222-8222-222222222222";
const APPT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SERVICE_ID = "55555555-5555-4555-8555-555555555555";
const INTEGRATION_ID = "54000000-0000-4000-8000-0000000000a1";
const USER_ID = "33333333-3333-4333-8333-333333333333";

const ENV = {
  GOOGLE_CLIENT_ID: "client-id",
  GOOGLE_CLIENT_SECRET: "client-secret",
  NEXT_PUBLIC_SITE_URL: "https://app.test",
  GOOGLE_CALENDAR_API_BASE: "https://calendar.test/v3",
} as unknown as NodeJS.ProcessEnv;

function makeDb(tables: FakeTables): SupabaseClient {
  return createFakeDb(tables) as unknown as SupabaseClient;
}

const NOW = new Date("2026-12-15T12:00:00.000Z");
const FUTURE = new Date("2026-12-15T13:00:00.000Z").toISOString();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeIntegration(
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    id: INTEGRATION_ID,
    account_id: ACCOUNT_ID,
    staff_id: STAFF_ID,
    provider: "google",
    provider_account_email: "staff@test.com",
    calendar_id: "primary",
    access_token_enc: encryptToken("access-token-1"),
    refresh_token_enc: encryptToken("refresh-token-1"),
    token_expires_at: FUTURE,
    scopes: ["https://www.googleapis.com/auth/calendar.events"],
    status: "connected",
    watch_channel_id: null,
    watch_resource_id: null,
    watch_token_hash: null,
    watch_expires_at: null,
    sync_token: null,
    sync_requested_at: null,
    last_synced_at: NOW.toISOString(),
    last_error: null,
    connected_by: USER_ID,
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
    ...overrides,
  };
}

function makeAppointment(
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    id: APPT_ID,
    account_id: ACCOUNT_ID,
    contact_id: "contact-1",
    conversation_id: null,
    service_id: SERVICE_ID,
    staff_id: STAFF_ID,
    starts_at: "2026-12-20T15:00:00.000Z",
    ends_at: "2026-12-20T15:30:00.000Z",
    blocked_starts_at: "2026-12-20T15:00:00.000Z",
    blocked_ends_at: "2026-12-20T15:30:00.000Z",
    timezone: "America/Bogota",
    status: "confirmed",
    source: "human",
    notes: "PHI-NO-DEBE-SALIR",
    price_cents: null,
    hold_expires_at: null,
    reschedule_count: 0,
    external_provider: null,
    external_event_id: null,
    calendar_sync_status: "pending",
    calendar_sync_error: null,
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
    ...overrides,
  };
}

function makeEvent(
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    id: "evt-out-1",
    account_id: ACCOUNT_ID,
    appointment_id: APPT_ID,
    event_type: "booked",
    actor_type: "human",
    actor_id: null,
    payload: {},
    idempotency_key: null,
    calendar_processed_at: null,
    calendar_attempts: 0,
    calendar_next_attempt_at: null,
    calendar_error: null,
    created_at: NOW.toISOString(),
    ...overrides,
  };
}

function seed(overrides: Partial<FakeTables> = {}): FakeTables {
  return {
    calendar_integrations: [makeIntegration()],
    appointments: [makeAppointment()],
    appointment_events: [makeEvent()],
    scheduling_services: [{ id: SERVICE_ID, account_id: ACCOUNT_ID, name: "Consulta" }],
    calendar_busy_blocks: [],
    ...overrides,
  };
}

beforeEach(() => {
  __resetFeatureFlagsCacheForTests();
  __setFeatureFlagForTests("scheduling_google_sync_enabled", true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  __resetFeatureFlagsCacheForTests();
});

describe("processCalendarOutbox", () => {
  it("is fail-closed when the feature flag is off", async () => {
    const tables = seed();
    const db = makeDb(tables);
    const fetchImpl = vi.fn();
    const result = await processCalendarOutbox(db, {
      now: NOW,
      env: ENV,
      isEnabled: async () => false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ synced: 0, failed: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(tables.appointment_events[0].calendar_processed_at).toBeNull();
  });

  it("pushes a booked appointment idempotently and never sends notes", async () => {
    const tables = seed();
    const db = makeDb(tables);
    const fetchImpl = vi.fn(async () => jsonResponse({ id: "google-evt-1" }));
    const result = await processCalendarOutbox(db, {
      now: NOW,
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ synced: 1, failed: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://calendar.test/v3/calendars/primary/events");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer access-token-1",
    );
    const body = JSON.parse(String(init.body));
    expect(body.id).toMatch(/^[a-v0-9]{5,1024}$/);
    expect(body.summary).toBe("Cita: Consulta");
    expect(body.extendedProperties.private).toEqual({
      chatteoAppointmentId: APPT_ID,
      chatteoAccountId: ACCOUNT_ID,
    });
    expect(String(init.body)).not.toContain("PHI-NO-DEBE-SALIR");

    const appt = tables.appointments[0];
    expect(appt.external_provider).toBe("google");
    expect(appt.external_event_id).toBe("google-evt-1");
    expect(appt.calendar_sync_status).toBe("synced");
    expect(appt.calendar_sync_error).toBeNull();
    const event = tables.appointment_events[0];
    expect(event.calendar_processed_at).toBe(NOW.toISOString());
    expect(event.calendar_attempts).toBe(1);
    expect(
      tables.appointment_events.some(
        (e) => e.event_type === "calendar_synced" && e.appointment_id === APPT_ID,
      ),
    ).toBe(true);

    // Replay of the same outbox event is a no-op (already processed).
    const replay = await processCalendarOutbox(db, {
      now: NOW,
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(replay).toEqual({ synced: 0, failed: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("converges on a duplicate deterministic event id via conflict → patch", async () => {
    const tables = seed();
    const db = makeDb(tables);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: { code: 409 } }, 409))
      .mockResolvedValueOnce(jsonResponse({ id: "deterministic-id" }));
    const result = await processCalendarOutbox(db, {
      now: NOW,
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ synced: 1, failed: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [firstUrl] = fetchImpl.mock.calls[0] as unknown as [string];
    const [secondUrl, secondInit] = fetchImpl.mock.calls[1] as unknown as [
      string,
      RequestInit,
    ];
    expect(firstUrl).toContain("/events");
    expect(secondInit.method).toBe("PATCH");
    expect(secondUrl).toMatch(/\/events\/[a-v0-9]{5,1024}$/);
    expect(tables.appointments[0].calendar_sync_status).toBe("synced");
  });

  it("patches the existing external event on reschedule", async () => {
    const tables = seed({
      appointments: [
        makeAppointment({
          external_provider: "google",
          external_event_id: "existing-evt",
          starts_at: "2026-12-21T15:00:00.000Z",
          ends_at: "2026-12-21T15:30:00.000Z",
        }),
      ],
      appointment_events: [
        makeEvent({
          event_type: "rescheduled",
          payload: { old_staff_id: STAFF_ID, new_staff_id: STAFF_ID },
        }),
      ],
    });
    const db = makeDb(tables);
    const fetchImpl = vi.fn(async () => jsonResponse({ id: "existing-evt" }));
    const result = await processCalendarOutbox(db, {
      now: NOW,
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ synced: 1, failed: 0 });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe("PATCH");
    expect(url).toBe(
      "https://calendar.test/v3/calendars/primary/events/existing-evt",
    );
    expect(JSON.parse(String(init.body)).start.dateTime).toBe(
      "2026-12-21T15:00:00.000Z",
    );
  });

  it("moves the event across staff calendars on reschedule (delete old, insert new)", async () => {
    const OLD_STAFF_ID = "99999999-9999-4999-8999-999999999999";
    const tables = seed({
      calendar_integrations: [
        makeIntegration({
          id: "int-old",
          staff_id: OLD_STAFF_ID,
          calendar_id: "old-cal",
        }),
        makeIntegration({
          id: "int-new",
          staff_id: STAFF_ID,
          calendar_id: "new-cal",
        }),
      ],
      appointments: [
        makeAppointment({
          external_provider: "google",
          external_event_id: "event-on-old-cal",
          calendar_sync_status: "pending",
        }),
      ],
      appointment_events: [
        makeEvent({
          event_type: "rescheduled",
          payload: { old_staff_id: OLD_STAFF_ID, new_staff_id: STAFF_ID },
        }),
      ],
    });
    const db = makeDb(tables);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(jsonResponse({ id: "event-on-new-cal" }));
    const result = await processCalendarOutbox(db, {
      now: NOW,
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ synced: 1, failed: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [oldUrl, oldInit] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(oldInit.method).toBe("DELETE");
    expect(oldUrl).toContain("/calendars/old-cal/events/event-on-old-cal");
    const [newUrl, newInit] = fetchImpl.mock.calls[1] as unknown as [
      string,
      RequestInit,
    ];
    expect(newInit.method).toBe("POST");
    expect(newUrl).toContain("/calendars/new-cal/events");
    expect(tables.appointments[0].external_event_id).toBe("event-on-new-cal");
    expect(tables.appointments[0].calendar_sync_status).toBe("synced");
  });

  it("deletes the Google event on cancel", async () => {
    const tables = seed({
      appointments: [
        makeAppointment({
          status: "cancelled",
          external_provider: "google",
          external_event_id: "evt-to-delete",
          calendar_sync_status: "pending",
        }),
      ],
      appointment_events: [
        makeEvent({ event_type: "cancelled", payload: { staff_id: STAFF_ID } }),
      ],
    });
    const db = makeDb(tables);
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    const result = await processCalendarOutbox(db, {
      now: NOW,
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ synced: 1, failed: 0 });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      "https://calendar.test/v3/calendars/primary/events/evt-to-delete",
    );
    expect(init.method).toBe("DELETE");
    expect(tables.appointments[0].external_event_id).toBeNull();
    expect(tables.appointments[0].external_provider).toBeNull();
    expect(tables.appointments[0].calendar_sync_status).toBe("not_applicable");
  });

  it("marks integration not_applicable and no-ops when no calendar is connected", async () => {
    const tables = seed({ calendar_integrations: [] });
    const db = makeDb(tables);
    const fetchImpl = vi.fn();
    const result = await processCalendarOutbox(db, {
      now: NOW,
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ synced: 1, failed: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(tables.appointments[0].calendar_sync_status).toBe("not_applicable");
    expect(tables.appointment_events[0].calendar_processed_at).toBe(
      NOW.toISOString(),
    );
  });

  it("retries failures with backoff and marks failed after 5 attempts", async () => {
    const tables = seed();
    const db = makeDb(tables);
    const fetchImpl = vi.fn(async () => jsonResponse({}, 500));
    const first = await processCalendarOutbox(db, {
      now: NOW,
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(first).toEqual({ synced: 0, failed: 1 });
    const retryEvent = tables.appointment_events[0];
    expect(retryEvent.calendar_processed_at).toBeNull();
    expect(retryEvent.calendar_attempts).toBe(1);
    expect(retryEvent.calendar_error).toBe("server_error");
    expect(Date.parse(String(retryEvent.calendar_next_attempt_at))).toBeGreaterThan(
      NOW.getTime(),
    );
    expect(tables.appointments[0].calendar_sync_status).toBe("pending");
    expect(tables.appointments[0].calendar_sync_error).toBe("server_error");

    // Attempt 5 is terminal.
    retryEvent.calendar_attempts = 4;
    retryEvent.calendar_next_attempt_at = NOW.toISOString();
    const terminal = await processCalendarOutbox(db, {
      now: NOW,
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(terminal).toEqual({ synced: 0, failed: 1 });
    expect(retryEvent.calendar_processed_at).toBe(NOW.toISOString());
    expect(retryEvent.calendar_attempts).toBe(5);
    expect(tables.appointments[0].calendar_sync_status).toBe("failed");
    expect(tables.appointments[0].calendar_sync_error).toBe("server_error");
    expect(
      tables.appointment_events.some((e) => e.event_type === "calendar_failed"),
    ).toBe(true);
  });

  it("marks the integration needs_reauth when refresh returns invalid_grant", async () => {
    const tables = seed({
      calendar_integrations: [
        makeIntegration({
          access_token_enc: null,
          token_expires_at: null,
        }),
      ],
    });
    const db = makeDb(tables);
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: "invalid_grant" }, 400),
    );
    const result = await processCalendarOutbox(db, {
      now: NOW,
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ synced: 0, failed: 1 });
    expect(tables.calendar_integrations[0].status).toBe("needs_reauth");
    expect(tables.calendar_integrations[0].last_error).toBe("needs_reauth");
    expect(tables.appointment_events[0].calendar_error).toBe("needs_reauth");
  });

  it("computes bounded exponential backoff", () => {
    expect(calendarRetryDelayMs(1)).toBe(60_000);
    expect(calendarRetryDelayMs(2)).toBe(120_000);
    expect(calendarRetryDelayMs(3)).toBe(240_000);
    expect(calendarRetryDelayMs(1, 10 * 60_000)).toBe(600_000);
    expect(calendarRetryDelayMs(20)).toBe(60 * 60_000);
  });
});

describe("syncIntegrationBusyEvents", () => {
  it("full sync stores only external busy blocks and excludes own events", async () => {
    const tables = seed({
      appointments: [
        makeAppointment({ external_provider: "google", external_event_id: "own-ext" }),
      ],
      calendar_busy_blocks: [
        {
          id: "old-block",
          account_id: ACCOUNT_ID,
          integration_id: INTEGRATION_ID,
          external_event_id: "stale",
          starts_at: "2026-12-01T00:00:00Z",
          ends_at: "2026-12-01T01:00:00Z",
        },
      ],
    });
    const db = makeDb(tables);
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        items: [
          {
            id: "busy-1",
            summary: "Private event",
            start: { dateTime: "2026-12-20T10:00:00Z" },
            end: { dateTime: "2026-12-20T11:00:00Z" },
          },
          {
            id: "own-ext",
            start: { dateTime: "2026-12-20T15:00:00Z" },
            end: { dateTime: "2026-12-20T15:30:00Z" },
          },
          {
            id: "mirror",
            start: { dateTime: "2026-12-20T15:00:00Z" },
            end: { dateTime: "2026-12-20T15:30:00Z" },
            extendedProperties: {
              private: { chatteoAppointmentId: APPT_ID },
            },
          },
          {
            id: "cancelled",
            status: "cancelled",
            start: { dateTime: "2026-12-20T12:00:00Z" },
            end: { dateTime: "2026-12-20T13:00:00Z" },
          },
        ],
        nextSyncToken: "sync-1",
      }),
    );
    const integration = tables.calendar_integrations[0] as unknown as CalendarIntegrationRow;
    const result = await syncIntegrationBusyEvents(db, integration, {
      now: NOW,
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.ok).toBe(true);
    expect(tables.calendar_busy_blocks).toHaveLength(1);
    expect(tables.calendar_busy_blocks[0]).toMatchObject({
      integration_id: INTEGRATION_ID,
      external_event_id: "busy-1",
      starts_at: "2026-12-20T10:00:00.000Z",
      ends_at: "2026-12-20T11:00:00.000Z",
    });
    expect(JSON.stringify(tables.calendar_busy_blocks)).not.toContain("Private");
    expect(tables.calendar_integrations[0].last_synced_at).toBe(NOW.toISOString());
    expect(tables.calendar_integrations[0].sync_token).toBe("sync-1");
    expect(tables.calendar_integrations[0].last_error).toBeNull();
    const url = new URL((fetchImpl.mock.calls[0] as unknown as [string])[0]);
    expect(url.searchParams.get("timeMin")).not.toBeNull();
    expect(url.searchParams.get("timeMax")).not.toBeNull();
    expect(url.searchParams.get("syncToken")).toBeNull();
  });

  it("incremental sync uses syncToken and updates only changed blocks", async () => {
    const tables = seed({
      calendar_integrations: [
        makeIntegration({ sync_token: "tok-1", last_synced_at: null }),
      ],
      calendar_busy_blocks: [
        {
          id: "b1",
          account_id: ACCOUNT_ID,
          integration_id: INTEGRATION_ID,
          external_event_id: "changed-1",
          starts_at: "2026-12-20T09:00:00Z",
          ends_at: "2026-12-20T10:00:00Z",
        },
        {
          id: "b2",
          account_id: ACCOUNT_ID,
          integration_id: INTEGRATION_ID,
          external_event_id: "untouched",
          starts_at: "2026-12-21T09:00:00Z",
          ends_at: "2026-12-21T10:00:00Z",
        },
      ],
    });
    const db = makeDb(tables);
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        items: [
          {
            id: "changed-1",
            status: "cancelled",
            start: { dateTime: "2026-12-20T09:00:00Z" },
            end: { dateTime: "2026-12-20T10:00:00Z" },
          },
          {
            id: "new-busy",
            start: { dateTime: "2026-12-22T09:00:00Z" },
            end: { dateTime: "2026-12-22T10:00:00Z" },
          },
        ],
        nextSyncToken: "tok-2",
      }),
    );
    const integration = tables.calendar_integrations[0] as unknown as CalendarIntegrationRow;
    const result = await syncIntegrationBusyEvents(db, integration, {
      now: NOW,
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.ok).toBe(true);
    const ids = tables.calendar_busy_blocks
      .map((row) => row.external_event_id)
      .sort();
    expect(ids).toEqual(["new-busy", "untouched"]);
    expect(tables.calendar_integrations[0].sync_token).toBe("tok-2");
    const url = new URL((fetchImpl.mock.calls[0] as unknown as [string])[0]);
    expect(url.searchParams.get("syncToken")).toBe("tok-1");
    expect(url.searchParams.get("timeMin")).toBeNull();
    expect(url.searchParams.get("timeMax")).toBeNull();
  });

  it("resyncs fully when Google returns 410 Gone for an expired sync token", async () => {
    const tables = seed({
      calendar_integrations: [makeIntegration({ sync_token: "expired-token" })],
    });
    const db = makeDb(tables);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: { code: 410 } }, 410))
      .mockResolvedValueOnce(
        jsonResponse({
          items: [
            {
              id: "busy-full",
              start: { dateTime: "2026-12-20T10:00:00Z" },
              end: { dateTime: "2026-12-20T11:00:00Z" },
            },
          ],
          nextSyncToken: "fresh-token",
        }),
      );
    const integration = tables.calendar_integrations[0] as unknown as CalendarIntegrationRow;
    const result = await syncIntegrationBusyEvents(db, integration, {
      now: NOW,
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.ok).toBe(true);
    expect(result.full_resync).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const secondUrl = new URL(
      (fetchImpl.mock.calls[1] as unknown as [string])[0],
    );
    expect(secondUrl.searchParams.get("timeMin")).not.toBeNull();
    expect(secondUrl.searchParams.get("syncToken")).toBeNull();
    expect(tables.calendar_integrations[0].sync_token).toBe("fresh-token");
    expect(tables.calendar_busy_blocks.map((b) => b.external_event_id)).toEqual([
      "busy-full",
    ]);
  });

  it("marks integration needs_reauth when Google returns 401", async () => {
    const tables = seed();
    const db = makeDb(tables);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({ error: "invalid_grant" }, 400));
    const integration = tables.calendar_integrations[0] as unknown as CalendarIntegrationRow;
    const result = await syncIntegrationBusyEvents(db, integration, {
      now: NOW,
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.ok).toBe(false);
    expect(tables.calendar_integrations[0].status).toBe("needs_reauth");
  });
});

describe("watch renewal", () => {
  it("renews expiring watches storing only the token hash", async () => {
    const tables = seed({
      calendar_integrations: [
        makeIntegration({
          watch_channel_id: "old-channel",
          watch_resource_id: "old-resource",
          watch_token_hash: hashWatchToken("old-token"),
          watch_expires_at: "2026-12-15T20:00:00.000Z",
        }),
      ],
    });
    const db = makeDb(tables);
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/channels/stop")) return new Response(null, { status: 204 });
      return jsonResponse({
        id: "new-channel",
        resourceId: "new-resource",
        expiration: String(NOW.getTime() + 7 * 24 * 60 * 60 * 1000),
      });
    });
    const renewed = await renewExpiringWatches(db, {
      now: NOW,
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(renewed).toBe(1);
    const row = tables.calendar_integrations[0];
    expect(row.watch_channel_id).toBe("new-channel");
    expect(row.watch_resource_id).toBe("new-resource");
    expect(row.watch_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.watch_expires_at).toBe(
      new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    );
    const watchCall = fetchImpl.mock.calls.find(
      ([url]) => typeof url === "string" && url.endsWith("/events/watch"),
    );
    expect(watchCall).toBeTruthy();
    const body = JSON.parse(
      String((watchCall as unknown as [string, RequestInit])[1].body),
    );
    expect(JSON.stringify(row)).not.toContain(body.token);
    expect(row.watch_token_hash).toBe(hashWatchToken(body.token));
  });

  it("skips watch creation when no public webhook URL is configured", async () => {
    const tables = seed();
    const db = makeDb(tables);
    const fetchImpl = vi.fn();
    const renewed = await renewExpiringWatches(db, {
      now: NOW,
      env: { ...ENV, NEXT_PUBLIC_SITE_URL: "" } as unknown as NodeJS.ProcessEnv,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(renewed).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("createWatchForIntegration returns false when flag is off", async () => {
    const tables = seed();
    const db = makeDb(tables);
    const fetchImpl = vi.fn();
    const integration = tables.calendar_integrations[0] as unknown as CalendarIntegrationRow;
    await expect(
      createWatchForIntegration(db, integration, {
        now: NOW,
        env: ENV,
      isEnabled: async () => false,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).resolves.toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("connect/disconnect helpers", () => {
  it("upserts encrypted tokens, preserves existing refresh token and clears sync state", async () => {
    const tables = seed({
      calendar_integrations: [
        makeIntegration({
          sync_token: "old-token",
          watch_channel_id: "old-channel",
        }),
      ],
    });
    const db = makeDb(tables);
    const originalRefresh = tables.calendar_integrations[0].refresh_token_enc;
    const result = await upsertGoogleIntegration(db, {
      accountId: ACCOUNT_ID,
      staffId: STAFF_ID,
      providerAccountEmail: "staff@test.com",
      calendarId: "primary",
      accessToken: "new-access",
      refreshToken: null,
      expiresInSec: 3600,
      scopes: ["openid"],
      connectedBy: USER_ID,
      now: NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.integration.refresh_token_enc).toBe(originalRefresh);
    expect(result.integration.access_token_enc).not.toContain("new-access");
    expect(result.integration.sync_token).toBeNull();
    expect(result.integration.watch_channel_id).toBeNull();
    expect(result.integration.last_synced_at).toBeNull();
    expect(result.integration.status).toBe("connected");
  });

  it("fails closed without a refresh token on a brand-new integration", async () => {
    const tables = seed({ calendar_integrations: [] });
    const db = makeDb(tables);
    const result = await upsertGoogleIntegration(db, {
      accountId: ACCOUNT_ID,
      staffId: STAFF_ID,
      providerAccountEmail: "staff@test.com",
      calendarId: "primary",
      accessToken: "new-access",
      refreshToken: null,
      expiresInSec: 3600,
      scopes: ["openid"],
      connectedBy: USER_ID,
      now: NOW,
    });
    expect(result).toEqual({ ok: false, code: "missing_refresh_token" });
    expect(tables.calendar_integrations).toHaveLength(0);
  });

  it("disconnect revokes, stops watch, clears busy blocks/tokens and sets revoked", async () => {
    const tables = seed({
      calendar_integrations: [
        makeIntegration({
          watch_channel_id: "channel-1",
          watch_resource_id: "resource-1",
          watch_token_hash: hashWatchToken("tok"),
        }),
      ],
      calendar_busy_blocks: [
        {
          id: "b1",
          account_id: ACCOUNT_ID,
          integration_id: INTEGRATION_ID,
          external_event_id: "evt-1",
          starts_at: "2026-12-20T09:00:00Z",
          ends_at: "2026-12-20T10:00:00Z",
        },
      ],
    });
    const db = makeDb(tables);
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("/revoke")) return new Response("", { status: 200 });
      return new Response(null, { status: 204 });
    });
    const result = await disconnectGoogleIntegration(db, {
      accountId: ACCOUNT_ID,
      staffId: STAFF_ID,
      now: NOW,
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({
      ok: true,
      integrationId: INTEGRATION_ID,
      status: "revoked",
    });
    const row = tables.calendar_integrations[0];
    expect(row.status).toBe("revoked");
    expect(row.access_token_enc).toBeNull();
    expect(row.refresh_token_enc).toBeNull();
    expect(row.watch_channel_id).toBeNull();
    expect(row.sync_token).toBeNull();
    expect(tables.calendar_busy_blocks).toHaveLength(0);
    expect(
      fetchImpl.mock.calls.some(([url]) =>
        String(url).includes("oauth2.googleapis.com/revoke"),
      ),
    ).toBe(true);
  });

  it("returns not_found when no integration exists", async () => {
    const tables = seed({ calendar_integrations: [] });
    const db = makeDb(tables);
    await expect(
      disconnectGoogleIntegration(db, {
        accountId: ACCOUNT_ID,
        staffId: STAFF_ID,
        now: NOW,
        env: ENV,
      }),
    ).resolves.toEqual({ ok: false, code: "not_found" });
  });
});

describe("processCalendarSyncCron", () => {
  it("returns zeros when the flag is off", async () => {
    const tables = seed();
    const db = makeDb(tables);
    const fetchImpl = vi.fn();
    const result = await processCalendarSyncCron(db, {
      now: NOW,
      env: ENV,
      isEnabled: async () => false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ synced: 0, failed: 0, watch_renewed: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("processes outbox + stale busy sync and counts operations", async () => {
    const tables = seed({
      appointment_events: [],
      calendar_integrations: [
        makeIntegration({ last_synced_at: null }),
      ],
    });
    const db = makeDb(tables);
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ items: [], nextSyncToken: "sync-1" }),
    );
    const result = await processCalendarSyncCron(db, {
      now: NOW,
      env: { ...ENV, NEXT_PUBLIC_SITE_URL: "" } as unknown as NodeJS.ProcessEnv,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ synced: 1, failed: 0, watch_renewed: 0 });
    expect(tables.calendar_integrations[0].last_synced_at).toBe(
      NOW.toISOString(),
    );
  });
});
