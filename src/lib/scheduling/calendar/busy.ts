// ============================================================
// scheduling/calendar/busy.ts — pure mapping of Google Calendar
// events to local busy ranges.
//
// Privacy: only ids + time ranges are extracted. Event summaries,
// descriptions, attendees, locations and notes are never read or
// persisted. Own mirror events (identified by extendedProperties
// private chatteoAppointmentId/chatteoAccountId or by known external
// event ids) are skipped so an appointment never blocks itself.
// ============================================================

import type { GoogleCalendarEvent } from "./client";

export interface BusyInterval {
  external_event_id: string;
  starts_at: string;
  ends_at: string;
}

export interface ExtractBusyOptions {
  accountId: string;
  ownEventIds?: ReadonlySet<string>;
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseDateOnlyToMs(value: string): number | null {
  if (!DATE_ONLY_RE.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(ms) ? ms : null;
}

function parseEventInstant(
  value: { dateTime?: string; date?: string } | undefined,
): number | null {
  if (!value || typeof value !== "object") return null;
  if (typeof value.dateTime === "string" && value.dateTime.trim() !== "") {
    const ms = Date.parse(value.dateTime);
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value.date === "string" && value.date.trim() !== "") {
    return parseDateOnlyToMs(value.date.trim());
  }
  return null;
}

export function isOwnMirrorEvent(
  event: GoogleCalendarEvent,
  options: ExtractBusyOptions,
): boolean {
  if (typeof event.id === "string" && options.ownEventIds?.has(event.id)) {
    return true;
  }
  const priv = event.extendedProperties?.private;
  if (priv && typeof priv === "object") {
    if (
      typeof priv.chatteoAppointmentId === "string" &&
      priv.chatteoAppointmentId.trim() !== ""
    ) {
      return true;
    }
    if (
      typeof priv.chatteoAccountId === "string" &&
      priv.chatteoAccountId === options.accountId
    ) {
      return true;
    }
  }
  return false;
}

export function parseGoogleEventInterval(
  event: GoogleCalendarEvent,
): { startsAt: string; endsAt: string } | null {
  if (typeof event.id !== "string" || event.id.trim() === "") return null;
  if (event.status === "cancelled") return null;
  if (event.transparency === "transparent") return null;
  const startMs = parseEventInstant(event.start as { dateTime?: string; date?: string } | undefined);
  const endMs = parseEventInstant(event.end as { dateTime?: string; date?: string } | undefined);
  if (startMs === null || endMs === null || endMs <= startMs) return null;
  return {
    startsAt: new Date(startMs).toISOString(),
    endsAt: new Date(endMs).toISOString(),
  };
}

export function extractBusyIntervals(
  events: readonly GoogleCalendarEvent[],
  options: ExtractBusyOptions,
): BusyInterval[] {
  const byId = new Map<string, BusyInterval>();
  for (const event of events) {
    if (isOwnMirrorEvent(event, options)) continue;
    const interval = parseGoogleEventInterval(event);
    if (!interval) continue;
    const id = event.id!.trim();
    byId.set(id, {
      external_event_id: id,
      starts_at: interval.startsAt,
      ends_at: interval.endsAt,
    });
  }
  return [...byId.values()];
}
