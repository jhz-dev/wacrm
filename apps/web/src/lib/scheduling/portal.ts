// ============================================================
// scheduling/portal.ts — server-side self-service portal core.
//
// All portal operations are authenticated ONLY by the signed token
// (portal-token.ts). Every DB lookup is scoped by BOTH appointment id
// and account id from the token payload; token errors map to generic
// 401/410/404 responses without revealing whether a resource exists.
//
// Writes reuse the booking core/RPCs with actor_type='portal' so the
// same policy windows, anti-double-booking exclusion constraint and
// reminder reschedule/cancel updates apply. Writes additionally require
// the scheduling module/global flag to be active; reads stay available
// for a valid token so the customer isn't stranded if the plan lapses.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { isUuid } from "@/lib/api/v1/pagination";

import {
  cancelAppointment,
  deriveSchedulingRequestId,
  getAvailability,
  rescheduleAppointment,
} from "./booking";
import { isSchedulingAvailable, type SchedulingGateDeps } from "./gate";
import {
  buildCancelConfirmationMessage,
  buildRescheduleConfirmationMessage,
  sendSchedulingMessage,
} from "./notifications";
import {
  buildPortalUrlForAppointment,
  verifyPortalToken,
  type PortalTokenFailure,
  type PortalTokenPayload,
} from "./portal-token";
import { getSchedulingSettings } from "./settings";
import { addDaysToDateString, formatLocalDateTime, localDateString } from "./time";
import {
  DEFAULT_SCHEDULING_TIMEZONE,
  type AppointmentStatus,
  type AvailabilityErrorCode,
  type AvailabilityResult,
  type BookingErrorCode,
  type CancelAppointmentResult,
  type LocationMode,
  type PortalAppointmentSummary,
  type RescheduleAppointmentResult,
  type SchedulingSettings,
} from "./types";

const HOUR_MS = 3_600_000;
const ACTIVE_STATUSES: readonly AppointmentStatus[] = [
  "held",
  "pending_payment",
  "confirmed",
];

export type PortalErrorCode =
  | "portal_not_configured"
  | "invalid_token"
  | "token_expired"
  | "portal_disabled"
  | "module_inactive"
  | "invalid_request"
  | "query_failed"
  | BookingErrorCode
  | AvailabilityErrorCode;

export interface PortalFailure {
  ok: false;
  errorCode: PortalErrorCode;
}

export type PortalResult<T> = ({ ok: true } & T) | PortalFailure;

export function portalTokenFailureCode(
  reason: PortalTokenFailure,
): PortalErrorCode {
  if (reason === "missing_secret") return "portal_not_configured";
  if (reason === "expired") return "token_expired";
  return "invalid_token";
}

export function portalErrorStatus(code: string): number {
  switch (code) {
    case "portal_not_configured":
      return 503;
    case "invalid_token":
      return 401;
    case "token_expired":
      return 410;
    case "portal_disabled":
    case "module_inactive":
      return 403;
    case "not_found":
    case "service_not_found":
    case "staff_not_found":
    case "no_staff":
      return 404;
    case "slot_taken":
    case "hold_expired":
    case "hold_mismatch":
    case "idempotency_conflict":
    case "policy_window":
    case "invalid_status":
    case "conflict":
      return 409;
    case "calendar_unavailable":
    case "deposit_unavailable":
      return 503;
    case "deposit_link_failed":
      return 409;
    case "query_failed":
      return 500;
    default:
      return 400;
  }
}

interface PortalAppointmentRow {
  id: string;
  account_id: string;
  contact_id: string;
  conversation_id: string | null;
  service_id: string;
  staff_id: string;
  starts_at: string;
  ends_at: string;
  timezone: string | null;
  status: AppointmentStatus;
  price_cents: number | null;
  deposit_amount_cents: number | null;
  deposit_paid_at: string | null;
}

interface PortalServiceRow {
  id: string;
  name: string;
  description: string | null;
  location_mode: LocationMode | null;
  location_text: string | null;
}

interface PortalStaffRow {
  id: string;
  name: string;
  title: string | null;
}

