// ============================================================
// scheduling/booking.ts — server core for holds, bookings,
// reschedules, cancellations, availability loading and metering.
//
// Server-only: uses node:crypto for deterministic idempotency keys
// and Supabase service-role clients passed by callers. RPCs are
// the atomic authority for tenancy/validation/exclusion.
// ============================================================

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  computeAvailability,
  AVAILABILITY_ERROR_MESSAGES,
} from "./availability";
import {
  computeDepositAmountCents,
  createDepositPaymentLink,
  expirePendingDepositAppointment,
  isDepositCheckoutAvailable,
  type DepositDeps,
} from "./deposits";
import { getSchedulingSettings } from "./settings";
import { listSchedulingStaff } from "./staff";
import {
  addDaysToDateString,
  formatLocalDateTime,
  localDateString,
} from "./time";
import {
  ACTIVE_APPOINTMENT_STATUSES,
  CALENDAR_MAX_STALENESS_MIN,
  type Appointment,
  type AppointmentSource,
  type AppointmentStatus,
  type AvailabilityAppointment,
  type AvailabilityBusyBlock,
  type AvailabilityResult,
  type BookAppointmentArgs,
  type BookAppointmentResult,
  type BookedAppointment,
  type BookingErrorCode,
  type CancelAppointmentArgs,
  type CancelAppointmentResult,
  type CancelledAppointment,
  type CreateHoldArgs,
  type CreateHoldResult,
  type ListMyAppointmentsResult,
  type MyAppointmentItem,
  type RescheduleAppointmentArgs,
  type RescheduleAppointmentResult,
  type RescheduledAppointment,
  type SchedulingAvailabilityRule,
  type SchedulingSettings,
  type SchedulingStaff,
  type SchedulingTimeOff,
} from "./types";

const HOUR_MS = 3_600_000;

export const SCHEDULING_ERROR_MESSAGES: Record<BookingErrorCode, string> = {
  service_not_found: "El servicio no existe o no está disponible.",
  service_inactive: "El servicio no está activo.",
  staff_not_found: "El profesional no existe o no está disponible.",
  staff_not_assigned: "El profesional no atiende este servicio.",
  contact_not_found: "El contacto no existe en esta cuenta.",
  conversation_not_found: "La conversación no corresponde a este contacto.",
  invalid_source: "El origen de la cita no es válido.",
  invalid_actor: "El actor de la operación no es válido.",
  invalid_slot: "El horario solicitado no es válido.",
  invalid_notes: "Las notas de la cita son demasiado largas.",
  invalid_reason: "El motivo de cancelación es demasiado largo.",
  classes_not_supported:
    "Las citas con cupo para clases no están disponibles todavía.",
  deposit_unavailable:
    "Este servicio requiere un abono y el cobro en línea no está disponible en este momento; comunícate con el negocio.",
  deposit_link_failed:
    "No se pudo generar el enlace de pago del abono; la cita no quedó reservada. Intenta de nuevo o comunícate con el negocio.",
  calendar_unavailable:
    "La agenda externa del profesional no está disponible; intenta otro horario o profesional.",
  outside_availability: "El horario solicitado está fuera de la disponibilidad.",
  time_off: "El profesional no está disponible en ese horario.",
  min_notice: "El horario es demasiado pronto; se requiere más anticipación.",
  max_future: "El horario está demasiado lejos en el futuro.",
  slot_taken: "Ese horario acaba de ocuparse; consulta otras opciones disponibles.",
  hold_not_found: "El bloqueo temporal no existe.",
  hold_expired: "El bloqueo temporal expiró; consulta nuevamente la disponibilidad.",
  hold_mismatch: "El bloqueo temporal no coincide con la cita solicitada.",
  not_found: "La cita no existe.",
  invalid_status: "La cita no se puede modificar en su estado actual.",
  policy_window:
    "La cita está dentro de la ventana de política y ya no se puede modificar por este canal; comunícate con el negocio.",
  idempotency_conflict: "La operación ya fue procesada con un resultado distinto.",
  conflict: "No se pudo completar la operación; intenta de nuevo.",
  invalid_request: "La solicitud no es válida.",
};

