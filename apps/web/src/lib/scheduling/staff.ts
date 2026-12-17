// ============================================================
// scheduling/staff.ts — staff, weekly rules and time-off CRUD.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { isValidTimeZone, parseLocalDateString, timeStringToMinutes } from "./time";
import {
  DEFAULT_SCHEDULING_TIMEZONE,
  type SchedulingAvailabilityRule,
  type SchedulingAvailabilityRuleInput,
  type SchedulingStaff,
  type SchedulingStaffInput,
  type SchedulingStaffPatch,
  type SchedulingTimeOff,
  type SchedulingTimeOffInput,
  type TimeOffKind,
} from "./types";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface NormalizedStaffFields {
  name: string;
  user_id: string | null;
  title: string | null;
  timezone: string;
  color: string | null;
  active: boolean;
  sort_order: number;
}

export type StaffValidationResult =
  | { ok: true; value: NormalizedStaffFields }
  | { ok: false; errors: string[] };

export function validateStaffInput(
  input: SchedulingStaffInput,
): StaffValidationResult {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const title = input.title ?? null;
  const timezone = input.timezone ?? DEFAULT_SCHEDULING_TIMEZONE;
  const color = input.color ?? null;
  const userId = input.user_id ?? null;
  const sortOrder = input.sort_order ?? 0;
  const errors: string[] = [];

  if (name.length < 1 || name.length > 120) {
    errors.push("El nombre debe tener entre 1 y 120 caracteres.");
  }
  if (title !== null && title.length > 120) {
    errors.push("El cargo no puede superar 120 caracteres.");
  }
  if (!isValidTimeZone(timezone)) {
    errors.push("La zona horaria debe ser una zona IANA válida.");
  }
  if (color !== null && color.length > 32) {
    errors.push("El color no puede superar 32 caracteres.");
  }
  if (userId !== null && !UUID_RE.test(userId)) {
    errors.push("El usuario vinculado no es un UUID válido.");
  }
  if (!Number.isInteger(sortOrder)) {
    errors.push("El orden debe ser un número entero.");
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      name,
      user_id: userId,
      title,
      timezone,
      color,
      active: input.active ?? true,
      sort_order: sortOrder,
    },
  };
}

const TZ_RULE_FORMAT = /^([01]?\d|2[0-4]):[0-5]\d(?::[0-5]\d)?$/;

export type RuleValidationResult =
  | {
      ok: true;
      value: {
        staff_id: string;
        weekday: number;
        start_local: string;
        end_local: string;
        valid_from: string | null;
        valid_to: string | null;
      };
    }
  | { ok: false; errors: string[] };

export function validateAvailabilityRuleInput(
  input: SchedulingAvailabilityRuleInput,
): RuleValidationResult {
  const errors: string[] = [];
  if (!UUID_RE.test(input.staff_id ?? "")) {
    errors.push("El profesional no es un UUID válido.");
  }
  if (
    !Number.isInteger(input.weekday) ||
    input.weekday < 0 ||
    input.weekday > 6
  ) {
    errors.push("El día de la semana debe estar entre 0 (domingo) y 6 (sábado).");
  }
  if (!TZ_RULE_FORMAT.test(input.start_local ?? "")) {
    errors.push("La hora de inicio debe tener formato HH:mm.");
  }
  if (!TZ_RULE_FORMAT.test(input.end_local ?? "")) {
    errors.push("La hora de fin debe tener formato HH:mm.");
  }
  const startMin = timeStringToMinutes(input.start_local ?? "");
  const endMin = timeStringToMinutes(input.end_local ?? "");
  if (startMin === null || endMin === null || startMin >= endMin) {
    errors.push("La hora de fin debe ser posterior a la hora de inicio.");
  }
  const validFrom = input.valid_from ?? null;
  const validTo = input.valid_to ?? null;
  if (validFrom !== null && !parseLocalDateString(validFrom)) {
    errors.push("La fecha de vigencia inicial no es válida.");
  }
  if (validTo !== null && !parseLocalDateString(validTo)) {
    errors.push("La fecha de vigencia final no es válida.");
  }
  if (validFrom && validTo && validFrom > validTo) {
    errors.push("La vigencia final debe ser igual o posterior a la inicial.");
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      staff_id: input.staff_id,
      weekday: input.weekday,
      start_local: input.start_local,
      end_local: input.end_local,
      valid_from: validFrom,
      valid_to: validTo,
    },
  };
}

export type TimeOffValidationResult =
  | {
      ok: true;
      value: {
        staff_id: string;
        kind: TimeOffKind;
        starts_at: string;
        ends_at: string;
        reason: string | null;
      };
    }
  | { ok: false; errors: string[] };