function verifyOrFail(
  token: string,
  now: Date,
  env?: NodeJS.ProcessEnv,
):
  | { ok: true; payload: PortalTokenPayload }
  | { ok: false; failure: PortalFailure } {
  const verified = verifyPortalToken(token, {
    now,
    ...(env ? { env } : {}),
  });
  if (!verified.ok) {
    return {
      ok: false,
      failure: {
        ok: false,
        errorCode: portalTokenFailureCode(verified.reason),
      },
    };
  }
  return { ok: true, payload: verified.payload };
}

async function loadPortalAppointment(
  db: SupabaseClient,
  payload: PortalTokenPayload,
): Promise<
  | { ok: true; appointment: PortalAppointmentRow }
  | { ok: false; failure: PortalFailure }
> {
  const { data, error } = await db
    .from("appointments")
    .select(
      "id, account_id, contact_id, conversation_id, service_id, staff_id, starts_at, ends_at, timezone, status, price_cents, deposit_amount_cents, deposit_paid_at",
    )
    .eq("id", payload.apid)
    .eq("account_id", payload.aid)
    .maybeSingle();
  if (error) {
    console.error(
      "[portal] appointment lookup failed:",
      JSON.stringify({ code: error.code }),
    );
    return { ok: false, failure: { ok: false, errorCode: "query_failed" } };
  }
  if (!data || typeof data !== "object") {
    return { ok: false, failure: { ok: false, errorCode: "not_found" } };
  }
  const row = data as Record<string, unknown>;
  if (
    typeof row.id !== "string" ||
    typeof row.account_id !== "string" ||
    typeof row.contact_id !== "string" ||
    typeof row.service_id !== "string" ||
    typeof row.staff_id !== "string" ||
    typeof row.starts_at !== "string" ||
    typeof row.ends_at !== "string" ||
    typeof row.status !== "string"
  ) {
    return { ok: false, failure: { ok: false, errorCode: "not_found" } };
  }
  return {
    ok: true,
    appointment: {
      id: row.id,
      account_id: row.account_id,
      contact_id: row.contact_id,
      conversation_id:
        typeof row.conversation_id === "string" ? row.conversation_id : null,
      service_id: row.service_id,
      staff_id: row.staff_id,
      starts_at: row.starts_at,
      ends_at: row.ends_at,
      timezone: typeof row.timezone === "string" ? row.timezone : null,
      status: row.status as AppointmentStatus,
      price_cents:
        typeof row.price_cents === "number" ? row.price_cents : null,
      deposit_amount_cents:
        typeof row.deposit_amount_cents === "number"
          ? row.deposit_amount_cents
          : null,
      deposit_paid_at:
        typeof row.deposit_paid_at === "string" ? row.deposit_paid_at : null,
    },
  };
}

async function loadPortalSettings(
  db: SupabaseClient,
  accountId: string,
): Promise<
  | { ok: true; settings: SchedulingSettings }
  | { ok: false; failure: PortalFailure }
> {
  try {
    return { ok: true, settings: await getSchedulingSettings(db, accountId) };
  } catch {
    return { ok: false, failure: { ok: false, errorCode: "query_failed" } };
  }
}

async function loadPortalNames(
  db: SupabaseClient,
  appointment: PortalAppointmentRow,
): Promise<
  | {
      ok: true;
      businessName: string;
      service: PortalServiceRow;
      staff: PortalStaffRow;
    }
  | { ok: false; failure: PortalFailure }