export function schedulingErrorMessage(code: string): string {
  return (
    SCHEDULING_ERROR_MESSAGES[code as BookingErrorCode] ??
    SCHEDULING_ERROR_MESSAGES.conflict
  );
}

function isBookingErrorCode(code: string): code is BookingErrorCode {
  return code in SCHEDULING_ERROR_MESSAGES;
}

function failure(code: string): {
  ok: false;
  errorCode: BookingErrorCode;
  error: string;
} {
  const errorCode: BookingErrorCode = isBookingErrorCode(code) ? code : "conflict";
  return {
    ok: false,
    errorCode,
    error: SCHEDULING_ERROR_MESSAGES[errorCode],
  };
}

// ------------------------------------------------------------
// Deterministic idempotency key (same pattern as payment links)
// ------------------------------------------------------------
function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => canonicalize(v));
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    if (obj[key] !== undefined) out[key] = canonicalize(obj[key]);
  }
  return out;
}

export interface DeriveRequestIdInput {
  accountId: string;
  inboundMessageId?: string | null;
  conversationId?: string | null;
  contactId?: string | null;
  tool: string;
  args: unknown;
}

/** sha256(account, inbound|conversation, contact, tool, normalized args) → UUID. */
export function deriveSchedulingRequestId(input: DeriveRequestIdInput): string {
  const payload = JSON.stringify({
    v: 1,
    account_id: input.accountId,
    inbound_message_id: input.inboundMessageId ?? null,
    conversation_id: input.conversationId ?? null,
    contact_id: input.contactId ?? null,
    tool: input.tool,
    args: canonicalize(input.args ?? null),
  });
  const hash = createHash("sha256").update(payload).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

// ------------------------------------------------------------
// RPC result plumbing
// ------------------------------------------------------------
function firstRow<T>(data: unknown): T | null {
  if (Array.isArray(data)) return (data[0] as T | undefined) ?? null;
  if (data && typeof data === "object") return data as T;
  return null;
}

function normalizeIso(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  return value;
}

export async function createHold(
  db: SupabaseClient,
  args: CreateHoldArgs,
): Promise<CreateHoldResult> {
  const now = args.now ?? new Date();
  const { data, error } = await db.rpc("scheduling_create_hold", {
    p_account_id: args.accountId,
    p_service_id: args.serviceId,
    p_staff_id: args.staffId,
    p_starts_at: args.startsAt,
    p_contact_id: args.contactId,
    p_conversation_id: args.conversationId ?? null,
    p_source: args.source,
    p_idempotency_key: args.idempotencyKey ?? null,
    p_now: now.toISOString(),
  });
  if (error) {
    console.error("[scheduling] create_hold rpc failed:", error.code);
    return failure("conflict");
  }
  const row = firstRow<{
    ok: boolean;
    error_code: string | null;
    appointment_id: string | null;
    expires_at: string | null;
  }>(data);
  if (!row) return failure("conflict");
  if (!row.ok) return failure(row.error_code ?? "conflict");
  if (!row.appointment_id) return failure("conflict");
  return {
    ok: true,
    appointmentId: row.appointment_id,
    expiresAt: normalizeIso(row.expires_at) ?? "",
  };
}

interface ServiceDepositLookup {
  id: string;
  name: string;
  price_cents: number | null;
  deposit_required?: boolean | null;
  deposit_type?: string | null;
  deposit_value?: number | null;
}

async function loadServiceDepositLookup(
  db: SupabaseClient,
  accountId: string,
  serviceId: string,
): Promise<
  | { ok: true; service: ServiceDepositLookup | null }
  | { ok: false }
> {
  const { data, error } = await db
    .from("scheduling_services")
    .select("id, name, price_cents, deposit_required, deposit_type, deposit_value")
    .eq("account_id", accountId)
    .eq("id", serviceId)
    .maybeSingle();
  if (error) {
    console.error("[scheduling] service deposit lookup failed:", error.code);
    return { ok: false };
  }
  return { ok: true, service: (data as ServiceDepositLookup | null) ?? null };
}

export interface BookAppointmentArgsWithDeposits extends BookAppointmentArgs {
  depositDeps?: DepositDeps;
}

export async function bookAppointment(
  db: SupabaseClient,
  args: BookAppointmentArgsWithDeposits,
): Promise<BookAppointmentResult> {
  const now = args.now ?? new Date();
  const serviceLookup = await loadServiceDepositLookup(
    db,
    args.accountId,
    args.serviceId,
  );
  if (!serviceLookup.ok) return failure("conflict");
  const service = serviceLookup.service;

  let depositChecked = false;
  if (service?.deposit_required === true) {
    const expectedDeposit = computeDepositAmountCents({
      depositType: service.deposit_type,
      depositValue: service.deposit_value,
      priceCents: service.price_cents,
    });
    if (expectedDeposit === null) return failure("deposit_unavailable");
    const available = await isDepositCheckoutAvailable(
      args.accountId,
      args.depositDeps,
    );
    if (!available) return failure("deposit_unavailable");
    depositChecked = true;
  }

  const { data, error } = await db.rpc("scheduling_book_appointment", {
    p_account_id: args.accountId,
    p_contact_id: args.contactId,
    p_conversation_id: args.conversationId ?? null,
    p_service_id: args.serviceId,
    p_staff_id: args.staffId,
    p_starts_at: args.startsAt,
    p_hold_id: args.holdId ?? null,
    p_source: args.source,
    p_notes: args.notes ?? null,
    p_idempotency_key: args.idempotencyKey ?? null,
    p_now: now.toISOString(),
  });
  if (error) {
    console.error("[scheduling] book rpc failed:", error.code);
    return failure("conflict");
  }
  const row = firstRow<{
    ok: boolean;
    error_code: string | null;
    appointment_id: string | null;
    status: string | null;
    expires_at: string | null;
    starts_at: string | null;
    ends_at: string | null;
    timezone: string | null;
    service_id: string | null;
    staff_id: string | null;
    price_cents: number | null;
    deposit_amount_cents: number | null;
  }>(data);
  if (!row) return failure("conflict");
  if (!row.ok) return failure(row.error_code ?? "conflict");
  if (!row.appointment_id) return failure("conflict");
  const status = (row.status ?? "confirmed") as AppointmentStatus;
  if (status === "expired") return failure("hold_expired");
  if (status !== "confirmed" && status !== "pending_payment") {
    return failure("invalid_status");
  }

  const booked: BookedAppointment = {
    appointmentId: row.appointment_id,
    status,
    expiresAt: normalizeIso(row.expires_at),
    startsAt: row.starts_at ?? args.startsAt,
    endsAt: row.ends_at ?? "",
    timezone: row.timezone ?? "America/Bogota",
    serviceId: row.service_id ?? args.serviceId,
    staffId: row.staff_id ?? args.staffId,
    priceCents: row.price_cents ?? null,
    depositAmountCents: row.deposit_amount_cents ?? null,
    depositPaymentLinkId: null,
  };
  if (status !== "pending_payment") return { ok: true, ...booked };

  // Deposit path: fail-closed gate (also covers a service edited to
  // require a deposit between the lookup and the RPC), then create the
  // Wompi link. Link failure frees the exact slot just reserved.
  const depositAmount = booked.depositAmountCents ??
    computeDepositAmountCents({
      depositType: service?.deposit_type,
      depositValue: service?.deposit_value,
      priceCents: booked.priceCents,
    });
  if (depositAmount === null || depositAmount <= 0) {
    await expirePendingDepositAppointment(db, {
      accountId: args.accountId,
      appointmentId: row.appointment_id,
      now,
    });
    return failure("deposit_unavailable");
  }
  if (!depositChecked) {
    const available = await isDepositCheckoutAvailable(
      args.accountId,
      args.depositDeps,
    );
    if (!available) {
      await expirePendingDepositAppointment(db, {
        accountId: args.accountId,
        appointmentId: row.appointment_id,
        now,
      });
      return failure("deposit_unavailable");
    }
  }
  const linkResult = await createDepositPaymentLink(db, {
    accountId: args.accountId,
    appointmentId: row.appointment_id,
    contactId: args.contactId,
    conversationId: args.conversationId ?? null,
    serviceName: service?.name ?? "",
    amountCents: depositAmount,
    source: args.source,
    now,
    deps: args.depositDeps,
  });
  if (!linkResult.ok) {
    await expirePendingDepositAppointment(db, {
      accountId: args.accountId,
      appointmentId: row.appointment_id,
      now,
    });
    return failure(linkResult.errorCode);
  }
  booked.depositPaymentLinkId = linkResult.linkId;
  booked.depositAmountCents = depositAmount;
  return { ok: true, ...booked };
}

export async function rescheduleAppointment(
  db: SupabaseClient,
  args: RescheduleAppointmentArgs,
): Promise<RescheduleAppointmentResult> {
  const now = args.now ?? new Date();
  const { data, error } = await db.rpc("scheduling_reschedule_appointment", {
    p_account_id: args.accountId,
    p_appointment_id: args.appointmentId,
    p_new_staff_id: args.newStaffId ?? null,
    p_starts_at: args.startsAt,
    p_actor_type: args.actorType,
    p_actor_id: args.actorId ?? null,
    p_idempotency_key: args.idempotencyKey ?? null,
    p_now: now.toISOString(),
  });
  if (error) {
    console.error("[scheduling] reschedule rpc failed:", error.code);
    return failure("conflict");
  }
  const row = firstRow<{
    ok: boolean;
    error_code: string | null;
    appointment_id: string | null;
    starts_at: string | null;
    ends_at: string | null;
    staff_id: string | null;
    timezone: string | null;
    reschedule_count: number | null;
  }>(data);
  if (!row) return failure("conflict");
  if (!row.ok) return failure(row.error_code ?? "conflict");
  if (!row.appointment_id) return failure("conflict");
  const rescheduled: RescheduledAppointment = {
    appointmentId: row.appointment_id,
    startsAt: row.starts_at ?? args.startsAt,
    endsAt: row.ends_at ?? "",
    staffId: row.staff_id ?? args.newStaffId ?? "",
    timezone: row.timezone ?? "America/Bogota",
    rescheduleCount: row.reschedule_count ?? 0,
  };
  return { ok: true, ...rescheduled };
}

export async function cancelAppointment(
  db: SupabaseClient,
  args: CancelAppointmentArgs,
): Promise<CancelAppointmentResult> {
  const now = args.now ?? new Date();
  const { data, error } = await db.rpc("scheduling_cancel_appointment", {
    p_account_id: args.accountId,
    p_appointment_id: args.appointmentId,
    p_actor_type: args.actorType,
    p_actor_id: args.actorId ?? null,
    p_reason: args.reason ?? null,
    p_idempotency_key: args.idempotencyKey ?? null,
    p_now: now.toISOString(),
  });
  if (error) {
    console.error("[scheduling] cancel rpc failed:", error.code);
    return failure("conflict");
  }
  const row = firstRow<{
    ok: boolean;
    error_code: string | null;
    appointment_id: string | null;
    status: string | null;
    already_cancelled: boolean | null;
    cancelled_at: string | null;
  }>(data);
  if (!row) return failure("conflict");
  if (!row.ok) return failure(row.error_code ?? "conflict");
  if (!row.appointment_id) return failure("conflict");
  const cancelled: CancelledAppointment = {
    appointmentId: row.appointment_id,
    status: (row.status ?? "cancelled") as AppointmentStatus,
    alreadyCancelled: row.already_cancelled === true,
    cancelledAt: normalizeIso(row.cancelled_at),
  };
  return { ok: true, ...cancelled };
}

export async function expireStaleHolds(
  db: SupabaseClient,
  args: { accountId: string; staffId?: string | null; now?: Date },
): Promise<{ ok: true; expired: number } | { ok: false; errorCode: BookingErrorCode; error: string }> {
  const now = args.now ?? new Date();
  const { data, error } = await db.rpc("scheduling_expire_stale_holds", {
    p_account_id: args.accountId,
    p_staff_id: args.staffId ?? null,
    p_now: now.toISOString(),
  });
  if (error) {
    console.error("[scheduling] expire holds rpc failed:", error.code);
    return failure("conflict");
  }
  const count = typeof data === "number" ? data : Number(data ?? 0);
  return { ok: true, expired: Number.isFinite(count) ? count : 0 };
}

// ------------------------------------------------------------
// listMyAppointments — contact/account scoped
// ------------------------------------------------------------
export interface ListMyAppointmentsArgs {
  accountId: string;
  contactId: string;
  now?: Date;
  actorType?: AppointmentSource | "human";
  settings?: SchedulingSettings;
}

export async function listMyAppointments(
  db: SupabaseClient,
  args: ListMyAppointmentsArgs,
): Promise<ListMyAppointmentsResult> {
  const now = args.now ?? new Date();
  const actorType = args.actorType ?? "ai";
  let settings = args.settings;
  if (!settings) {
    try {
      settings = await getSchedulingSettings(db, args.accountId);
    } catch {
      return failure("conflict");
    }
  }

  const { data: apptRows, error: apptError } = await db
    .from("appointments")
    .select(
      "id, account_id, contact_id, service_id, staff_id, starts_at, ends_at, timezone, status, price_cents, hold_expires_at",
    )
    .eq("account_id", args.accountId)
    .eq("contact_id", args.contactId)
    .in("status", [...ACTIVE_APPOINTMENT_STATUSES])
    .gte("starts_at", now.toISOString())
    .order("starts_at", { ascending: true })
    .limit(5);
  if (apptError) {
    console.error("[scheduling] list appointments failed:", apptError.code);
    return failure("conflict");
  }

  const rows = ((apptRows ?? []) as Array<Partial<Appointment>>).filter((row) => {
    if (!row.id) return false;
    if (row.status === "held" || row.status === "pending_payment") {
      if (row.hold_expires_at && Date.parse(row.hold_expires_at) <= now.getTime()) {
        return false;
      }
    }
    return true;
  });
  if (rows.length === 0) return { ok: true, appointments: [] };

  const serviceIds = [...new Set(rows.map((r) => r.service_id).filter(Boolean))] as string[];
  const staffIds = [...new Set(rows.map((r) => r.staff_id).filter(Boolean))] as string[];

  const serviceMap = new Map<string, { name: string; duration_min: number }>();
  if (serviceIds.length > 0) {
    const { data: services, error } = await db
      .from("scheduling_services")
      .select("id, name, duration_min")
      .eq("account_id", args.accountId)
      .in("id", serviceIds);
    if (error) {
      console.error("[scheduling] list appointments services failed:", error.code);
      return failure("conflict");
    }
    for (const s of (services ?? []) as Array<{ id: string; name: string; duration_min: number }>) {
      serviceMap.set(s.id, { name: s.name, duration_min: s.duration_min });
    }
  }

  const staffMap = new Map<string, string>();
  if (staffIds.length > 0) {
    const { data: staffRows, error } = await db
      .from("scheduling_staff")
      .select("id, name")
      .eq("account_id", args.accountId)
      .in("id", staffIds);
    if (error) {
      console.error("[scheduling] list appointments staff failed:", error.code);
      return failure("conflict");
    }
    for (const st of (staffRows ?? []) as Array<{ id: string; name: string }>) {
      staffMap.set(st.id, st.name);
    }
  }

  const nowMs = now.getTime();
  const appointments: MyAppointmentItem[] = rows.map((row) => {
    const startsAt = row.starts_at ?? "";
    const endsAt = row.ends_at ?? "";
    const startMs = Date.parse(startsAt);
    const tz = row.timezone || settings!.timezone;
    const service = row.service_id ? serviceMap.get(row.service_id) : undefined;
    const status = row.status as AppointmentStatus;
    const withinCancel =
      actorType === "human" ||
      nowMs <= startMs - settings!.cancellation_window_hours * HOUR_MS;
    const withinReschedule =
      actorType === "human" ||
      nowMs <= startMs - settings!.reschedule_window_hours * HOUR_MS;
    const canCancel =
      (status === "held" || status === "pending_payment" || status === "confirmed") &&
      withinCancel;
    const canReschedule = status === "confirmed" && withinReschedule;
    return {
      appointment_id: row.id!,
      servicio: service?.name ?? "",
      staff_name: row.staff_id ? staffMap.get(row.staff_id) ?? "" : "",
      starts_at: startsAt,
      ends_at: endsAt,
      inicio_local: Number.isFinite(startMs) ? formatLocalDateTime(new Date(startMs), tz) : "",
      timezone: tz,
      status,
      duracion_min:
        service?.duration_min ??
        Math.max(0, Math.round((Date.parse(endsAt) - startMs) / 60_000)),
      price_cents: row.price_cents ?? null,
      puede_cancelar: canCancel,
      puede_reagendar: canReschedule,
    };
  });

  return { ok: true, appointments };
}

// ------------------------------------------------------------
// Availability data loader (DB → pure engine)
// ------------------------------------------------------------
function isMissingTableError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  if (error.code === "42P01" || error.code === "PGRST205") return true;
  const message = error.message ?? "";
  return /could not find the table|does not exist/i.test(message);
}

