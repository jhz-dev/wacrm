// ============================================================
// scheduling/client.ts — browser-safe fetch helpers for the
// scheduling dashboard APIs (/api/scheduling/*).
//
// Client components never import server-only scheduling modules
// (booking.ts, gate.ts, settings.ts); they talk to the route
// handlers through these helpers. All inputs/outputs are plain
// JSON DTOs; errors are normalized to SchedulingApiError carrying
// the HTTP status and the server's localized message/code.
// ============================================================

import type {
  Appointment,
  AppointmentStatus,
  AvailabilityErrorCode,
  BookingErrorCode,
  CalendarStatusResponse,
  PortalAppointmentSummary,
  SchedulingAvailabilityRule,
  SchedulingAvailabilityRuleInput,
  SchedulingService,
  SchedulingServiceInput,
  SchedulingServicePatch,
  SchedulingSettings,
  SchedulingSettingsInput,
  SchedulingStaff,
  SchedulingStaffInput,
  SchedulingStaffPatch,
  SchedulingTimeOff,
  SchedulingTimeOffInput,
  Slot,
} from "./types";

export type SchedulingApiErrorCode =
  | BookingErrorCode
  | AvailabilityErrorCode
  | "deposit_unavailable"
  | "deposit_link_failed"
  | "rule_not_found"
  | "time_off_not_found";

export class SchedulingApiError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(status: number, code: string | null, message: string) {
    super(message);
    this.name = "SchedulingApiError";
    this.status = status;
    this.code = code;
  }
}

/** Localized message from a failed request, falling back to UI copy. */
export function schedulingErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof SchedulingApiError && err.message.trim() !== "") {
    return err.message;
  }
  return fallback;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  let res: Response;
  try {
    res = await fetch(url, { ...init, headers, cache: "no-store" });
  } catch {
    throw new SchedulingApiError(0, null, "");
  }

  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok) {
    const body = data as { error?: unknown; code?: unknown } | null;
    const message =
      body && typeof body.error === "string" ? body.error : "";
    const code = body && typeof body.code === "string" ? body.code : null;
    throw new SchedulingApiError(res.status, code, message);
  }

  return data as T;
}

function jsonBody(value: unknown): string {
  return JSON.stringify(value);
}

// ------------------------------------------------------------
// Appointments
// ------------------------------------------------------------
export interface AppointmentWithNames extends Appointment {
  service_name?: string | null;
  staff_name?: string | null;
  contact_name?: string | null;
  contact_phone?: string | null;
}

export interface AppointmentsQuery {
  from?: string;
  to?: string;
  staffId?: string;
  serviceId?: string;
  contactId?: string;
  statuses?: readonly AppointmentStatus[];
  limit?: number;
}

export async function listAppointments(
  query: AppointmentsQuery = {},
): Promise<AppointmentWithNames[]> {
  const params = new URLSearchParams();
  if (query.from) params.set("from", query.from);
  if (query.to) params.set("to", query.to);
  if (query.staffId) params.set("staff_id", query.staffId);
  if (query.serviceId) params.set("service_id", query.serviceId);
  if (query.contactId) params.set("contact_id", query.contactId);
  if (query.statuses) {
    for (const status of query.statuses) params.append("status", status);
  }
  if (query.limit) params.set("limit", String(query.limit));
  const qs = params.toString();
  const data = await requestJson<{ appointments: AppointmentWithNames[] }>(
    `/api/scheduling/appointments${qs ? `?${qs}` : ""}`,
  );
  return data.appointments ?? [];
}

export interface CreateAppointmentInput {
  contact_id: string;
  service_id: string;
  staff_id: string;
  starts_at: string;
  conversation_id?: string | null;
  notes?: string | null;
  request_id?: string;
}

export interface CreatedAppointment {
  id: string;
  status: AppointmentStatus;
  expires_at: string | null;
  starts_at: string;
  ends_at: string;
  timezone: string;
  service_id: string;
  staff_id: string;
  price_cents: number | null;
  deposit_amount_cents?: number | null;
  deposit_payment_link_id?: string | null;
}