> {
  const [accountRes, serviceRes, staffRes] = await Promise.all([
    db
      .from("accounts")
      .select("name")
      .eq("id", appointment.account_id)
      .maybeSingle(),
    db
      .from("scheduling_services")
      .select("id, name, description, location_mode, location_text")
      .eq("id", appointment.service_id)
      .eq("account_id", appointment.account_id)
      .maybeSingle(),
    db
      .from("scheduling_staff")
      .select("id, name, title")
      .eq("id", appointment.staff_id)
      .eq("account_id", appointment.account_id)
      .maybeSingle(),
  ]);
  if (accountRes.error || serviceRes.error || staffRes.error) {
    return { ok: false, failure: { ok: false, errorCode: "query_failed" } };
  }
  const accountRow = accountRes.data as Record<string, unknown> | null;
  const serviceRow = serviceRes.data as Record<string, unknown> | null;
  const staffRow = staffRes.data as Record<string, unknown> | null;
  if (!serviceRow || !staffRow) {
    return { ok: false, failure: { ok: false, errorCode: "not_found" } };
  }
  const locationMode =
    serviceRow.location_mode === "in_person" ||
    serviceRow.location_mode === "virtual" ||
    serviceRow.location_mode === "phone" ||
    serviceRow.location_mode === "other"
      ? serviceRow.location_mode
      : null;
  return {
    ok: true,
    businessName:
      typeof accountRow?.name === "string" ? accountRow.name : "Chatteo",
    service: {
      id: String(serviceRow.id ?? appointment.service_id),
      name: typeof serviceRow.name === "string" ? serviceRow.name : "",
      description:
        typeof serviceRow.description === "string"
          ? serviceRow.description
          : null,
      location_mode: locationMode,
      location_text:
        typeof serviceRow.location_text === "string"
          ? serviceRow.location_text
          : null,
    },
    staff: {
      id: String(staffRow.id ?? appointment.staff_id),
      name: typeof staffRow.name === "string" ? staffRow.name : "",
      title: typeof staffRow.title === "string" ? staffRow.title : null,
    },
  };
}

function computePortalFlags(
  appointment: PortalAppointmentRow,
  settings: SchedulingSettings,
  now: Date,
): { can_cancel: boolean; can_reschedule: boolean } {
  const startMs = Date.parse(appointment.starts_at);
  const nowMs = now.getTime();
  const active = ACTIVE_STATUSES.includes(appointment.status);
  const validStart = Number.isFinite(startMs) && Number.isFinite(nowMs);
  const canCancel =
    active &&
    validStart &&
    nowMs <= startMs - settings.cancellation_window_hours * HOUR_MS;
  const canReschedule =
    appointment.status === "confirmed" &&
    validStart &&
    nowMs <= startMs - settings.reschedule_window_hours * HOUR_MS;
  return { can_cancel: canCancel, can_reschedule: canReschedule };
}

export interface PortalOptions {
  now?: Date;
  env?: NodeJS.ProcessEnv;
  hasModule?: SchedulingGateDeps["hasModule"];
  isEnabled?: SchedulingGateDeps["isEnabled"];
}

async function ensurePortalWritable(
  appointment: PortalAppointmentRow,
  settings: SchedulingSettings,
  options: PortalOptions,
): Promise<PortalFailure | null> {
  if (!settings.portal_enabled) {
    return { ok: false, errorCode: "portal_disabled" };
  }
  const allowed = await isSchedulingAvailable(appointment.account_id, {
    ...(options.hasModule ? { hasModule: options.hasModule } : {}),
    ...(options.isEnabled ? { isEnabled: options.isEnabled } : {}),
  });
  if (!allowed) return { ok: false, errorCode: "module_inactive" };
  return null;
}

// ------------------------------------------------------------
// GET summary
// ------------------------------------------------------------

export async function getPortalAppointment(
  db: SupabaseClient,
  token: string,
  options: PortalOptions = {},
): Promise<PortalResult<{ appointment: PortalAppointmentSummary }>> {
  const now = options.now ?? new Date();
  const verified = verifyOrFail(token, now, options.env);
  if (!verified.ok) return verified.failure;

  const loaded = await loadPortalAppointment(db, verified.payload);
  if (!loaded.ok) return loaded.failure;
  const appointment = loaded.appointment;

  const settingsRes = await loadPortalSettings(db, appointment.account_id);
  if (!settingsRes.ok) return settingsRes.failure;
  const settings = settingsRes.settings;
  if (!settings.portal_enabled) {
    return { ok: false, errorCode: "portal_disabled" };
  }

  const names = await loadPortalNames(db, appointment);
  if (!names.ok) return names.failure;

  const tz =
    appointment.timezone || settings.timezone || DEFAULT_SCHEDULING_TIMEZONE;
  let startLocal = appointment.starts_at;
  try {
    startLocal = formatLocalDateTime(new Date(appointment.starts_at), tz);
  } catch {
    startLocal = appointment.starts_at;
  }
  const flags = computePortalFlags(appointment, settings, now);
  return {
    ok: true,
    appointment: {
      id: appointment.id,
      status: appointment.status,
      starts_at: appointment.starts_at,
      ends_at: appointment.ends_at,
      start_local: startLocal,
      timezone: tz,
      business_name: names.businessName,
      service_name: names.service.name,
      service_description: names.service.description,
      staff_name: names.staff.name,
      staff_title: names.staff.title,
      location_mode: names.service.location_mode,
      location_text: names.service.location_text,
      price_cents: appointment.price_cents,
      deposit_amount_cents: appointment.deposit_amount_cents,
      deposit_paid: appointment.deposit_paid_at !== null,
      policy_text: settings.cancellation_policy_text,
      can_cancel: flags.can_cancel,
      can_reschedule: flags.can_reschedule,
      cancellation_window_hours: settings.cancellation_window_hours,
      reschedule_window_hours: settings.reschedule_window_hours,
    },
  };
}

