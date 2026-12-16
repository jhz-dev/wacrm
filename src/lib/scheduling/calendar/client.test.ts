import { describe, expect, it, vi } from "vitest";

import {
  buildGoogleEventPayload,
  deleteEvent,
  googleApiRequest,
  googleEventIdForAppointment,
  GoogleCalendarApiError,
  insertEvent,
  listEvents,
  parseWatchExpiration,
  patchEvent,
} from "./client";

const ENV = {
  GOOGLE_CALENDAR_API_BASE: "https://calendar.test/v3",
} as unknown as NodeJS.ProcessEnv;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("google calendar event ids and payloads", () => {
  it("derives a deterministic base32hex event id from the appointment id", () => {
    const a = googleEventIdForAppointment("appt-1");
    const b = googleEventIdForAppointment("appt-1");
    const c = googleEventIdForAppointment("appt-2");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[a-v0-9]{5,1024}$/);
  });

  it("builds a PHI-free event payload with extendedProperties", () => {
    const payload = buildGoogleEventPayload(
      {
        appointmentId: "appt-1",
        accountId: "acc-1",
        startsAt: "2026-12-20T15:00:00.000Z",
        endsAt: "2026-12-20T15:30:00.000Z",
        timezone: "America/Bogota",
        summary: "Cita: Consulta",
      },
      { includeId: "event-1" },
    );
    expect(payload).toEqual({
      id: "event-1",
      summary: "Cita: Consulta",
      start: {
        dateTime: "2026-12-20T15:00:00.000Z",
        timeZone: "America/Bogota",
      },
      end: {
        dateTime: "2026-12-20T15:30:00.000Z",
        timeZone: "America/Bogota",
      },
      extendedProperties: {
        private: {
          chatteoAppointmentId: "appt-1",
          chatteoAccountId: "acc-1",
        },
      },
    });
    expect(JSON.stringify(payload)).not.toMatch(/notes|description|attendees/i);
  });

  it("rejects invalid ranges", () => {
    expect(() =>
      buildGoogleEventPayload({
        appointmentId: "a",
        accountId: "acc",
        startsAt: "2026-12-20T15:00:00Z",
        endsAt: "2026-12-20T15:00:00Z",
      }),
    ).toThrow(/after start/);
  });
});

describe("google calendar API client (fetch mocked)", () => {
  it("inserts an event with bearer auth and returns the id", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ id: "evt-123" }));
    const result = await insertEvent({
      accessToken: "token-abc",
      calendarId: "primary",
      eventId: "chid",
      payload: {
        appointmentId: "appt-1",
        accountId: "acc-1",
        startsAt: "2026-12-20T15:00:00Z",
        endsAt: "2026-12-20T15:30:00Z",
        timezone: "America/Bogota",
      },
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.id).toBe("evt-123");
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://calendar.test/v3/calendars/primary/events");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer token-abc",
    );
    const body = JSON.parse(String(init.body));
    expect(body.id).toBe("chid");
    expect(body.extendedProperties.private.chatteoAppointmentId).toBe("appt-1");
  });

  it("patches and deletes events; delete treats 404 as idempotent success", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ id: "evt/1" }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(jsonResponse({ error: { code: 404 } }, 404));
    const payload = {
      appointmentId: "appt-1",
      accountId: "acc-1",
      startsAt: "2026-12-20T15:00:00Z",
      endsAt: "2026-12-20T15:30:00Z",
    };
    const patched = await patchEvent({
      accessToken: "t",
      calendarId: "team@example.com",
      eventId: "evt/1",
      payload,
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(patched.id).toBe("evt/1");
    const [patchUrl, patchInit] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(patchUrl).toBe(
      "https://calendar.test/v3/calendars/team%40example.com/events/evt%2F1",
    );
    expect(patchInit.method).toBe("PATCH");

    await expect(
      deleteEvent({
        accessToken: "t",
        calendarId: "primary",
        eventId: "evt-1",
        env: ENV,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).resolves.toEqual({ deleted: true });
    await expect(
      deleteEvent({
        accessToken: "t",
        calendarId: "primary",
        eventId: "evt-2",
        env: ENV,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).resolves.toEqual({ deleted: true });
  });

  it("maps auth, conflict, rate limit, gone and server errors", async () => {
    const cases: Array<[number, unknown, string, Record<string, string>?]> = [
      [401, {}, "needs_reauth"],
      [409, {}, "conflict"],
      [410, {}, "gone"],
      [429, {}, "rate_limited", { "Retry-After": "30" }],
      [500, {}, "server_error"],
      [
        403,
        { error: { errors: [{ reason: "rateLimitExceeded" }] } },
        "rate_limited",
      ],
      [
        403,
        { error: { errors: [{ reason: "insufficientPermissions" }] } },
        "needs_reauth",
      ],
    ];
    for (const [status, body, expected, headers] of cases) {
      const fetchImpl = vi.fn(async () =>
        jsonResponse(body, status, headers ?? {}),
      );
      await expect(
        googleApiRequest({
          path: "/calendars/primary/events",
          accessToken: "t",
          env: ENV,
          fetchImpl: fetchImpl as unknown as typeof fetch,
        }),
      ).rejects.toMatchObject({ code: expected, status });
    }
  });

  it("maps network failures", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("offline");
    });
    await expect(
      googleApiRequest({
        path: "/calendars/primary/events",
        accessToken: "t",
        env: ENV,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(GoogleCalendarApiError);
  });

  it("lists events with time window on full sync and without timeMin/timeMax on incremental sync", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        items: [{ id: "e1" }, { id: "e2" }],
        nextSyncToken: "sync-2",
      }),
    );
    const full = await listEvents({
      accessToken: "t",
      calendarId: "primary",
      timeMin: "2026-12-01T00:00:00Z",
      timeMax: "2026-12-31T00:00:00Z",
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(full.items).toHaveLength(2);
    expect(full.nextSyncToken).toBe("sync-2");
    const fullUrl = new URL(
      (fetchImpl.mock.calls[0] as unknown as [string])[0],
    );
    expect(fullUrl.searchParams.get("timeMin")).toBe("2026-12-01T00:00:00Z");
    expect(fullUrl.searchParams.get("singleEvents")).toBe("true");
    expect(fullUrl.searchParams.get("showDeleted")).toBe("true");
    expect(fullUrl.searchParams.get("syncToken")).toBeNull();

    const incremental = await listEvents({
      accessToken: "t",
      calendarId: "primary",
      syncToken: "sync-1",
      timeMin: "ignored",
      timeMax: "ignored",
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(incremental.items).toHaveLength(2);
    const incUrl = new URL(
      (fetchImpl.mock.calls[1] as unknown as [string])[0],
    );
    expect(incUrl.searchParams.get("syncToken")).toBe("sync-1");
    expect(incUrl.searchParams.get("timeMin")).toBeNull();
    expect(incUrl.searchParams.get("timeMax")).toBeNull();
  });

  it("parses watch expiration values", () => {
    expect(parseWatchExpiration(1_800_000_000_000)).toBe(
      new Date(1_800_000_000_000).toISOString(),
    );
    expect(parseWatchExpiration("1800000000000")).toBe(
      new Date(1_800_000_000_000).toISOString(),
    );
    expect(parseWatchExpiration(null)).toBeNull();
  });
});
