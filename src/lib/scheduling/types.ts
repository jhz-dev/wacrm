// ============================================================
// scheduling/types.ts — shared types for the in-house scheduling
// module. Pure types/constants only (safe to import from client
// type positions; runtime server helpers live in the sibling files).
// ============================================================

export const DEFAULT_SCHEDULING_TIMEZONE = "America/Bogota";
export const CALENDAR_MAX_STALENESS_MIN = 15;
export const DEFAULT_DEPOSIT_HOLD_MINUTES = 30;
export type DepositType = "fixed" | "percent";

export type AppointmentStatus =
  | "held"
  | "pending_payment"
  | "confirmed"
  | "completed"
  | "cancelled"
  | "no_show"
  | "expired";

export type AppointmentSource = "ai" | "human" | "portal";
export type SchedulingActorType = AppointmentSource | "system";
export type EventActorType = "ai" | "user" | "portal" | "system";
export type CalendarSyncStatus = "not_applicable" | "pending" | "synced" | "failed";
export type ReminderStatus =
  | "pending"
  | "sending"
  | "sent"
  | "skipped"
  | "failed"
  | "cancelled";
export type TimeOffKind = "block" | "extra";
export type LocationMode = "in_person" | "virtual" | "phone" | "other";
export type CalendarIntegrationStatus =
  | "connected"
  | "needs_reauth"
  | "error"
  | "revoked"
  | "disconnected";