export async function createAppointment(
  input: CreateAppointmentInput,
): Promise<CreatedAppointment> {
  const data = await requestJson<{ appointment: CreatedAppointment }>(
    "/api/scheduling/appointments",
    { method: "POST", body: jsonBody(input) },
  );
  return data.appointment;
}

export interface RescheduleAppointmentInput {
  starts_at: string;
  staff_id?: string | null;
  request_id?: string;
}

export interface RescheduledAppointment {
  id: string;
  starts_at: string;
  ends_at: string;
  staff_id: string;
  timezone: string;
  reschedule_count: number;
}

export async function rescheduleAppointment(
  id: string,
  input: RescheduleAppointmentInput,
): Promise<RescheduledAppointment> {
  const data = await requestJson<{ appointment: RescheduledAppointment }>(
    `/api/scheduling/appointments/${encodeURIComponent(id)}/reschedule`,
    { method: "POST", body: jsonBody(input) },
  );
  return data.appointment;
}

export interface CancelAppointmentInput {
  reason?: string | null;
  request_id?: string;
}

export interface CancelledAppointment {
  id: string;
  status: AppointmentStatus;
  already_cancelled: boolean;
  cancelled_at: string | null;
}

export async function cancelAppointment(
  id: string,
  input: CancelAppointmentInput = {},
): Promise<CancelledAppointment> {
  const data = await requestJson<{ appointment: CancelledAppointment }>(
    `/api/scheduling/appointments/${encodeURIComponent(id)}/cancel`,
    { method: "POST", body: jsonBody(input) },
  );
  return data.appointment;
}

export interface AppointmentTransition {
  id: string;
  status: AppointmentStatus;
}

export async function completeAppointment(
  id: string,
  requestId?: string,
): Promise<AppointmentTransition> {
  const data = await requestJson<{ appointment: AppointmentTransition }>(
    `/api/scheduling/appointments/${encodeURIComponent(id)}/complete`,
    {
      method: "POST",
      body: jsonBody(requestId ? { request_id: requestId } : {}),
    },
  );
  return data.appointment;
}

export async function noShowAppointment(
  id: string,
  requestId?: string,
): Promise<AppointmentTransition> {
  const data = await requestJson<{ appointment: AppointmentTransition }>(
    `/api/scheduling/appointments/${encodeURIComponent(id)}/no-show`,
    {
      method: "POST",
      body: jsonBody(requestId ? { request_id: requestId } : {}),
    },
  );
  return data.appointment;
}

// ------------------------------------------------------------
// Availability
// ------------------------------------------------------------
export interface AvailabilityQuery {
  serviceId: string;
  date?: string;
  toDate?: string;
  staffId?: string;
}

export interface AvailabilityResponse {
  timezone: string;
  slots: Slot[];
  truncated: boolean;
  total: number;
}

export async function listAvailability(
  query: AvailabilityQuery,
): Promise<AvailabilityResponse> {
  const params = new URLSearchParams({ service_id: query.serviceId });
  if (query.date) params.set("date", query.date);
  if (query.toDate) params.set("to_date", query.toDate);
  if (query.staffId) params.set("staff_id", query.staffId);
  return requestJson<AvailabilityResponse>(
    `/api/scheduling/availability?${params.toString()}`,
  );
}

// ------------------------------------------------------------
// Settings
// ------------------------------------------------------------
export async function getSchedulingSettings(): Promise<SchedulingSettings> {
  const data = await requestJson<{ settings: SchedulingSettings }>(
    "/api/scheduling/settings",
  );
  return data.settings;
}

export async function updateSchedulingSettings(
  input: SchedulingSettingsInput,
): Promise<SchedulingSettings> {
  const data = await requestJson<{ settings: SchedulingSettings }>(
    "/api/scheduling/settings",
    { method: "PATCH", body: jsonBody(input) },
  );
  return data.settings;
}