// ------------------------------------------------------------
// GET availability (same service/staff, 14-day horizon)
// ------------------------------------------------------------

export const PORTAL_AVAILABILITY_DAYS = 14;

export type PortalAvailability = Extract<AvailabilityResult, { ok: true }>;

export async function getPortalAvailability(
  db: SupabaseClient,
  token: string,
  options: PortalOptions = {},
): Promise<PortalResult<{ availability: PortalAvailability }>> {
  const now = options.now ?? new Date();
  const verified = verifyOrFail(token, now, options.env);
  if (!verified.ok) return verified.failure;
  const loaded = await loadPortalAppointment(db, verified.payload);
  if (!loaded.ok) return loaded.failure;
  const appointment = loaded.appointment;
  const settingsRes = await loadPortalSettings(db, appointment.account_id);
  if (!settingsRes.ok) return settingsRes.failure;
  const settings = settingsRes.settings;
  if (!settings.portal_enabled) {
    return { ok: false, errorCode: "portal_disabled" };
  }
  if (appointment.status !== "confirmed") {
    return { ok: false, errorCode: "invalid_status" };
  }
  const tz =
    appointment.timezone || settings.timezone || DEFAULT_SCHEDULING_TIMEZONE;
  const today = localDateString(now, tz);
  const toDate = addDaysToDateString(today, PORTAL_AVAILABILITY_DAYS - 1);
  const result = await getAvailability(db, {
    accountId: appointment.account_id,
    serviceId: appointment.service_id,
    staffId: appointment.staff_id,
    date: today,
    toDate,
    now,
    maxRangeDays: PORTAL_AVAILABILITY_DAYS,
    maxSlots: 200,
  });
  if (!result.ok) {
    return {
      ok: false,
      errorCode: result.error_code as PortalErrorCode,
    };
  }
  return { ok: true, availability: result };
}

// ------------------------------------------------------------
// POST reschedule
// ------------------------------------------------------------

export interface PortalRescheduleInput {
  startsAt: string;
  staffId?: string | null;
  requestId?: string | null;
}

