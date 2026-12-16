// ============================================================
// scheduling/agenda.ts — pure client-safe helpers for the agenda
// UI (date ranges, grouping, status transitions, formatting).
// No server-only imports.
// ============================================================

import {
  addDaysToDateString,
  endOfLocalDay,
  localDateString,
  parseLocalDateString,
  startOfLocalDay,
  weekdayOfDateString,
} from "./time";
import type { AppointmentStatus } from "./types";

export type AgendaViewMode = "day" | "week";

export interface AgendaRange {
  startDate: string;
  endDate: string;
}

/**
 * Day view: the selected local date. Week view: Monday→Sunday week
 * containing the selected local date.
 */
export function getAgendaRange(
  selectedDate: string,
  mode: AgendaViewMode,
): AgendaRange {
  if (mode === "day") return { startDate: selectedDate, endDate: selectedDate };
  const weekday = weekdayOfDateString(selectedDate); // 0 = Sunday
  const mondayOffset = (weekday + 6) % 7;
  const startDate = addDaysToDateString(selectedDate, -mondayOffset);
  return { startDate, endDate: addDaysToDateString(startDate, 6) };
}

export interface AgendaRangeInstants extends AgendaRange {
  from: string;
  to: string;
}

/** Local day/week range converted to UTC instants for the list API. */
export function getAgendaRangeInstants(
  selectedDate: string,
  mode: AgendaViewMode,
  timezone: string,
): AgendaRangeInstants | null {
  const range = getAgendaRange(selectedDate, mode);
  const start = startOfLocalDay(range.startDate, timezone);
  const endExclusive = endOfLocalDay(range.endDate, timezone);
  if (!start || !endExclusive) return null;
  return {
    ...range,
    from: start.toISOString(),
    to: new Date(endExclusive.getTime() - 1).toISOString(),
  };
}

export function todayInTimeZone(
  timezone: string,
  now: Date = new Date(),
): string {
  try {
    return localDateString(now, timezone);
  } catch {
    return localDateString(now, "America/Bogota");
  }
}

export function moveAgendaDate(
  selectedDate: string,
  mode: AgendaViewMode,
  direction: -1 | 1,
): string {
  return addDaysToDateString(selectedDate, direction * (mode === "week" ? 7 : 1));
}

/** Local calendar date (YYYY-MM-DD) as a Date at local midnight, safe
 *  for date-fns formatting without timezone drift. */
export function localDateToDate(dateStr: string): Date | null {
  const parsed = parseLocalDateString(dateStr);
  if (!parsed) return null;
  return new Date(parsed.year, parsed.month - 1, parsed.day);
}

export interface AgendaDayGroup<T extends { starts_at: string }> {
  date: string;
  items: T[];
}

/** Group appointments by local calendar date in the business timezone. */
export function groupAppointmentsByDate<
  T extends { starts_at: string },
>(appointments: readonly T[], timezone: string): AgendaDayGroup<T>[] {
  const buckets = new Map<string, T[]>();
  for (const appointment of [...appointments].sort(
    (a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at),
  )) {
    const instant = new Date(appointment.starts_at);
    if (Number.isNaN(instant.getTime())) continue;
    let date: string;
    try {
      date = localDateString(instant, timezone);
    } catch {
      date = localDateString(instant, "America/Bogota");
    }
    const bucket = buckets.get(date) ?? [];
    bucket.push(appointment);
    buckets.set(date, bucket);
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([date, items]) => ({ date, items }));
}

export function canRescheduleAppointment(status: AppointmentStatus): boolean {
  return status === "confirmed";
}

export function canCancelAppointment(status: AppointmentStatus): boolean {
  return status === "held" || status === "pending_payment" || status === "confirmed";
}

export function canCompleteAppointment(status: AppointmentStatus): boolean {
  return status === "confirmed";
}

export function canMarkNoShow(status: AppointmentStatus): boolean {
  return status === "confirmed";
}

const STATUS_BADGE_CLASSES: Record<AppointmentStatus, string> = {
  held: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  pending_payment:
    "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  confirmed: "border-primary/25 bg-primary/10 text-primary",
  completed:
    "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  cancelled: "border-border bg-muted text-muted-foreground",
  no_show: "border-border bg-muted text-muted-foreground",
  expired: "border-border bg-muted text-muted-foreground",
};

export function statusBadgeClass(status: AppointmentStatus): string {
  return STATUS_BADGE_CLASSES[status] ?? STATUS_BADGE_CLASSES.confirmed;
}

/** Format COP price from cents; returns null when no price is set. */
export function formatCopFromCents(priceCents: number | null): string | null {
  if (priceCents === null || !Number.isFinite(priceCents)) return null;
  try {
    return new Intl.NumberFormat("es-CO", {
      style: "currency",
      currency: "COP",
      maximumFractionDigits: 0,
    }).format(priceCents / 100);
  } catch {
    return `$${Math.round(priceCents / 100)}`;
  }
}
