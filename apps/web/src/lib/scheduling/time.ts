// ============================================================
// scheduling/time.ts — timezone-safe date/time helpers.
//
// Generalizes src/lib/collections/schedule.ts. All conversions go
// through Intl.DateTimeFormat with an explicit IANA timezone; no
// arithmetic assumes a fixed UTC offset, so DST zones are safe.
//
// Rules:
//  - Non-existent local wall times (spring forward) return null from
//    tryWallClockToInstant and are skipped by the availability engine.
//  - Ambiguous local wall times (fall back) resolve deterministically
//    to the EARLIER instant.
//  - Bogota has no DST (UTC-5 all year) but nothing below relies on it.
// ============================================================

import { DEFAULT_SCHEDULING_TIMEZONE } from "./types";

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
export const MINUTE_MS = 60_000;

const WEEKDAYS_ES = [
  "domingo",
  "lunes",
  "martes",
  "miércoles",
  "jueves",
  "viernes",
  "sábado",
] as const;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

export function isValidTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== "string" || timeZone.trim() === "") return false;
  try {
    getFormatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

function assertValidDate(value: Date, fn: string): void {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new TypeError(`${fn}: se esperaba un Date válido`);
  }
}

function assertValidTz(timeZone: string, fn: string): void {
  if (!isValidTimeZone(timeZone)) {
    throw new RangeError(`${fn}: zona horaria IANA inválida (${timeZone})`);
  }
}

/** Wall-clock fields of `instant` in `timeZone`. */
export function wallClockParts(instant: Date, timeZone: string): LocalParts {
  assertValidDate(instant, "wallClockParts");
  assertValidTz(timeZone, "wallClockParts");
  const parts = getFormatter(timeZone).formatToParts(instant);
  const get = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  const year = get("year");
  const month = get("month");
  const day = get("day");
  const hour = get("hour") % 24;
  const minute = get("minute");
  const second = get("second");
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const date = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const time = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    weekday,
    date,
    time,
    dateTime: `${date} ${time}`,
  };
}

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
  /** YYYY-MM-DD in the zone. */
  date: string;
  /** HH:mm in the zone. */
  time: string;
  /** YYYY-MM-DD HH:mm in the zone. */
  dateTime: string;
}

export interface WallClockInput {
  year: number;
  month: number;
  day: number;
  hour?: number;
  minute?: number;
  second?: number;
  millisecond?: number;
}

/** Wall-clock date/time as ms "as if UTC". */
function wallClockMs(instant: Date, timeZone: string): number {
  const p = wallClockParts(instant, timeZone);
  return Date.UTC(
    p.year,
    p.month - 1,
    p.day,
    p.hour,
    p.minute,
    p.second,
    instant.getMilliseconds(),
  );
}

function wallMsFromParts(parts: WallClockInput): number {
  return Date.UTC(
    parts.year,
    (parts.month ?? 1) - 1,
    parts.day,
    parts.hour ?? 0,
    parts.minute ?? 0,
    parts.second ?? 0,
    parts.millisecond ?? 0,
  );
}

function offsetMs(instant: Date, timeZone: string): number {
  return wallClockMs(instant, timeZone) - instant.getTime();
}

function tryWallMsToInstant(wallMs: number, timeZone: string): Date | null {
  // Probe both sides of the wall time to catch both DST offsets.
  const offsetA = offsetMs(new Date(wallMs - DAY_MS), timeZone);
  const offsetB = offsetMs(new Date(wallMs + DAY_MS), timeZone);
  const candidateMs = [wallMs - offsetA, wallMs - offsetB];
  const valid: number[] = [];
  for (const ms of candidateMs) {
    if (valid.includes(ms)) continue;
    const candidate = new Date(ms);
    if (wallClockMs(candidate, timeZone) === wallMs) {
      valid.push(ms);
    }
  }
  if (valid.length === 0) return null;
  valid.sort((a, b) => a - b);
  return new Date(valid[0]);
}

/**
 * Convert a local wall-clock time to an instant. Returns null when
 * the time does not exist (DST spring-forward gap). Ambiguous times
 * (fall-back overlap) deterministically resolve to the earlier instant.
 */