/** Safe client DTO — never carries tokens, sync tokens or watch secrets. */
export interface CalendarIntegrationSafe {
  id: string;
  account_id: string;
  staff_id: string;
  provider: "google";
  provider_account_email: string | null;
  calendar_id: string;
  token_expires_at: string | null;
  scopes: string[];
  status: CalendarIntegrationStatus;
  watch_expires_at: string | null;
  last_synced_at: string | null;
  last_error: string | null;
  connected_by: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface CalendarStatusResponse {
  enabled: boolean;
  configured: boolean;
  integrations: CalendarIntegrationSafe[];
}

export const APPOINTMENT_STATUSES: readonly AppointmentStatus[] = [
  "held",
  "pending_payment",
  "confirmed",
  "completed",
  "cancelled",
  "no_show",
  "expired",
];

export const ACTIVE_APPOINTMENT_STATUSES: readonly AppointmentStatus[] = [
  "held",
  "pending_payment",
  "confirmed",
];

export interface SchedulingSettings {
  account_id: string;
  timezone: string;
  slot_interval_min: number;
  min_notice_min: number;
  max_future_days: number;
  hold_ttl_min: number;
  deposit_hold_minutes: number;
  reminders_enabled: boolean;
  reminder_offsets_min: number[];
  reminder_template_name: string | null;
  reminder_template_language: string | null;
  cancellation_window_hours: number;
  reschedule_window_hours: number;
  cancellation_policy_text: string | null;
  portal_enabled: boolean;
  auto_confirm: boolean;
  created_at?: string;
  updated_at?: string;
}

export type SchedulingSettingsInput = Partial<
  Omit<SchedulingSettings, "account_id" | "created_at" | "updated_at">
>;

export interface SchedulingService {
  id: string;
  account_id: string;
  name: string;
  description: string | null;
  duration_min: number;
  buffer_before_min: number;
  buffer_after_min: number;
  price_cents: number | null;
  active: boolean;
  location_mode: LocationMode;
  location_text: string | null;
  color: string | null;
  sort_order: number;
  capacity: number;
  deposit_required: boolean;
  deposit_type: DepositType;
  deposit_value: number | null;
  created_by: string | null;
  created_at?: string;
  updated_at?: string;
}

export type SchedulingServiceInput = Omit<
  SchedulingService,
  | "id"
  | "account_id"
  | "created_by"
  | "created_at"
  | "updated_at"
  | "deposit_required"
  | "deposit_type"
  | "deposit_value"
> & {
  name: string;
  duration_min: number;
  deposit_required?: boolean;
  deposit_type?: DepositType;
  deposit_value?: number | null;
};

export type SchedulingServicePatch = Partial<
  Omit<SchedulingService, "id" | "account_id" | "created_by" | "created_at" | "updated_at">
>;

export interface SchedulingStaff {
  id: string;
  account_id: string;
  user_id: string | null;
  name: string;
  title: string | null;
  timezone: string;
  color: string | null;
  active: boolean;
  sort_order: number;
  created_at?: string;
  updated_at?: string;
}

export interface SchedulingStaffInput {
  name: string;
  user_id?: string | null;
  title?: string | null;
  timezone?: string;
  color?: string | null;
  active?: boolean;
  sort_order?: number;
}

export type SchedulingStaffPatch = Partial<SchedulingStaffInput>;

export interface SchedulingAvailabilityRule {
  id: string;
  account_id: string;
  staff_id: string;
  /** 0 = Sunday ... 6 = Saturday (JS convention). */
  weekday: number;
  /** "HH:mm" or "HH:mm:ss" local staff wall clock. */
  start_local: string;
  end_local: string;
  valid_from: string | null;
  valid_to: string | null;
  created_at?: string;
}

export interface SchedulingAvailabilityRuleInput {
  staff_id: string;
  weekday: number;
  start_local: string;
  end_local: string;
  valid_from?: string | null;
  valid_to?: string | null;
}

export interface SchedulingTimeOff {
  id: string;
  account_id: string;
  staff_id: string;
  kind: TimeOffKind;
  starts_at: string;
  ends_at: string;
  reason: string | null;
  created_at?: string;
}

export interface SchedulingTimeOffInput {
  staff_id: string;
  kind?: TimeOffKind;
  starts_at: string;
  ends_at: string;
  reason?: string | null;
}

export interface Appointment {
  id: string;
  account_id: string;
  contact_id: string;
  conversation_id: string | null;
  service_id: string;
  staff_id: string;
  starts_at: string;
  ends_at: string;
  blocked_starts_at: string;
  blocked_ends_at: string;
  timezone: string;
  status: AppointmentStatus;
  source: AppointmentSource;
  notes: string | null;
  price_cents: number | null;
  hold_expires_at: string | null;
  deposit_amount_cents: number | null;
  deposit_payment_link_id: string | null;
  deposit_paid_at: string | null;
  idempotency_key: string | null;
  reschedule_count: number;
  cancelled_at: string | null;
  cancel_reason: string | null;
  cancelled_by: SchedulingActorType | null;
  external_provider: string | null;
  external_event_id: string | null;
  calendar_sync_status: CalendarSyncStatus;
  calendar_sync_error: string | null;
  created_by: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface AppointmentEvent {
  id: string;
  account_id: string;
  appointment_id: string;
  event_type: string;
  actor_type: EventActorType;
  actor_id: string | null;
  payload: Record<string, unknown>;
  idempotency_key: string | null;
  calendar_processed_at: string | null;
  calendar_attempts: number;
  calendar_next_attempt_at: string | null;
  calendar_error: string | null;
  created_at?: string;
}

export interface AppointmentReminder {
  id: string;
  account_id: string;
  appointment_id: string;
  offset_minutes: number;
  run_at: string;
  status: ReminderStatus;
  attempts: number;
  sent_at: string | null;
  message_id: string | null;
  error: string | null;
  created_at?: string;
  updated_at?: string;
}

// ------------------------------------------------------------
// Availability engine contracts (pure)
// ------------------------------------------------------------

export interface AvailabilityServiceInput {
  id: string;
  duration_min: number;
  buffer_before_min: number;
  buffer_after_min: number;
  capacity: number;
  active: boolean;
}

export interface AvailabilityStaffInput {
  id: string;
  name: string;
  timezone: string;
  active: boolean;
  /** True when the staff's calendar integration is failed/stale (fail-closed). */
  calendarBlocked?: boolean;
}

export interface AvailabilityAppointment {
  staff_id: string;
  starts_at: string;
  ends_at: string;
  blocked_starts_at?: string | null;
  blocked_ends_at?: string | null;
  status: AppointmentStatus;
  hold_expires_at?: string | null;
}

export interface AvailabilityBusyBlock {
  staff_id: string;
  starts_at: string;
  ends_at: string;
}

export type AvailabilityErrorCode =
  | "classes_not_supported"
  | "calendar_unavailable"
  | "no_staff"
  | "invalid_range"
  | "date_in_past"
  | "range_too_long"
  | "service_inactive"
  | "service_not_found"
  | "staff_not_found"
  | "query_failed";

export interface Slot {
  starts_at: string;
  ends_at: string;
  start_local: string;
  local_date: string;
  local_time: string;
  timezone: string;
  staff_id: string;
  staff_name: string;
}

export type AvailabilityResult =
  | {
      ok: true;
      timezone: string;
      slots: Slot[];
      truncated: boolean;
      total: number;
    }
  | {
      ok: false;
      error_code: AvailabilityErrorCode;
      error: string;
    };

export interface ComputeAvailabilityInput {
  service: AvailabilityServiceInput;
  staff: AvailabilityStaffInput[];
  rules: SchedulingAvailabilityRule[];
  timeOff: SchedulingTimeOff[];
  appointments: AvailabilityAppointment[];
  busyBlocks?: AvailabilityBusyBlock[];
  settings: SchedulingSettings;
  now: Date;
  rangeStartDate?: string;
  rangeEndDate?: string;
  staffId?: string;
  /** Max calendar days accepted in the requested range (default 31). */
  maxRangeDays?: number;
  /** Max slots returned (default 200). */
  maxSlots?: number;
}

// ------------------------------------------------------------
// Booking core contracts
// ------------------------------------------------------------

export type BookingErrorCode =
  | "service_not_found"
  | "service_inactive"
  | "staff_not_found"
  | "staff_not_assigned"
  | "contact_not_found"
  | "conversation_not_found"
  | "invalid_source"
  | "invalid_actor"
  | "invalid_slot"
  | "invalid_notes"
  | "invalid_reason"
  | "classes_not_supported"
  | "calendar_unavailable"
  | "outside_availability"
  | "time_off"
  | "min_notice"
  | "max_future"
  | "slot_taken"
  | "hold_not_found"
  | "hold_expired"
  | "hold_mismatch"
  | "not_found"
  | "invalid_status"
  | "policy_window"
  | "deposit_unavailable"
  | "deposit_link_failed"
  | "idempotency_conflict"
  | "conflict"
  | "invalid_request";

export interface CreateHoldArgs {
  accountId: string;
  serviceId: string;
  staffId: string;
  startsAt: string;
  contactId: string;
  conversationId?: string | null;
  source: AppointmentSource;
  idempotencyKey?: string | null;
  now?: Date;
}

export type CreateHoldResult =
  | { ok: true; appointmentId: string; expiresAt: string }
  | { ok: false; errorCode: BookingErrorCode; error: string };

export interface BookAppointmentArgs {
  accountId: string;
  contactId: string;
  conversationId?: string | null;
  serviceId: string;
  staffId: string;
  startsAt: string;
  holdId?: string | null;
  source: AppointmentSource;
  notes?: string | null;
  idempotencyKey?: string | null;
  now?: Date;
}

export interface BookedAppointment {
  appointmentId: string;
  status: AppointmentStatus;
  expiresAt: string | null;
  startsAt: string;
  endsAt: string;
  timezone: string;
  serviceId: string;
  staffId: string;
  priceCents: number | null;
  depositAmountCents: number | null;
  depositPaymentLinkId: string | null;
}

export type BookAppointmentResult =
  | ({ ok: true } & BookedAppointment)
  | { ok: false; errorCode: BookingErrorCode; error: string };

export interface RescheduleAppointmentArgs {
  accountId: string;
  appointmentId: string;
  newStaffId?: string | null;
  startsAt: string;
  actorType: AppointmentSource;
  actorId?: string | null;
  idempotencyKey?: string | null;
  now?: Date;
}

export interface RescheduledAppointment {
  appointmentId: string;
  startsAt: string;
  endsAt: string;
  staffId: string;
  timezone: string;
  rescheduleCount: number;
}

export type RescheduleAppointmentResult =
  | ({ ok: true } & RescheduledAppointment)
  | { ok: false; errorCode: BookingErrorCode; error: string };

export interface CancelAppointmentArgs {
  accountId: string;
  appointmentId: string;
  actorType: AppointmentSource;
  actorId?: string | null;
  reason?: string | null;
  idempotencyKey?: string | null;
  now?: Date;
}

export interface CancelledAppointment {
  appointmentId: string;
  status: AppointmentStatus;
  alreadyCancelled: boolean;
  cancelledAt: string | null;
}

export type CancelAppointmentResult =
  | ({ ok: true } & CancelledAppointment)
  | { ok: false; errorCode: BookingErrorCode; error: string };

export interface MyAppointmentItem {
  appointment_id: string;
  servicio: string;
  staff_name: string;
  starts_at: string;
  ends_at: string;
  inicio_local: string;
  timezone: string;
  status: AppointmentStatus;
  duracion_min: number;
  price_cents: number | null;
  puede_cancelar: boolean;
  puede_reagendar: boolean;
}

export type ListMyAppointmentsResult =
  | { ok: true; appointments: MyAppointmentItem[] }
  | { ok: false; errorCode: BookingErrorCode; error: string };

// ------------------------------------------------------------
// Self-service portal DTOs (safe for the public tokenized API:
// never includes notes, contact data, phone numbers or other
// appointments).
// ------------------------------------------------------------

export interface PortalAppointmentSummary {
  id: string;
  status: AppointmentStatus;
  starts_at: string;
  ends_at: string;
  start_local: string;
  timezone: string;
  business_name: string;
  service_name: string;
  service_description: string | null;
  staff_name: string;
  staff_title: string | null;
  location_mode: LocationMode | null;
  location_text: string | null;
  price_cents: number | null;
  deposit_amount_cents: number | null;
  deposit_paid: boolean;
  policy_text: string | null;
  can_cancel: boolean;
  can_reschedule: boolean;
  cancellation_window_hours: number;
  reschedule_window_hours: number;
}