export interface GetAvailabilityArgs {
  accountId: string;
  serviceId: string;
  date?: string;
  toDate?: string;
  staffId?: string;
  now?: Date;
  maxRangeDays?: number;
  maxSlots?: number;
}

export async function getAvailability(
  db: SupabaseClient,
  args: GetAvailabilityArgs,
): Promise<AvailabilityResult> {
  const now = args.now ?? new Date();
  const { data: serviceData, error: serviceError } = await db
    .from("scheduling_services")
    .select("*")
    .eq("account_id", args.accountId)
    .eq("id", args.serviceId)
    .maybeSingle();
  if (serviceError) {
    console.error("[scheduling] availability service fetch failed:", serviceError.code);
    return {
      ok: false,
      error_code: "query_failed",
      error: AVAILABILITY_ERROR_MESSAGES.query_failed,
    };
  }
  if (!serviceData) {
    return {
      ok: false,
      error_code: "service_not_found",
      error: AVAILABILITY_ERROR_MESSAGES.service_not_found,
    };
  }
  const service = serviceData as {
    id: string;
    duration_min: number;
    buffer_before_min: number;
    buffer_after_min: number;
    capacity: number;
    active: boolean;
  };

  let settings: SchedulingSettings;
  try {
    settings = await getSchedulingSettings(db, args.accountId);
  } catch {
    return {
      ok: false,
      error_code: "query_failed",
      error: AVAILABILITY_ERROR_MESSAGES.query_failed,
    };
  }

  const date = args.date ?? localDateString(now, settings.timezone);
  const toDate = args.toDate ?? date;

  let staffRows: SchedulingStaff[];
  try {
    staffRows = await listSchedulingStaff(db, args.accountId, { activeOnly: true });
  } catch {
    return {
      ok: false,
      error_code: "query_failed",
      error: AVAILABILITY_ERROR_MESSAGES.query_failed,
    };
  }
  if (args.staffId) {
    staffRows = staffRows.filter((s) => s.id === args.staffId);
    if (staffRows.length === 0) {
      return {
        ok: false,
        error_code: "staff_not_found",
        error: AVAILABILITY_ERROR_MESSAGES.staff_not_found,
      };
    }
  }

  const { data: assignedData, error: assignedError } = await db
    .from("scheduling_service_staff")
    .select("staff_id")
    .eq("account_id", args.accountId)
    .eq("service_id", args.serviceId);
  if (assignedError) {
    console.error("[scheduling] availability assignments failed:", assignedError.code);
    return {
      ok: false,
      error_code: "query_failed",
      error: AVAILABILITY_ERROR_MESSAGES.query_failed,
    };
  }
  const assignedIds = new Set(
    ((assignedData ?? []) as Array<{ staff_id: string }>).map((r) => r.staff_id),
  );
  const staff = staffRows.filter((s) => assignedIds.has(s.id));

  const { data: rulesData, error: rulesError } = await db
    .from("scheduling_availability_rules")
    .select("*")
    .eq("account_id", args.accountId);
  if (rulesError) {
    console.error("[scheduling] availability rules failed:", rulesError.code);
    return {
      ok: false,
      error_code: "query_failed",
      error: AVAILABILITY_ERROR_MESSAGES.query_failed,
    };
  }

  const { data: timeOffData, error: timeOffError } = await db
    .from("scheduling_time_off")
    .select("*")
    .eq("account_id", args.accountId);
  if (timeOffError) {
    console.error("[scheduling] availability time off failed:", timeOffError.code);
    return {
      ok: false,
      error_code: "query_failed",
      error: AVAILABILITY_ERROR_MESSAGES.query_failed,
    };
  }

  const { data: apptData, error: apptError } = await db
    .from("appointments")
    .select(
      "staff_id, starts_at, ends_at, blocked_starts_at, blocked_ends_at, status, hold_expires_at",
    )
    .eq("account_id", args.accountId)
    .in("status", [...ACTIVE_APPOINTMENT_STATUSES]);
  if (apptError) {
    console.error("[scheduling] availability appointments failed:", apptError.code);
    return {
      ok: false,
      error_code: "query_failed",
      error: AVAILABILITY_ERROR_MESSAGES.query_failed,
    };
  }

  // Optional S5 tables: missing → feature not installed, operate normally.
  const blockedStaff = new Set<string>();
  const integrationStaff = new Map<string, string>();
  let busyBlocks: AvailabilityBusyBlock[] = [];

  const { data: integrationsData, error: integrationsError } = await db
    .from("calendar_integrations")
    .select("id, staff_id, status, last_synced_at")
    .eq("account_id", args.accountId);
  if (integrationsError && !isMissingTableError(integrationsError)) {
    console.error("[scheduling] availability integrations failed:", integrationsError.code);
    return {
      ok: false,
      error_code: "calendar_unavailable",
      error: AVAILABILITY_ERROR_MESSAGES.calendar_unavailable,
    };
  }
  if (!integrationsError && integrationsData) {
    const staleMs = now.getTime() - CALENDAR_MAX_STALENESS_MIN * 60_000;
    for (const row of integrationsData as Array<{
      id: string;
      staff_id: string;
      status: string;
      last_synced_at: string | null;
    }>) {
      if (row.status === "needs_reauth" || row.status === "error") {
        blockedStaff.add(row.staff_id);
      } else if (row.status === "connected") {
        integrationStaff.set(row.id, row.staff_id);
        const syncedMs = row.last_synced_at ? Date.parse(row.last_synced_at) : Number.NaN;
        if (!Number.isFinite(syncedMs) || syncedMs < staleMs) {
          blockedStaff.add(row.staff_id);
        }
      }
    }
    if (integrationStaff.size > 0) {
      const { data: busyData, error: busyError } = await db
        .from("calendar_busy_blocks")
        .select("integration_id, starts_at, ends_at")
        .eq("account_id", args.accountId);
      if (busyError && !isMissingTableError(busyError)) {
        console.error("[scheduling] availability busy blocks failed:", busyError.code);
        return {
          ok: false,
          error_code: "calendar_unavailable",
          error: AVAILABILITY_ERROR_MESSAGES.calendar_unavailable,
        };
      }
      if (busyData) {
        busyBlocks = (busyData as Array<{
          integration_id: string;
          starts_at: string;
          ends_at: string;
        }>)
          .map((b) => ({
            staff_id: integrationStaff.get(b.integration_id) ?? "",
            starts_at: b.starts_at,
            ends_at: b.ends_at,
          }))
          .filter((b) => b.staff_id !== "");
      }
    }
  }

  return computeAvailability({
    service,
    staff: staff.map((s) => ({
      id: s.id,
      name: s.name,
      timezone: s.timezone,
      active: s.active,
      calendarBlocked: blockedStaff.has(s.id),
    })),
    rules: (rulesData ?? []) as SchedulingAvailabilityRule[],
    timeOff: (timeOffData ?? []) as SchedulingTimeOff[],
    appointments: (apptData ?? []) as AvailabilityAppointment[],
    busyBlocks,
    settings,
    now,
    rangeStartDate: date,
    rangeEndDate: toDate,
    staffId: args.staffId,
    maxRangeDays: args.maxRangeDays ?? 7,
    maxSlots: args.maxSlots ?? 200,
  });
}

