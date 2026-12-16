import { describe, expect, it } from "vitest";

import {
  extractBusyIntervals,
  isOwnMirrorEvent,
  parseGoogleEventInterval,
} from "./busy";
import type { GoogleCalendarEvent } from "./client";

describe("calendar busy block extraction", () => {
  const accountId = "acc-1";

  it("extracts only busy time ranges and drops titles/descriptions", () => {
    const events: GoogleCalendarEvent[] = [
      {
        id: "evt-1",
        status: "confirmed",
        summary: "Private medical appointment",
        description: "sensitive notes",
        start: { dateTime: "2026-12-20T15:00:00Z" },
        end: { dateTime: "2026-12-20T16:00:00Z" },
      },
      {
        id: "evt-2",
        status: "cancelled",
        start: { dateTime: "2026-12-20T17:00:00Z" },
        end: { dateTime: "2026-12-20T18:00:00Z" },
      },
      {
        id: "evt-free",
        transparency: "transparent",
        start: { dateTime: "2026-12-20T18:00:00Z" },
        end: { dateTime: "2026-12-20T19:00:00Z" },
      },
    ];
    const result = extractBusyIntervals(events, { accountId });
    expect(result).toEqual([
      {
        external_event_id: "evt-1",
        starts_at: "2026-12-20T15:00:00.000Z",
        ends_at: "2026-12-20T16:00:00.000Z",
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("Private");
    expect(JSON.stringify(result)).not.toContain("sensitive");
  });

  it("excludes own mirror events by extendedProperties or external id", () => {
    const mirrorByProps: GoogleCalendarEvent = {
      id: "mirror-1",
      summary: "Cita: Consulta",
      start: { dateTime: "2026-12-20T15:00:00Z" },
      end: { dateTime: "2026-12-20T16:00:00Z" },
      extendedProperties: {
        private: {
          chatteoAppointmentId: "appt-1",
          chatteoAccountId: accountId,
        },
      },
    };
    const mirrorByAccount: GoogleCalendarEvent = {
      id: "mirror-2",
      start: { dateTime: "2026-12-20T15:00:00Z" },
      end: { dateTime: "2026-12-20T16:00:00Z" },
      extendedProperties: { private: { chatteoAccountId: accountId } },
    };
    const mirrorByOwnId: GoogleCalendarEvent = {
      id: "own-ext-1",
      start: { dateTime: "2026-12-20T15:00:00Z" },
      end: { dateTime: "2026-12-20T16:00:00Z" },
    };
    expect(isOwnMirrorEvent(mirrorByProps, { accountId })).toBe(true);
    expect(isOwnMirrorEvent(mirrorByAccount, { accountId })).toBe(true);
    expect(
      isOwnMirrorEvent(mirrorByOwnId, {
        accountId,
        ownEventIds: new Set(["own-ext-1"]),
      }),
    ).toBe(true);
    expect(
      extractBusyIntervals([mirrorByProps, mirrorByAccount, mirrorByOwnId], {
        accountId,
        ownEventIds: new Set(["own-ext-1"]),
      }),
    ).toEqual([]);
  });

  it("does not treat another account's mirror as own", () => {
    const other: GoogleCalendarEvent = {
      id: "other-1",
      start: { dateTime: "2026-12-20T15:00:00Z" },
      end: { dateTime: "2026-12-20T16:00:00Z" },
      extendedProperties: {
        private: { chatteoAccountId: "acc-other" },
      },
    };
    expect(isOwnMirrorEvent(other, { accountId })).toBe(false);
    expect(extractBusyIntervals([other], { accountId })).toHaveLength(1);
  });

  it("parses all-day date events and skips malformed or empty ranges", () => {
    expect(
      parseGoogleEventInterval({
        id: "all-day",
        start: { date: "2026-12-21" },
        end: { date: "2026-12-22" },
      }),
    ).toEqual({
      startsAt: "2026-12-21T00:00:00.000Z",
      endsAt: "2026-12-22T00:00:00.000Z",
    });
    expect(
      parseGoogleEventInterval({
        id: "bad",
        start: { dateTime: "not-a-date" },
        end: { dateTime: "2026-12-22T00:00:00Z" },
      }),
    ).toBeNull();
    expect(
      parseGoogleEventInterval({
        id: "empty",
        start: { dateTime: "2026-12-21T00:00:00Z" },
        end: { dateTime: "2026-12-21T00:00:00Z" },
      }),
    ).toBeNull();
    expect(
      extractBusyIntervals(
        [
          { start: { date: "2026-12-21" }, end: { date: "2026-12-22" } },
          { id: "bad-start" },
        ],
        { accountId },
      ),
    ).toEqual([]);
  });

  it("dedupes repeated event ids keeping the latest range", () => {
    const result = extractBusyIntervals(
      [
        {
          id: "same",
          start: { dateTime: "2026-12-20T15:00:00Z" },
          end: { dateTime: "2026-12-20T16:00:00Z" },
        },
        {
          id: "same",
          start: { dateTime: "2026-12-20T16:00:00Z" },
          end: { dateTime: "2026-12-20T17:00:00Z" },
        },
      ],
      { accountId },
    );
    expect(result).toHaveLength(1);
    expect(result[0].starts_at).toBe("2026-12-20T16:00:00.000Z");
  });
});
