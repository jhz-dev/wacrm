// ============================================================
// scheduling/availability.ts — pure availability engine.
//
// No DB/network imports: callers load catalog/appointments/time-off
// and pass them in, which keeps this deterministic and easy to test
// across process timezones and DST transitions.
//
// Fail-closed rules:
//  - capacity > 1 -> classes_not_supported (MVP capacity = 1).
//  - calendarBlocked staff -> calendar_unavailable (or filtered out
//    for multi-staff when another healthy staff remains).
//  - expired holds / pending_payment rows are ignored on read.
// ============================================================

import {
  addDaysToDateString,
  dateRangeContext,
  endOfLocalDay,
  formatLocalDateTime,
  localDateString,
  localTimeOnDate,
  localTimeString,
  parseLocalDateString,
  startOfLocalDay,
  timeStringToMinutes,
  weekdayOfDateString,
} from "./time";
import {
  DEFAULT_SCHEDULING_TIMEZONE,
  type AvailabilityAppointment,
  type AvailabilityErrorCode,
  type AvailabilityResult,
  type ComputeAvailabilityInput,
  type SchedulingAvailabilityRule,
  type SchedulingSettings,
  type Slot,
} from "./types";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export const AVAILABILITY_ERROR_MESSAGES: Record<AvailabilityErrorCode, string> = {
  classes_not_supported:
    "Las citas con cupo para clases no están disponibles todavía.",
  calendar_unavailable:
    "La agenda externa de este profesional no está disponible en este momento; intenta con otro horario o profesional.",
  no_staff: "No hay profesionales disponibles para este servicio.",
  invalid_range: "El rango de fechas no es válido.",
  date_in_past: "No se puede consultar disponibilidad en fechas pasadas.",
  range_too_long: "El rango de fechas es demasiado largo.",
  service_inactive: "El servicio no está activo.",
  service_not_found: "El servicio no existe o no está disponible.",
  staff_not_found: "El profesional no existe o no está disponible.",
  query_failed: "No se pudo consultar la disponibilidad.",
};

function availabilityError(
  errorCode: AvailabilityErrorCode,
): AvailabilityResult {
  return {
    ok: false,
    error_code: errorCode,
    error: AVAILABILITY_ERROR_MESSAGES[errorCode],
  };
}

function parseMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function overlaps(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): boolean {
  return aStart < bEnd && aEnd > bStart;
}

function diffDays(start: string, end: string): number {
  const a = parseLocalDateString(start);
  const b = parseLocalDateString(end);
  if (!a || !b) return Number.NaN;
  const aMs = Date.UTC(a.year, a.month - 1, a.day);
  const bMs = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((bMs - aMs) / DAY_MS);
}

function appointmentBlocks(appt: AvailabilityAppointment, nowMs: number): boolean {
  if (appt.status === "confirmed") return true;
  if (appt.status !== "held" && appt.status !== "pending_payment") return false;
  if (appt.hold_expires_at) {
    const expiry = parseMs(appt.hold_expires_at);
    if (expiry !== null && expiry <= nowMs) return false;
  }
  return true;
}

interface Interval {
  start: number;
  end: number;
}

function mergeWindows(windows: Interval[]): Interval[] {
  if (windows.length <= 1) return windows;
  const sorted = [...windows].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Interval[] = [];
  for (const win of sorted) {
    const last = merged[merged.length - 1];
    if (!last || win.start > last.end) {
      merged.push({ ...win });
    } else if (win.end > last.end) {
      last.end = win.end;
    }
  }
  return merged;
}

function ruleApplies(rule: SchedulingAvailabilityRule, dateStr: string, weekday: number): boolean {
  if (rule.weekday !== weekday) return false;
  if (rule.valid_from && dateStr < rule.valid_from) return false;
  if (rule.valid_to && dateStr > rule.valid_to) return false;
  return timeStringToMinutes(rule.start_local) !== null
    && timeStringToMinutes(rule.end_local) !== null;
}