// ------------------------------------------------------------
// Services
// ------------------------------------------------------------
export async function listServices(
  options: { activeOnly?: boolean } = {},
): Promise<SchedulingService[]> {
  const data = await requestJson<{ services: SchedulingService[] }>(
    `/api/scheduling/services${options.activeOnly ? "?active=true" : ""}`,
  );
  return data.services ?? [];
}

export interface ServiceDetail {
  service: SchedulingService;
  staff_ids: string[];
}

export async function getService(id: string): Promise<ServiceDetail> {
  const data = await requestJson<{
    service: SchedulingService;
    staff_ids?: string[];
  }>(`/api/scheduling/services/${encodeURIComponent(id)}`);
  return { service: data.service, staff_ids: data.staff_ids ?? [] };
}

function servicePayload(
  input: Partial<SchedulingServiceInput> | SchedulingServicePatch,
  staffIds?: string[],
): Record<string, unknown> {
  return {
    ...input,
    ...(staffIds !== undefined ? { staff_ids: staffIds } : {}),
  };
}

export async function createService(
  input: SchedulingServiceInput,
  staffIds?: string[],
): Promise<ServiceDetail> {
  const data = await requestJson<{
    service: SchedulingService;
    staff_ids?: string[];
  }>("/api/scheduling/services", {
    method: "POST",
    body: jsonBody(servicePayload(input, staffIds)),
  });
  return { service: data.service, staff_ids: data.staff_ids ?? staffIds ?? [] };
}