// ------------------------------------------------------------
// Human transitions complete / no_show
// ------------------------------------------------------------
export type AppointmentTransitionResult =
  | { ok: true; appointmentId: string; status: AppointmentStatus }
  | { ok: false; errorCode: BookingErrorCode; error: string };

async function transitionAppointment(
  db: SupabaseClient,
  args: {
    accountId: string;
    appointmentId: string;
    target: "completed" | "no_show";
    actorId?: string | null;
    idempotencyKey?: string | null;
  },
): Promise<AppointmentTransitionResult> {
  const { data: existing, error: fetchError } = await db
    .from("appointments")
    .select("id, status, starts_at, ends_at, staff_id, service_id")
    .eq("account_id", args.accountId)
    .eq("id", args.appointmentId)
    .maybeSingle();
  if (fetchError) {
    console.error("[scheduling] transition fetch failed:", fetchError.code);
    return failure("conflict");
  }
  if (!existing) return failure("not_found");
  if ((existing as { status: string }).status !== "confirmed") {
    return failure("invalid_status");
  }
  const { data: updated, error: updateError } = await db
    .from("appointments")
    .update({ status: args.target })
    .eq("account_id", args.accountId)
    .eq("id", args.appointmentId)
    .eq("status", "confirmed")
    .select("id, status")
    .maybeSingle();
  if (updateError) {
    console.error("[scheduling] transition update failed:", updateError.code);
    return failure("conflict");
  }
  if (!updated) return failure("invalid_status");

  // Completed/no-show appointments must not fire pending reminders.
  const { error: reminderError } = await db
    .from("appointment_reminders")
    .update({ status: "cancelled" })
    .eq("account_id", args.accountId)
    .eq("appointment_id", args.appointmentId)
    .in("status", ["pending", "sending"]);
  if (reminderError) {
    console.error("[scheduling] transition cancel reminders failed:", reminderError.code);
  }

  const { error: eventError } = await db.from("appointment_events").insert({
    account_id: args.accountId,
    appointment_id: args.appointmentId,
    event_type: args.target,
    actor_type: "user",
    actor_id: args.actorId ?? null,
    payload: {
      starts_at: (existing as { starts_at?: string }).starts_at ?? null,
      ends_at: (existing as { ends_at?: string }).ends_at ?? null,
      staff_id: (existing as { staff_id?: string }).staff_id ?? null,
      service_id: (existing as { service_id?: string }).service_id ?? null,
    },
    idempotency_key: args.idempotencyKey ?? null,
  });
  if (eventError) {
    console.error("[scheduling] transition event failed:", eventError.code);
  }
  return {
    ok: true,
    appointmentId: args.appointmentId,
    status: args.target,
  };
}

export function completeAppointment(
  db: SupabaseClient,
  args: { accountId: string; appointmentId: string; actorId?: string | null; idempotencyKey?: string | null },
): Promise<AppointmentTransitionResult> {
  return transitionAppointment(db, { ...args, target: "completed" });
}

export function noShowAppointment(
  db: SupabaseClient,
  args: { accountId: string; appointmentId: string; actorId?: string | null; idempotencyKey?: string | null },
): Promise<AppointmentTransitionResult> {
  return transitionAppointment(db, { ...args, target: "no_show" });
}

export { addDaysToDateString };