export function computeAvailability(
  input: ComputeAvailabilityInput,
): AvailabilityResult {
  const { service, settings, now } = input;

  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    return availabilityError("invalid_range");
  }
  if (service.capacity > 1) {
    return availabilityError("classes_not_supported");
  }
  if (!service.active) {
    return availabilityError("service_inactive");
  }

  const businessTz = settings.timezone || DEFAULT_SCHEDULING_TIMEZONE;
  const nowMs = now.getTime();

  const activeCandidates = input.staff.filter(
    (s) => s.active && (!input.staffId || s.id === input.staffId),
  );
  if (activeCandidates.length === 0) {
    return availabilityError("no_staff");
  }
  const healthyStaff = activeCandidates.filter((s) => !s.calendarBlocked);
  if (input.staffId && healthyStaff.length === 0) {
    return availabilityError("calendar_unavailable");
  }
  if (healthyStaff.length === 0) {
    return availabilityError("calendar_unavailable");
  }

  const today = localDateString(now, businessTz);
  const maxFutureDays = Math.max(1, settings.max_future_days || 60);
  const { lastDate: lastAllowedDate } = dateRangeContext(now, businessTz, maxFutureDays);
  const maxRangeDays = Math.max(1, input.maxRangeDays ?? 366);

  const rangeStart = input.rangeStartDate ?? today;
  const requestedEnd = input.rangeEndDate ?? lastAllowedDate;

  if (!parseLocalDateString(rangeStart) || !parseLocalDateString(requestedEnd)) {
    return availabilityError("invalid_range");
  }
  if (rangeStart < today) {
    return availabilityError("date_in_past");
  }
  if (requestedEnd < rangeStart) {
    return availabilityError("invalid_range");
  }
  if (rangeStart > lastAllowedDate) {
    return availabilityError("invalid_range");
  }
  const rangeEnd = requestedEnd > lastAllowedDate ? lastAllowedDate : requestedEnd;
  const totalDays = diffDays(rangeStart, rangeEnd) + 1;
  if (!Number.isFinite(totalDays) || totalDays < 1) {
    return availabilityError("invalid_range");
  }
  if (totalDays > maxRangeDays) {
    return availabilityError("range_too_long");
  }

  const slotStepMs = Math.max(1, settings.slot_interval_min || 15) * MINUTE_MS;
  const durationMs = Math.max(1, service.duration_min) * MINUTE_MS;
  const bufferBeforeMs = Math.max(0, service.buffer_before_min) * MINUTE_MS;
  const bufferAfterMs = Math.max(0, service.buffer_after_min) * MINUTE_MS;
  const minNoticeInstant = nowMs + Math.max(0, settings.min_notice_min) * MINUTE_MS;
  const maxFutureInstant = nowMs + maxFutureDays * DAY_MS;

  const rulesByStaff = new Map<string, SchedulingAvailabilityRule[]>();
  for (const rule of input.rules) {
    const list = rulesByStaff.get(rule.staff_id) ?? [];
    list.push(rule);
    rulesByStaff.set(rule.staff_id, list);
  }

  const blocksByStaff = new Map<string, Interval[]>();
  const extrasByStaff = new Map<string, Interval[]>();
  for (const t of input.timeOff) {
    const start = parseMs(t.starts_at);
    const end = parseMs(t.ends_at);
    if (start === null || end === null || end <= start) continue;
    const map = t.kind === "extra" ? extrasByStaff : blocksByStaff;
    const list = map.get(t.staff_id) ?? [];
    list.push({ start, end });
    map.set(t.staff_id, list);
  }

  const appointmentsByStaff = new Map<string, Interval[]>();
  for (const appt of input.appointments) {
    if (!appointmentBlocks(appt, nowMs)) continue;
    const start = parseMs(appt.blocked_starts_at ?? appt.starts_at);
    const end = parseMs(appt.blocked_ends_at ?? appt.ends_at);
    if (start === null || end === null || end <= start) continue;
    const list = appointmentsByStaff.get(appt.staff_id) ?? [];
    list.push({ start, end });
    appointmentsByStaff.set(appt.staff_id, list);
  }

  const busyByStaff = new Map<string, Interval[]>();
  for (const block of input.busyBlocks ?? []) {
    const start = parseMs(block.starts_at);
    const end = parseMs(block.ends_at);
    if (start === null || end === null || end <= start) continue;
    const list = busyByStaff.get(block.staff_id) ?? [];
    list.push({ start, end });
    busyByStaff.set(block.staff_id, list);
  }

  const collected: Array<{ slot: Slot; startMs: number; staffId: string }> = [];
  const seen = new Set<string>();

  for (const staff of healthyStaff) {
    const staffTz = staff.timezone || businessTz;
    const staffRules = rulesByStaff.get(staff.id) ?? [];
    const staffBlocks = blocksByStaff.get(staff.id) ?? [];
    const staffExtras = extrasByStaff.get(staff.id) ?? [];
    const staffAppointments = appointmentsByStaff.get(staff.id) ?? [];
    const staffBusy = busyByStaff.get(staff.id) ?? [];

    let dateStr = rangeStart;
    for (let dayIndex = 0; dayIndex < totalDays; dayIndex++) {
      const weekday = weekdayOfDateString(dateStr);
      const windows: Interval[] = [];

      for (const rule of staffRules) {
        if (!ruleApplies(rule, dateStr, weekday)) continue;
        const start = localTimeOnDate(dateStr, rule.start_local, staffTz);
        const end = localTimeOnDate(dateStr, rule.end_local, staffTz);
        if (!start || !end || end.getTime() <= start.getTime()) continue;
        windows.push({ start: start.getTime(), end: end.getTime() });
      }

      if (staffExtras.length > 0) {
        const dayStart = startOfLocalDay(dateStr, staffTz);
        const dayEnd = endOfLocalDay(dateStr, staffTz);
        if (dayStart && dayEnd) {
          const ds = dayStart.getTime();
          const de = dayEnd.getTime();
          for (const extra of staffExtras) {
            const clippedStart = Math.max(extra.start, ds);
            const clippedEnd = Math.min(extra.end, de);
            if (clippedEnd > clippedStart) {
              windows.push({ start: clippedStart, end: clippedEnd });
            }
          }
        }
      }

      const merged = mergeWindows(windows);
      for (const window of merged) {
        let cursor = window.start;
        while (cursor + durationMs <= window.end) {
          const startMs = cursor;
          const endMs = cursor + durationMs;
          cursor += slotStepMs;

          if (startMs < minNoticeInstant || startMs > maxFutureInstant) continue;

          const occupiedStart = startMs - bufferBeforeMs;
          const occupiedEnd = endMs + bufferAfterMs;

          if (
            staffAppointments.some((b) =>
              overlaps(occupiedStart, occupiedEnd, b.start, b.end),
            ) ||
            staffBlocks.some((b) =>
              overlaps(occupiedStart, occupiedEnd, b.start, b.end),
            ) ||
            staffBusy.some((b) =>
              overlaps(occupiedStart, occupiedEnd, b.start, b.end),
            )
          ) {
            continue;
          }

          const key = `${startMs}|${staff.id}`;
          if (seen.has(key)) continue;
          seen.add(key);

          const startDate = new Date(startMs);
          const endDate = new Date(endMs);
          const slot: Slot = {
            starts_at: startDate.toISOString(),
            ends_at: endDate.toISOString(),
            start_local: formatLocalDateTime(startDate, businessTz),
            local_date: localDateString(startDate, businessTz),
            local_time: localTimeString(startDate, businessTz),
            timezone: businessTz,
            staff_id: staff.id,
            staff_name: staff.name,
          };
          collected.push({ slot, startMs, staffId: staff.id });
        }
      }

      dateStr = addDaysToDateString(dateStr, 1);
    }
  }

  collected.sort(
    (a, b) => a.startMs - b.startMs || a.staffId.localeCompare(b.staffId),
  );
  const total = collected.length;
  const maxSlots = Math.max(1, input.maxSlots ?? 200);
  const truncated = total > maxSlots;
  const slots = collected.slice(0, maxSlots).map((item) => item.slot);

  return {
    ok: true,
    timezone: businessTz,
    slots,
    truncated,
    total,
  };
}