export async function updateService(
  id: string,
  input: SchedulingServicePatch,
  staffIds?: string[],
): Promise<ServiceDetail> {
  const data = await requestJson<{
    service: SchedulingService;
    staff_ids?: string[];
  }>(`/api/scheduling/services/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: jsonBody(servicePayload(input, staffIds)),
  });
  return { service: data.service, staff_ids: data.staff_ids ?? staffIds ?? [] };
}

export async function deleteService(id: string): Promise<void> {
  await requestJson<{ ok: true }>(
    `/api/scheduling/services/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

// ------------------------------------------------------------
// Staff, weekly rules and time-off
// ------------------------------------------------------------
export async function listStaff(
  options: { activeOnly?: boolean } = {},
): Promise<SchedulingStaff[]> {
  const data = await requestJson<{ staff: SchedulingStaff[] }>(
    `/api/scheduling/staff${options.activeOnly ? "?active=true" : ""}`,
  );
  return data.staff ?? [];
}

export async function createStaff(
  input: SchedulingStaffInput,
): Promise<SchedulingStaff> {
  const data = await requestJson<{ staff: SchedulingStaff }>(
    "/api/scheduling/staff",
    { method: "POST", body: jsonBody(input) },
  );
  return data.staff;
}

export async function updateStaff(
  id: string,
  input: SchedulingStaffPatch,
): Promise<SchedulingStaff> {
  const data = await requestJson<{ staff: SchedulingStaff }>(
    `/api/scheduling/staff/${encodeURIComponent(id)}`,
    { method: "PATCH", body: jsonBody(input) },
  );
  return data.staff;
}

export async function deleteStaff(id: string): Promise<void> {
  await requestJson<{ ok: true }>(
    `/api/scheduling/staff/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export async function listRules(
  staffId: string,
): Promise<SchedulingAvailabilityRule[]> {
  const data = await requestJson<{ rules: SchedulingAvailabilityRule[] }>(
    `/api/scheduling/staff/${encodeURIComponent(staffId)}/rules`,
  );
  return data.rules ?? [];
}

export async function replaceRules(
  staffId: string,
  rules: SchedulingAvailabilityRuleInput[],
): Promise<SchedulingAvailabilityRule[]> {
  const data = await requestJson<{ rules: SchedulingAvailabilityRule[] }>(
    `/api/scheduling/staff/${encodeURIComponent(staffId)}/rules`,
    { method: "PUT", body: jsonBody({ rules }) },
  );
  return data.rules ?? [];
}

export interface TimeOffQuery {
  staffId?: string;
  from?: string;
  to?: string;
}

export async function listTimeOff(
  query: TimeOffQuery = {},
): Promise<SchedulingTimeOff[]> {
  const params = new URLSearchParams();
  if (query.staffId) params.set("staff_id", query.staffId);
  if (query.from) params.set("from", query.from);
  if (query.to) params.set("to", query.to);
  const qs = params.toString();
  const data = await requestJson<{ timeOff: SchedulingTimeOff[] }>(
    `/api/scheduling/time-off${qs ? `?${qs}` : ""}`,
  );
  return data.timeOff ?? [];
}

export async function createTimeOff(
  input: SchedulingTimeOffInput,
): Promise<SchedulingTimeOff> {
  const data = await requestJson<{ timeOff: SchedulingTimeOff }>(
    "/api/scheduling/time-off",
    { method: "POST", body: jsonBody(input) },
  );
  return data.timeOff;
}

export async function deleteTimeOff(id: string): Promise<void> {
  await requestJson<{ ok: true }>(
    `/api/scheduling/time-off/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

// ------------------------------------------------------------
// Google Calendar connections (admin settings)
// ------------------------------------------------------------
export function googleCalendarConnectHref(
  staffId: string,
  calendarId?: string | null,
): string {
  const params = new URLSearchParams({ staff_id: staffId });
  const trimmed = calendarId?.trim();
  if (trimmed) params.set("calendar_id", trimmed);
  return `/api/scheduling/calendar/google/connect?${params.toString()}`;
}

export async function getCalendarStatus(): Promise<CalendarStatusResponse> {
  return requestJson<CalendarStatusResponse>(
    "/api/scheduling/calendar/google/status",
  );
}

export async function disconnectGoogleCalendar(staffId: string): Promise<void> {
  await requestJson<{ ok: true; status: string }>(
    "/api/scheduling/calendar/google/disconnect",
    { method: "POST", body: jsonBody({ staff_id: staffId }) },
  );
}

// ------------------------------------------------------------
// Public self-service portal (token-authenticated, no session)
// ------------------------------------------------------------
function portalBase(token: string): string {
  return `/api/portal/appointments/${encodeURIComponent(token)}`;
}

export async function fetchPortalAppointment(
  token: string,
): Promise<PortalAppointmentSummary> {
  const data = await requestJson<{ appointment: PortalAppointmentSummary }>(
    portalBase(token),
  );
  return data.appointment;
}

export async function fetchPortalAvailability(
  token: string,
): Promise<AvailabilityResponse> {
  return requestJson<AvailabilityResponse>(`${portalBase(token)}/availability`);
}

export interface PortalRescheduleInput {
  starts_at: string;
  staff_id?: string | null;
  request_id?: string;
}

export interface PortalRescheduleResult {
  id: string;
  status: AppointmentStatus;
  starts_at: string;
  ends_at: string;
  staff_id: string;
  timezone: string;
  reschedule_count: number;
}

export async function reschedulePortalAppointment(
  token: string,
  input: PortalRescheduleInput,
): Promise<PortalRescheduleResult> {
  const data = await requestJson<{ appointment: PortalRescheduleResult }>(
    `${portalBase(token)}/reschedule`,
    { method: "POST", body: jsonBody(input) },
  );
  return data.appointment;
}

export interface PortalCancelInput {
  reason?: string | null;
  request_id?: string;
}

export interface PortalCancelResult {
  id: string;
  status: AppointmentStatus;
  already_cancelled: boolean;
  cancelled_at: string | null;
}

export async function cancelPortalAppointment(
  token: string,
  input: PortalCancelInput = {},
): Promise<PortalCancelResult> {
  const data = await requestJson<{ appointment: PortalCancelResult }>(
    `${portalBase(token)}/cancel`,
    { method: "POST", body: jsonBody(input) },
  );
  return data.appointment;
}