export function tryWallClockToInstant(
  parts: WallClockInput,
  timeZone: string = DEFAULT_SCHEDULING_TIMEZONE,
): Date | null {
  assertValidTz(timeZone, "tryWallClockToInstant");
  return tryWallMsToInstant(wallMsFromParts(parts), timeZone);
}

/** Same as tryWallClockToInstant but throws on non-existent LMT. */
export function wallClockToInstant(
  parts: WallClockInput,
  timeZone: string = DEFAULT_SCHEDULING_TIMEZONE,
): Date {
  const instant = tryWallClockToInstant(parts, timeZone);
  if (!instant) {
    throw new RangeError(
      `wallClockToInstant: hora local inexistente en ${timeZone} (${parts.year}-${parts.month}-${parts.day} ${parts.hour ?? 0}:${parts.minute ?? 0})`,
    );
  }
  return instant;
}

export function dateFromTimeZoneParts(
  parts: WallClockInput,
  timeZone: string = DEFAULT_SCHEDULING_TIMEZONE,
): Date {
  return wallClockToInstant(parts, timeZone);
}

export interface LocalDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** Format an instant in the given zone as "YYYY-MM-DD HH:mm". */
export function formatLocalDateTime(
  instant: Date,
  timeZone: string = DEFAULT_SCHEDULING_TIMEZONE,
): string {
  return wallClockParts(instant, timeZone).dateTime;
}

/** "YYYY-MM-DD" local date in the given zone. */
export function localDateString(
  instant: Date,
  timeZone: string = DEFAULT_SCHEDULING_TIMEZONE,
): string {
  return wallClockParts(instant, timeZone).date;
}

/** "HH:mm" local time in the given zone. */
export function localTimeString(
  instant: Date,
  timeZone: string = DEFAULT_SCHEDULING_TIMEZONE,
): string {
  return wallClockParts(instant, timeZone).time;
}

export function localWeekday(
  instant: Date,
  timeZone: string = DEFAULT_SCHEDULING_TIMEZONE,
): number {
  return wallClockParts(instant, timeZone).weekday;
}

export function parseLocalDateString(
  value: string,
): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

export function parseLocalTimeString(
  value: string,
): { hour: number; minute: number; second: number } | null {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] ?? 0);
  if (
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    !Number.isInteger(second) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  return { hour, minute, second };
}

/** Local wall time on a YYYY-MM-DD date in a timezone; null if nonexistent. */
export function localTimeOnDate(
  dateStr: string,
  timeStr: string,
  timeZone: string = DEFAULT_SCHEDULING_TIMEZONE,
): Date | null {
  const date = parseLocalDateString(dateStr);
  if (!date) return null;
  if (timeStr === "24:00" || timeStr === "24:00:00") {
    const next = addDaysToDateString(dateStr, 1);
    return localTimeOnDate(next, "00:00", timeZone);
  }
  const time = parseLocalTimeString(timeStr);
  if (!time) return null;
  return tryWallClockToInstant({ ...date, ...time }, timeZone);
}