/** Convenience export for callers that just want the default settings shape. */
export function withAvailabilityDefaults(
  settings: Partial<SchedulingSettings> & { account_id?: string },
): SchedulingSettings {
  return {
    account_id: settings.account_id ?? "",
    timezone: settings.timezone ?? DEFAULT_SCHEDULING_TIMEZONE,
    slot_interval_min: settings.slot_interval_min ?? 15,
    min_notice_min: settings.min_notice_min ?? 60,
    max_future_days: settings.max_future_days ?? 60,
    hold_ttl_min: settings.hold_ttl_min ?? 10,
    deposit_hold_minutes: settings.deposit_hold_minutes ?? 30,
    reminders_enabled: settings.reminders_enabled ?? true,
    reminder_offsets_min: settings.reminder_offsets_min ?? [1440, 120],
    reminder_template_name: settings.reminder_template_name ?? null,
    reminder_template_language: settings.reminder_template_language ?? null,
    cancellation_window_hours: settings.cancellation_window_hours ?? 2,
    reschedule_window_hours: settings.reschedule_window_hours ?? 2,
    cancellation_policy_text: settings.cancellation_policy_text ?? null,
    portal_enabled: settings.portal_enabled ?? true,
    auto_confirm: settings.auto_confirm ?? true,
    created_at: settings.created_at,
    updated_at: settings.updated_at,
  };
}