export function validateTimeOffInput(
  input: SchedulingTimeOffInput,
): TimeOffValidationResult {
  const errors: string[] = [];
  const kind = input.kind ?? "block";
  if (!UUID_RE.test(input.staff_id ?? "")) {
    errors.push("El profesional no es un UUID válido.");
  }
  if (kind !== "block" && kind !== "extra") {
    errors.push("El tipo de bloqueo debe ser block o extra.");
  }
  const startMs = Date.parse(input.starts_at ?? "");
  const endMs = Date.parse(input.ends_at ?? "");
  if (!Number.isFinite(startMs)) errors.push("El inicio no es una fecha válida.");
  if (!Number.isFinite(endMs)) errors.push("El fin no es una fecha válida.");
  if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs <= startMs) {
    errors.push("El fin debe ser posterior al inicio.");
  }
  const reason = input.reason ?? null;
  if (reason !== null && reason.length > 200) {
    errors.push("El motivo no puede superar 200 caracteres.");
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      staff_id: input.staff_id,
      kind,
      starts_at: input.starts_at,
      ends_at: input.ends_at,
      reason,
    },
  };
}

function dbErrorCode(error: { code?: string } | null): string | undefined {
  return error?.code;
}

function staffDbErrorMessage(code?: string): string {
  if (code === "23514") {
    return "El usuario vinculado debe pertenecer a la misma cuenta.";
  }
  if (code === "23503") {
    return "No se puede eliminar un profesional con citas asociadas.";
  }
  return "No se pudo guardar el profesional.";
}

export async function listSchedulingStaff(
  db: SupabaseClient,
  accountId: string,
  options: { activeOnly?: boolean } = {},
): Promise<SchedulingStaff[]> {
  let query = db
    .from("scheduling_staff")
    .select("*")
    .eq("account_id", accountId);
  if (options.activeOnly) query = query.eq("active", true);
  const { data, error } = await query
    .order("sort_order", { ascending: true })
    .order("name", { ascending: true });
  if (error) {
    console.error("[scheduling] staff list failed:", error.code);
    throw new Error("No se pudo cargar el equipo.");
  }
  return (data ?? []) as SchedulingStaff[];
}

export async function getSchedulingStaff(
  db: SupabaseClient,
  accountId: string,
  id: string,
): Promise<SchedulingStaff | null> {
  const { data, error } = await db
    .from("scheduling_staff")
    .select("*")
    .eq("account_id", accountId)
    .eq("id", id)
    .maybeSingle();
  if (error) {
    console.error("[scheduling] staff fetch failed:", error.code);
    throw new Error("No se pudo cargar el profesional.");
  }
  return (data as SchedulingStaff | null) ?? null;
}

export type StaffMutationResult =
  | { ok: true; staff: SchedulingStaff }
  | { ok: false; code: "validation" | "not_found" | "db"; errors: string[] };

export async function createSchedulingStaff(
  db: SupabaseClient,
  args: { accountId: string; input: SchedulingStaffInput },
): Promise<StaffMutationResult> {
  const validation = validateStaffInput(args.input);
  if (!validation.ok) {
    return { ok: false, code: "validation", errors: validation.errors };
  }
  const { data, error } = await db
    .from("scheduling_staff")
    .insert({ account_id: args.accountId, ...validation.value })
    .select("*")
    .single();
  if (error) {
    console.error("[scheduling] staff insert failed:", error.code);
    return {
      ok: false,
      code: "db",
      errors: [staffDbErrorMessage(dbErrorCode(error))],
    };
  }
  return { ok: true, staff: data as SchedulingStaff };
}

export async function updateSchedulingStaff(
  db: SupabaseClient,
  args: { accountId: string; id: string; patch: SchedulingStaffPatch },
): Promise<StaffMutationResult> {
  const existing = await getSchedulingStaff(db, args.accountId, args.id);
  if (!existing) {
    return { ok: false, code: "not_found", errors: ["Profesional no encontrado."] };
  }
  const validation = validateStaffInput({ ...existing, ...args.patch });
  if (!validation.ok) {
    return { ok: false, code: "validation", errors: validation.errors };
  }
  const { data, error } = await db
    .from("scheduling_staff")
    .update(validation.value)
    .eq("account_id", args.accountId)
    .eq("id", args.id)
    .select("*")
    .maybeSingle();
  if (error) {
    console.error("[scheduling] staff update failed:", error.code);
    return {
      ok: false,
      code: "db",
      errors: [staffDbErrorMessage(dbErrorCode(error))],
    };
  }
  if (!data) {
    return { ok: false, code: "not_found", errors: ["Profesional no encontrado."] };
  }
  return { ok: true, staff: data as SchedulingStaff };
}

