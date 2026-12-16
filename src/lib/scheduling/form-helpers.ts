// ============================================================
// scheduling/form-helpers.ts — pure client-safe validation and
// conversion helpers for the /settings/scheduling forms.
// ============================================================

import { pesosToCents } from "@/lib/collections/amounts";

import {
  formatLocalDateTime,
  isValidTimeZone,
  localTimeOnDate,
  parseLocalDateString,
  parseLocalTimeString,
  timeStringToMinutes,
} from "./time";
import type { DepositType, LocationMode, TimeOffKind } from "./types";

export type ParsePriceResult =
  | { ok: true; cents: number | null }
  | { ok: false };

/** Empty input → no price (null). Otherwise parse COP pesos to cents. */
export function parsePriceInput(raw: string): ParsePriceResult {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, cents: null };
  if (/^0+([.,]0+)?$/.test(trimmed)) return { ok: true, cents: 0 };
  const cents = pesosToCents(trimmed);
  if (cents === null) return { ok: false };
  return { ok: true, cents };
}

/** Cents → editable COP input (no decimals when exact pesos). */
export function centsToPriceInput(priceCents: number | null): string {
  if (priceCents === null || !Number.isFinite(priceCents)) return "";
  if (priceCents % 100 === 0) return String(priceCents / 100);
  return (priceCents / 100).toFixed(2).replace(".", ",");
}

/** Parse comma/space separated reminder offsets (5..20160, max 5). */
export function parseReminderOffsets(raw: string): number[] | null {
  const parts = raw
    .split(/[\s,;]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length > 5) return null;
  const values: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 5 || value > 20160) return null;
    values.push(value);
  }
  return values;
}

/** "YYYY-MM-DDTHH:mm" wall-clock in timezone → ISO UTC instant. */
export function wallClockInputToIso(
  local: string,
  timezone: string,
): string | null {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?$/.exec(
    local.trim(),
  );
  if (!match) return null;
  const date = match[1];
  if (!parseLocalDateString(date)) return null;
  const time = match[3] ? `${match[2]}:${match[3]}` : match[2];
  if (!parseLocalTimeString(time)) return null;
  try {
    const instant = localTimeOnDate(date, time, timezone);
    return instant ? instant.toISOString() : null;
  } catch {
    return null;
  }
}

export function isoToWallClockInput(iso: string, timezone: string): string {
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) return "";
  try {
    return formatLocalDateTime(instant, timezone).replace(" ", "T");
  } catch {
    return "";
  }
}

export interface ServiceFormFields {
  name: string;
  description: string;
  durationMin: string;
  bufferBeforeMin: string;
  bufferAfterMin: string;
  price: string;
  locationMode: LocationMode;
  locationText: string;
  depositRequired: boolean;
  depositType: DepositType;
  depositValue: string;
}

export type ServiceFieldError =
  | "name"
  | "description"
  | "duration"
  | "buffers"
  | "price"
  | "locationText"
  | "deposit";

