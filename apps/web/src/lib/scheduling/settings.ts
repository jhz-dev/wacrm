// ============================================================
// scheduling/settings.ts — per-account scheduling policies.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { isValidTimeZone } from "./time";
import {
  DEFAULT_DEPOSIT_HOLD_MINUTES,
  DEFAULT_SCHEDULING_TIMEZONE,
  type SchedulingSettings,
  type SchedulingSettingsInput,
} from "./types";

type ResolvedSettings = Omit<SchedulingSettings, "account_id" | "created_at" | "updated_at">;

export const DEFAULT_SCHEDULING_SETTINGS: ResolvedSettings = {
  timezone: DEFAULT_SCHEDULING_TIMEZONE,
  slot_interval_min: 15,
  min_notice_min: 60,
  max_future_days: 60,
  hold_ttl_min: 10,
  deposit_hold_minutes: DEFAULT_DEPOSIT_HOLD_MINUTES,
  reminders_enabled: true,
  reminder_offsets_min: [1440, 120],
  reminder_template_name: null,
  reminder_template_language: null,
  cancellation_window_hours: 2,
  reschedule_window_hours: 2,
  cancellation_policy_text: null,
  portal_enabled: true,
  auto_confirm: true,
};

export type SettingsValidationResult =
  | { ok: true; value: ResolvedSettings }
  | { ok: false; errors: string[] };

export function resolveSchedulingSettings(
  row: Partial<SchedulingSettings> | null | undefined,
  accountId = row?.account_id ?? "",
): SchedulingSettings {
  return {
    account_id: accountId,
    ...DEFAULT_SCHEDULING_SETTINGS,
    ...(row ?? {}),
    reminder_offsets_min:
      row?.reminder_offsets_min !== undefined && row?.reminder_offsets_min !== null
        ? [...row.reminder_offsets_min]
        : [...DEFAULT_SCHEDULING_SETTINGS.reminder_offsets_min],
  };
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

export function validateSchedulingSettings(
  input: SchedulingSettingsInput,
): SettingsValidationResult {
  const merged: ResolvedSettings = {
    ...DEFAULT_SCHEDULING_SETTINGS,
    ...input,
    reminder_offsets_min: input.reminder_offsets_min
      ? [...input.reminder_offsets_min]
      : [...DEFAULT_SCHEDULING_SETTINGS.reminder_offsets_min],
  };
  const errors: string[] = [];

  if (!isValidTimeZone(merged.timezone)) {
    errors.push("La zona horaria debe ser una zona IANA válida (ej. America/Bogota).");
  }
  if (!isInt(merged.slot_interval_min) || merged.slot_interval_min < 5 || merged.slot_interval_min > 60) {
    errors.push("El intervalo de slots debe estar entre 5 y 60 minutos.");
  }
  if (!isInt(merged.min_notice_min) || merged.min_notice_min < 0 || merged.min_notice_min > 10080) {
    errors.push("El aviso mínimo debe estar entre 0 y 10080 minutos.");
  }
  if (!isInt(merged.max_future_days) || merged.max_future_days < 1 || merged.max_future_days > 365) {
    errors.push("Los días máximos a futuro deben estar entre 1 y 365.");
  }
  if (!isInt(merged.hold_ttl_min) || merged.hold_ttl_min < 1 || merged.hold_ttl_min > 30) {
    errors.push("El TTL de hold debe estar entre 1 y 30 minutos.");
  }
  if (
    !isInt(merged.deposit_hold_minutes) ||
    merged.deposit_hold_minutes < 5 ||
    merged.deposit_hold_minutes > 1440
  ) {
    errors.push("El tiempo de espera del abono debe estar entre 5 y 1440 minutos.");
  }
  if (
    !Array.isArray(merged.reminder_offsets_min) ||
    merged.reminder_offsets_min.length > 5 ||
    merged.reminder_offsets_min.some(
      (v) => !isInt(v) || v < 5 || v > 20160,
    )
  ) {
    errors.push("Los recordatorios deben ser hasta 5 offsets entre 5 y 20160 minutos.");
  }
  if (
    !isInt(merged.cancellation_window_hours) ||
    merged.cancellation_window_hours < 0 ||
    merged.cancellation_window_hours > 168
  ) {
    errors.push("La ventana de cancelación debe estar entre 0 y 168 horas.");
  }
  if (
    !isInt(merged.reschedule_window_hours) ||
    merged.reschedule_window_hours < 0 ||
    merged.reschedule_window_hours > 168
  ) {
    errors.push("La ventana de reagendamiento debe estar entre 0 y 168 horas.");
  }
  if (
    merged.cancellation_policy_text !== null &&
    merged.cancellation_policy_text !== undefined &&
    merged.cancellation_policy_text.length > 1000
  ) {
    errors.push("La política de cancelación no puede superar 1000 caracteres.");
  }
  if (
    merged.reminder_template_name !== null &&
    merged.reminder_template_name !== undefined &&
    merged.reminder_template_name.length > 120
  ) {
    errors.push("El nombre de la plantilla de recordatorio es demasiado largo.");
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: merged };
}

export async function getSchedulingSettings(
  db: SupabaseClient,
  accountId: string,
): Promise<SchedulingSettings> {
  const { data, error } = await db
    .from("scheduling_settings")
    .select("*")
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) {
    console.error("[scheduling] settings fetch failed:", error.code);
    throw new Error("No se pudo leer la configuración de agendamiento.");
  }
  return resolveSchedulingSettings(
    (data as Partial<SchedulingSettings> | null) ?? null,
    accountId,
  );
}

export type UpsertSettingsResult =
  | { ok: true; settings: SchedulingSettings }
  | { ok: false; errors: string[] };

export async function upsertSchedulingSettings(
  db: SupabaseClient,
  accountId: string,
  input: SchedulingSettingsInput,
): Promise<UpsertSettingsResult> {
  const current = await getSchedulingSettings(db, accountId);
  const validation = validateSchedulingSettings({
    ...current,
    ...input,
  });
  if (!validation.ok) return validation;

  const row = { account_id: accountId, ...validation.value };
  const { data, error } = await db
    .from("scheduling_settings")
    .upsert(row, { onConflict: "account_id" })
    .select("*")
    .single();
  if (error) {
    console.error("[scheduling] settings upsert failed:", error.code);
    return {
      ok: false,
      errors: ["No se pudo guardar la configuración de agendamiento."],
    };
  }
  return {
    ok: true,
    settings: resolveSchedulingSettings(
      data as Partial<SchedulingSettings>,
      accountId,
    ),
  };
}