export async function deleteSchedulingStaff(
  db: SupabaseClient,
  args: { accountId: string; id: string },
): Promise<{ ok: true } | { ok: false; code: "not_found" | "db"; errors: string[] }> {
  const { error, count } = await db
    .from("scheduling_staff")
    .delete({ count: "exact" })
    .eq("account_id", args.accountId)
    .eq("id", args.id);
  if (error) {
    console.error("[scheduling] staff delete failed:", error.code);
    return {
      ok: false,
      code: "db",
      errors: [staffDbErrorMessage(dbErrorCode(error) ?? undefined)],
    };
  }
  if (count === 0) {
    return { ok: false, code: "not_found", errors: ["Profesional no encontrado."] };
  }
  return { ok: true };
}

export async function listAvailabilityRules(
  db: SupabaseClient,
  accountId: string,
  staffId?: string,
): Promise<SchedulingAvailabilityRule[]> {
  let query = db
    .from("scheduling_availability_rules")
    .select("*")
    .eq("account_id", accountId);
  if (staffId) query = query.eq("staff_id", staffId);
  const { data, error } = await query
    .order("weekday", { ascending: true })
    .order("start_local", { ascending: true });
  if (error) {
    console.error("[scheduling] rules list failed:", error.code);
    throw new Error("No se pudieron cargar los horarios.");
  }
  return (data ?? []) as SchedulingAvailabilityRule[];
}

export async function createAvailabilityRule(
  db: SupabaseClient,
  args: { accountId: string; input: SchedulingAvailabilityRuleInput },
): Promise<
  | { ok: true; rule: SchedulingAvailabilityRule }
  | { ok: false; code: "validation" | "db"; errors: string[] }
> {
  const validation = validateAvailabilityRuleInput(args.input);
  if (!validation.ok) {
    return { ok: false, code: "validation", errors: validation.errors };
  }
  const { data, error } = await db
    .from("scheduling_availability_rules")
    .insert({ account_id: args.accountId, ...validation.value })
    .select("*")
    .single();
  if (error) {
    console.error("[scheduling] rule insert failed:", error.code);
    return { ok: false, code: "db", errors: ["No se pudo crear el horario."] };
  }
  return { ok: true, rule: data as SchedulingAvailabilityRule };
}

export async function deleteAvailabilityRule(
  db: SupabaseClient,
  args: { accountId: string; id: string },
): Promise<{ ok: true } | { ok: false; code: "not_found" | "db"; errors: string[] }> {
  const { error, count } = await db
    .from("scheduling_availability_rules")
    .delete({ count: "exact" })
    .eq("account_id", args.accountId)
    .eq("id", args.id);
  if (error) {
    console.error("[scheduling] rule delete failed:", error.code);
    return { ok: false, code: "db", errors: ["No se pudo eliminar el horario."] };
  }
  if (count === 0) {
    return { ok: false, code: "not_found", errors: ["Horario no encontrado."] };
  }
  return { ok: true };
}

export async function listTimeOff(
  db: SupabaseClient,
  accountId: string,
  options: { staffId?: string; from?: string; to?: string } = {},
): Promise<SchedulingTimeOff[]> {
  let query = db
    .from("scheduling_time_off")
    .select("*")
    .eq("account_id", accountId);
  if (options.staffId) query = query.eq("staff_id", options.staffId);
  if (options.from) query = query.gte("ends_at", options.from);
  if (options.to) query = query.lte("starts_at", options.to);
  const { data, error } = await query.order("starts_at", { ascending: true });
  if (error) {
    console.error("[scheduling] time off list failed:", error.code);
    throw new Error("No se pudieron cargar los bloqueos.");
  }
  return (data ?? []) as SchedulingTimeOff[];
}

export async function createTimeOff(
  db: SupabaseClient,
  args: { accountId: string; input: SchedulingTimeOffInput },
): Promise<
  | { ok: true; timeOff: SchedulingTimeOff }
  | { ok: false; code: "validation" | "db"; errors: string[] }
> {
  const validation = validateTimeOffInput(args.input);
  if (!validation.ok) {
    return { ok: false, code: "validation", errors: validation.errors };
  }
  const { data, error } = await db
    .from("scheduling_time_off")
    .insert({ account_id: args.accountId, ...validation.value })
    .select("*")
    .single();
  if (error) {
    console.error("[scheduling] time off insert failed:", error.code);
    return { ok: false, code: "db", errors: ["No se pudo crear el bloqueo."] };
  }
  return { ok: true, timeOff: data as SchedulingTimeOff };
}

export async function deleteTimeOff(
  db: SupabaseClient,
  args: { accountId: string; id: string },
): Promise<{ ok: true } | { ok: false; code: "not_found" | "db"; errors: string[] }> {
  const { error, count } = await db
    .from("scheduling_time_off")
    .delete({ count: "exact" })
    .eq("account_id", args.accountId)
    .eq("id", args.id);
  if (error) {
    console.error("[scheduling] time off delete failed:", error.code);
    return { ok: false, code: "db", errors: ["No se pudo eliminar el bloqueo."] };
  }
  if (count === 0) {
    return { ok: false, code: "not_found", errors: ["Bloqueo no encontrado."] };
  }
  return { ok: true };
}