/** Add calendar days to a YYYY-MM-DD date string (no timezone drift). */
export function addDaysToDateString(dateStr: string, days: number): string {
  const date = parseLocalDateString(dateStr);
  if (!date) throw new TypeError(`addDaysToDateString: fecha inválida (${dateStr})`);
  if (!Number.isInteger(days)) {
    throw new TypeError("addDaysToDateString: `days` debe ser entero");
  }
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return `${String(d.getUTCFullYear()).padStart(4, "0")}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** 0 = Sunday ... 6 = Saturday for a YYYY-MM-DD calendar date. */
export function weekdayOfDateString(dateStr: string): number {
  const date = parseLocalDateString(dateStr);
  if (!date) throw new TypeError(`weekdayOfDateString: fecha inválida (${dateStr})`);
  return new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
}

/** Add calendar days in a timezone (keeps wall-clock time across DST). */
export function addDaysInTimeZone(
  from: Date,
  days: number,
  timeZone: string = DEFAULT_SCHEDULING_TIMEZONE,
): Date {
  assertValidDate(from, "addDaysInTimeZone");
  assertValidTz(timeZone, "addDaysInTimeZone");
  if (!Number.isInteger(days)) {
    throw new TypeError("addDaysInTimeZone: `days` debe ser entero");
  }
  const targetWall = wallClockMs(from, timeZone) + days * DAY_MS;
  const direct = tryWallMsToInstant(targetWall, timeZone);
  if (direct) return direct;
  // Landed on a DST gap: normalize forward to the first valid minute.
  for (let addMin = 1; addMin <= 180; addMin++) {
    const shifted = tryWallMsToInstant(targetWall + addMin * MINUTE_MS, timeZone);
    if (shifted) return shifted;
  }
  throw new RangeError("addDaysInTimeZone: no se pudo resolver la hora local destino");
}

export function startOfLocalDay(
  dateStr: string,
  timeZone: string = DEFAULT_SCHEDULING_TIMEZONE,
): Date | null {
  return localTimeOnDate(dateStr, "00:00", timeZone);
}

export function endOfLocalDay(
  dateStr: string,
  timeZone: string = DEFAULT_SCHEDULING_TIMEZONE,
): Date | null {
  return localTimeOnDate(addDaysToDateString(dateStr, 1), "00:00", timeZone);
}

export interface DateRangeContext {
  today: string;
  lastDate: string;
}

/** Today and today+maxFutureDays in the given zone. */
export function dateRangeContext(
  now: Date,
  timeZone: string = DEFAULT_SCHEDULING_TIMEZONE,
  maxFutureDays: number,
): DateRangeContext {
  const today = localDateString(now, timeZone);
  return { today, lastDate: addDaysToDateString(today, maxFutureDays) };
}

export function timeStringToMinutes(timeStr: string): number | null {
  if (timeStr === "24:00" || timeStr === "24:00:00") return 24 * 60;
  const parsed = parseLocalTimeString(timeStr);
  if (!parsed) return null;
  return parsed.hour * 60 + parsed.minute + (parsed.second > 0 ? parsed.second / 60 : 0);
}

export function minutesToTimeString(totalMinutes: number): string {
  if (!Number.isFinite(totalMinutes) || totalMinutes < 0) {
    throw new TypeError("minutesToTimeString: minutos inválidos");
  }
  const clamped = Math.floor(totalMinutes) % (24 * 60);
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

const NAIVE_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/;

/**
 * Parse a scheduling instant string. Strings with an explicit offset
 * or Z are parsed as-is; naive strings (without offset) are interpreted
 * in the business timezone. Returns null when invalid.
 */
export function parseSchedulingInstant(
  input: string,
  timeZone: string = DEFAULT_SCHEDULING_TIMEZONE,
): Date | null {
  if (typeof input !== "string" || input.trim() === "") return null;
  const value = input.trim();
  const naive = NAIVE_DATETIME_RE.exec(value);
  if (naive) {
    const date = parseLocalDateString(`${naive[1]}-${naive[2]}-${naive[3]}`);
    if (!date) return null;
    const hour = naive[4] ? Number(naive[4]) : 0;
    const minute = naive[5] ? Number(naive[5]) : 0;
    const second = naive[6] ? Number(naive[6]) : 0;
    const millisecond = naive[7] ? Number(naive[7].padEnd(3, "0")) : 0;
    if (hour > 23 || minute > 59 || second > 59) return null;
    return tryWallClockToInstant(
      { ...date, hour, minute, second, millisecond },
      timeZone,
    );
  }
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(value)) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed;
}

/** "Fecha y hora actual en America/Bogota: 2026-12-18 14:30 (viernes)" */
export function formatScheduleNowContext(
  now: Date,
  timeZone: string = DEFAULT_SCHEDULING_TIMEZONE,
): string {
  const parts = wallClockParts(now, timeZone);
  return `Fecha y hora actual en ${timeZone}: ${parts.date} ${parts.time} (${WEEKDAYS_ES[parts.weekday]})`;
}

export function weekdayNameEs(weekday: number): string {
  return WEEKDAYS_ES[((weekday % 7) + 7) % 7];
}