export async function portalRescheduleAppointment(
  db: SupabaseClient,
  token: string,
  input: PortalRescheduleInput,
  options: PortalOptions = {},
): Promise<PortalResult<{ result: Extract<RescheduleAppointmentResult, { ok: true }> }>> {
  const now = options.now ?? new Date();
  const verified = verifyOrFail(token, now, options.env);
  if (!verified.ok) return verified.failure;

  const loaded = await loadPortalAppointment(db, verified.payload);
  if (!loaded.ok) return loaded.failure;
  const appointment = loaded.appointment;

  const settingsRes = await loadPortalSettings(db, appointment.account_id);
  if (!settingsRes.ok) return settingsRes.failure;
  const settings = settingsRes.settings;
  const denied = await ensurePortalWritable(appointment, settings, options);
  if (denied) return denied;

  if (
    typeof input.startsAt !== "string" ||
    input.startsAt.trim() === "" ||
    !Number.isFinite(Date.parse(input.startsAt))
  ) {
    return { ok: false, errorCode: "invalid_slot" };
  }
  if (input.staffId !== undefined && input.staffId !== null && !isUuid(input.staffId)) {
    return { ok: false, errorCode: "invalid_request" };
  }
  const idempotencyKey =
    input.requestId && isUuid(input.requestId)
      ? input.requestId
      : deriveSchedulingRequestId({
          accountId: appointment.account_id,
          conversationId: `portal:${appointment.id}`,
          contactId: appointment.contact_id,
          tool: "portal_reschedule",
          args: {
            appointment_id: appointment.id,
            starts_at: input.startsAt,
            staff_id: input.staffId ?? null,
          },
        });

  const result = await rescheduleAppointment(db, {
    accountId: appointment.account_id,
    appointmentId: appointment.id,
    newStaffId: input.staffId ?? null,
    startsAt: input.startsAt,
    actorType: "portal",
    actorId: null,
    idempotencyKey,
    now,
  });
  if (!result.ok) {
    return { ok: false, errorCode: result.errorCode as PortalErrorCode };
  }

  if (appointment.conversation_id) {
    const names = await loadPortalNames(db, appointment);
    if (names.ok) {
      const tz = result.timezone || appointment.timezone || settings.timezone;
      const portalUrl = buildPortalUrlForAppointment({
        accountId: appointment.account_id,
        appointmentId: appointment.id,
        startsAt: result.startsAt,
        portalEnabled: settings.portal_enabled,
        now,
        env: options.env,
      });
      const text = buildRescheduleConfirmationMessage({
        serviceName: names.service.name,
        staffName: names.staff.name,
        startsAt: result.startsAt,
        previousStartsAt: appointment.starts_at,
        timezone: tz,
        priceCents: appointment.price_cents,
        policyText: settings.cancellation_policy_text,
        portalUrl,
      });
      await sendSchedulingMessage({
        db,
        accountId: appointment.account_id,
        conversationId: appointment.conversation_id,
        senderUserId: null,
        text,
      });
    }
  }

  return { ok: true, result };
}

// ------------------------------------------------------------
// POST cancel
// ------------------------------------------------------------

export interface PortalCancelInput {
  reason?: string | null;
  requestId?: string | null;
}

export async function portalCancelAppointment(
  db: SupabaseClient,
  token: string,
  input: PortalCancelInput,
  options: PortalOptions = {},
): Promise<PortalResult<{ result: Extract<CancelAppointmentResult, { ok: true }> }>> {
  const now = options.now ?? new Date();
  const verified = verifyOrFail(token, now, options.env);
  if (!verified.ok) return verified.failure;

  const loaded = await loadPortalAppointment(db, verified.payload);
  if (!loaded.ok) return loaded.failure;
  const appointment = loaded.appointment;

  const settingsRes = await loadPortalSettings(db, appointment.account_id);
  if (!settingsRes.ok) return settingsRes.failure;
  const settings = settingsRes.settings;
  const denied = await ensurePortalWritable(appointment, settings, options);
  if (denied) return denied;

  const reason = input.reason?.trim() ? input.reason.trim() : null;
  if (reason !== null && reason.length > 200) {
    return { ok: false, errorCode: "invalid_reason" };
  }
  const idempotencyKey =
    input.requestId && isUuid(input.requestId)
      ? input.requestId
      : deriveSchedulingRequestId({
          accountId: appointment.account_id,
          conversationId: `portal:${appointment.id}`,
          contactId: appointment.contact_id,
          tool: "portal_cancel",
          args: { appointment_id: appointment.id, reason },
        });

  const result = await cancelAppointment(db, {
    accountId: appointment.account_id,
    appointmentId: appointment.id,
    actorType: "portal",
    actorId: null,
    reason,
    idempotencyKey,
    now,
  });
  if (!result.ok) {
    return { ok: false, errorCode: result.errorCode as PortalErrorCode };
  }

  if (!result.alreadyCancelled && appointment.conversation_id) {
    const names = await loadPortalNames(db, appointment);
    if (names.ok) {
      const tz = appointment.timezone || settings.timezone;
      const text = buildCancelConfirmationMessage({
        serviceName: names.service.name,
        staffName: names.staff.name,
        startsAt: appointment.starts_at,
        timezone: tz,
        priceCents: appointment.price_cents,
        policyText: settings.cancellation_policy_text,
      });
      await sendSchedulingMessage({
        db,
        accountId: appointment.account_id,
        conversationId: appointment.conversation_id,
        senderUserId: null,
        text,
      });
    }
  }

  return { ok: true, result };
}