function parseIntStrict(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

export function validateServiceFields(
  fields: ServiceFormFields,
):
  | {
      ok: true;
      priceCents: number | null;
      depositRequired: boolean;
      depositType: DepositType;
      depositValue: number | null;
    }
  | { ok: false; errors: ServiceFieldError[] } {
  const errors: ServiceFieldError[] = [];
  const name = fields.name.trim();
  if (name.length < 1 || name.length > 120) errors.push("name");
  if (fields.description.length > 1000) errors.push("description");
  const duration = parseIntStrict(fields.durationMin);
  if (duration === null || duration < 5 || duration > 480) errors.push("duration");
  const before = parseIntStrict(fields.bufferBeforeMin);
  const after = parseIntStrict(fields.bufferAfterMin);
  if (
    before === null ||
    after === null ||
    before < 0 ||
    before > 120 ||
    after < 0 ||
    after > 120
  ) {
    errors.push("buffers");
  }
  const price = parsePriceInput(fields.price);
  if (!price.ok) errors.push("price");
  if (fields.locationText.length > 300) errors.push("locationText");

  const depositType: DepositType = fields.depositType;
  if (depositType !== "fixed" && depositType !== "percent") {
    errors.push("deposit");
  }
  let depositValue: number | null = null;
  if (fields.depositRequired) {
    if (depositType === "fixed") {
      const parsed = parsePriceInput(fields.depositValue);
      if (!parsed.ok || parsed.cents === null || parsed.cents <= 0) {
        errors.push("deposit");
      } else {
        depositValue = parsed.cents;
      }
    } else {
      const pct = parseIntStrict(fields.depositValue);
      if (pct === null || pct < 1 || pct > 100) {
        errors.push("deposit");
      } else if (!price.ok || price.cents === null || price.cents <= 0) {
        errors.push("deposit");
      } else if (Math.floor((price.cents * pct) / 100) <= 0) {
        errors.push("deposit");
      } else {
        depositValue = pct;
      }
    }
  }

  if (errors.length > 0 || !price.ok) return { ok: false, errors };
  return {
    ok: true,
    priceCents: price.cents,
    depositRequired: fields.depositRequired,
    depositType,
    depositValue: fields.depositRequired ? depositValue : null,
  };
}

export interface StaffFormFields {
  name: string;
  title: string;
  timezone: string;
}

export type StaffFieldError = "name" | "title" | "timezone";

export function validateStaffFields(
  fields: StaffFormFields,
): { ok: true } | { ok: false; errors: StaffFieldError[] } {
  const errors: StaffFieldError[] = [];
  const name = fields.name.trim();
  if (name.length < 1 || name.length > 120) errors.push("name");
  if (fields.title.length > 120) errors.push("title");
  if (!isValidTimeZone(fields.timezone.trim())) errors.push("timezone");
  return errors.length > 0 ? { ok: false, errors } : { ok: true };
}

export interface RuleRowInput {
  weekday: number;
  start_local: string;
  end_local: string;
}

export type RuleFieldError = "time" | "range";

export function validateRuleRows(
  rows: readonly RuleRowInput[],
): { ok: true } | { ok: false; errors: RuleFieldError[] } {
  const errors = new Set<RuleFieldError>();
  for (const row of rows) {
    if (!Number.isInteger(row.weekday) || row.weekday < 0 || row.weekday > 6) {
      errors.add("range");
    }
    const start = timeStringToMinutes(row.start_local);
    const end = timeStringToMinutes(row.end_local);
    if (start === null || end === null) {
      errors.add("time");
      continue;
    }
    if (start >= end) errors.add("range");
  }
  return errors.size > 0 ? { ok: false, errors: [...errors] } : { ok: true };
}

export interface TimeOffFormFields {
  staffId: string;
  kind: TimeOffKind;
  startsLocal: string;
  endsLocal: string;
  reason: string;
}

export type TimeOffFieldError = "staff" | "dates" | "order" | "reason";

export function validateTimeOffFields(
  fields: TimeOffFormFields,
  timezone: string,
): {
  ok: true;
  startsAt: string;
  endsAt: string;
} | { ok: false; errors: TimeOffFieldError[] } {
  const errors: TimeOffFieldError[] = [];
  if (fields.staffId.trim() === "") errors.push("staff");
  const startsAt = wallClockInputToIso(fields.startsLocal, timezone);
  const endsAt = wallClockInputToIso(fields.endsLocal, timezone);
  if (!startsAt || !endsAt) errors.push("dates");
  if (startsAt && endsAt && Date.parse(endsAt) <= Date.parse(startsAt)) {
    errors.push("order");
  }
  if (fields.reason.length > 200) errors.push("reason");
  if (errors.length > 0 || !startsAt || !endsAt) return { ok: false, errors };
  return { ok: true, startsAt, endsAt };
}

export interface PolicyFormFields {
  timezone: string;
  slotIntervalMin: string;
  minNoticeMin: string;
  maxFutureDays: string;
  holdTtlMin: string;
  depositHoldMin: string;
  reminderOffsets: string;
  reminderTemplateName: string;
  reminderTemplateLanguage: string;
  cancellationWindowHours: string;
  rescheduleWindowHours: string;
  cancellationPolicyText: string;
}

export type PolicyFieldError =
  | "timezone"
  | "slotInterval"
  | "minNotice"
  | "maxFuture"
  | "holdTtl"
  | "depositHold"
  | "offsets"
  | "templateName"
  | "cancellationWindow"
  | "rescheduleWindow"
  | "policyText";

export function validatePolicyFields(
  fields: PolicyFormFields,
): { ok: true; offsets: number[] } | { ok: false; errors: PolicyFieldError[] } {
  const errors: PolicyFieldError[] = [];
  if (!isValidTimeZone(fields.timezone.trim())) errors.push("timezone");
  const slot = parseIntStrict(fields.slotIntervalMin);
  if (slot === null || slot < 5 || slot > 60) errors.push("slotInterval");
  const minNotice = parseIntStrict(fields.minNoticeMin);
  if (minNotice === null || minNotice < 0 || minNotice > 10080) {
    errors.push("minNotice");
  }
  const maxFuture = parseIntStrict(fields.maxFutureDays);
  if (maxFuture === null || maxFuture < 1 || maxFuture > 365) {
    errors.push("maxFuture");
  }
  const holdTtl = parseIntStrict(fields.holdTtlMin);
  if (holdTtl === null || holdTtl < 1 || holdTtl > 30) errors.push("holdTtl");
  const depositHold = parseIntStrict(fields.depositHoldMin);
  if (depositHold === null || depositHold < 5 || depositHold > 1440) {
    errors.push("depositHold");
  }
  const offsets = parseReminderOffsets(fields.reminderOffsets);
  if (offsets === null) errors.push("offsets");
  if (fields.reminderTemplateName.trim().length > 120) errors.push("templateName");
  const cancelWindow = parseIntStrict(fields.cancellationWindowHours);
  if (cancelWindow === null || cancelWindow < 0 || cancelWindow > 168) {
    errors.push("cancellationWindow");
  }
  const rescheduleWindow = parseIntStrict(fields.rescheduleWindowHours);
  if (rescheduleWindow === null || rescheduleWindow < 0 || rescheduleWindow > 168) {
    errors.push("rescheduleWindow");
  }
  if (fields.cancellationPolicyText.length > 1000) errors.push("policyText");
  if (errors.length > 0 || offsets === null) return { ok: false, errors };
  return { ok: true, offsets };
}
