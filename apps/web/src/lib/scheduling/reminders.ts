// ============================================================
// scheduling/reminders.ts — appointment reminder scheduling,
// cancellation/rescheduling and the cron drain.
//
// Reminders live in `appointment_reminders` (created by the booking
// RPCs on confirmation/reschedule, cancelled on cancel). This module:
//   - computes offset rows from settings (defaults 24h/2h),
//   - can schedule/reset/cancel rows explicitly,
//   - drains due rows in bounded batches with a conditional claim
//     (status pending → sending) so overlapping crons never double-send,
//   - sends freeform text inside the 24h WhatsApp service window, or an
//     approved local Utility template outside it (never freeform),
//   - retries transient failures with bounded backoff (max 3 attempts)
//     and marks terminal failures `failed`,
//   - expires stale holds for every account in the batch and cancels
//     their pending reminders.
//
// Privacy: logs contain only ids + error codes; never message text,
// phone numbers, notes or portal tokens.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { sendMessageToConversation } from "@/lib/whatsapp/send-message";
import { extractTemplateVariables } from "@/lib/whatsapp/template-validators";

import { expireStaleHolds } from "./booking";
import {
  formatAppointmentLocalLabel,
} from "./notifications";
import { createPortalLink } from "./portal-token";
import { getSchedulingSettings } from "./settings";
import { formatLocalDateTime } from "./time";
import {
  DEFAULT_SCHEDULING_TIMEZONE,
  type AppointmentReminder,
  type AppointmentStatus,
  type SchedulingSettings,
} from "./types";

export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const REMINDER_MAX_ATTEMPTS = 3;
export const REMINDER_BATCH_SIZE = 50;
/** A `sending` row older than this is presumed orphaned by a crashed worker. */
export const REMINDER_STALE_CLAIM_MS = 15 * 60 * 1000;
/** Retry backoff for failed attempts: 1st retry 5 min, 2nd retry 10 min. */
export const REMINDER_RETRY_BASE_MS = 5 * 60 * 1000;

export interface ReminderScheduleRow {
  offset_minutes: number;
  run_at: string;
}

export interface ReminderDrainCounters {
  sent: number;
  skipped: number;
  failed: number;
  retried: number;
  requeued: number;
}

export interface ReminderSendResult {
  kind: "sent" | "skipped" | "failed";
  messageId?: string;
  reason?: string;
  code?: string;
}

// ------------------------------------------------------------
// Pure helpers
// ------------------------------------------------------------

/** Offset rows due in the future for a given appointment start. */
export function computeReminderSchedule(
  startsAt: string | Date,
  offsets: readonly number[],
  now: Date = new Date(),
): ReminderScheduleRow[] {
  const startMs =
    startsAt instanceof Date ? startsAt.getTime() : Date.parse(startsAt);
  if (!Number.isFinite(startMs)) return [];
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return [];
  const unique = new Set<number>();
  for (const offset of offsets) {
    if (!Number.isInteger(offset) || offset <= 0) continue;
    const runAt = startMs - offset * 60_000;
    if (runAt > nowMs) unique.add(offset);
  }
  return [...unique]
    .map((offset_minutes) => ({
      offset_minutes,
      run_at: new Date(startMs - offset_minutes * 60_000).toISOString(),
    }))
    .sort((a, b) => a.run_at.localeCompare(b.run_at));
}

/** True when the contact's last inbound message is within WhatsApp's 24h window. */
export function hasOpenServiceWindow(
  lastInboundAt: string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!lastInboundAt) return false;
  const inboundMs = Date.parse(lastInboundAt);
  const nowMs = now.getTime();
  if (!Number.isFinite(inboundMs) || !Number.isFinite(nowMs)) return false;
  const diff = nowMs - inboundMs;
  return diff >= 0 && diff < SERVICE_WINDOW_MS;
}

export function reminderRetryDelayMs(attempt: number): number {
  return REMINDER_RETRY_BASE_MS * Math.max(1, attempt);
}

export interface ReminderMessageInput {
  serviceName: string;
  staffName: string;
  startsAt: string;
  timezone: string;
  portalUrl?: string | null;
}

export function buildReminderMessage(input: ReminderMessageInput): string {
  const tz = input.timezone || DEFAULT_SCHEDULING_TIMEZONE;
  const local = formatAppointmentLocalLabel(input.startsAt, tz);
  const lines = [
    "⏰ Recordatorio de tu cita.",
    `Servicio: ${input.serviceName || "Sin especificar"}`,
    `Profesional: ${input.staffName || "Por asignar"}`,
    `Fecha y hora: ${local} (${tz})`,
  ];
  const url = input.portalUrl?.trim();
  if (url) lines.push(`Gestiona tu cita: ${url}`);
  lines.push("Responde para confirmar, reagendar o cancelar.");
  return lines.join("\n");
}

function namedTemplateValue(key: string): keyof ReminderTemplateValues | null {
  const normalized = key.toLowerCase();
  if (/^(service|servicio)(_?(name|nombre))?$/.test(normalized)) {
    return "serviceName";
  }
  if (
    normalized === "name" ||
    normalized === "nombre" ||
    normalized === "cliente" ||
    /^(customer|contact|client|cliente)_?(name|nombre)?$/.test(normalized)
  ) {
    return "contactName";
  }
  if (/^(date|fecha|time|hora|datetime|date_time|fecha_hora)$/.test(normalized)) {
    return "localLabel";
  }
  if (/^(portal_url|portal_link|url|link|enlace)$/.test(normalized)) {
    return "portalUrl";
  }
  return null;
}

export interface ReminderTemplateValues {
  contactName?: string | null;
  serviceName?: string | null;
  localLabel?: string | null;
  portalUrl?: string | null;
}

/**
 * Build positional body params for the configured reminder template by
 * reading its local body_text variable layout. Supports positional
 * {{1}}..{{N}} (name, service, date/time, portal url) and named aliases.
 */
export function buildReminderTemplateParams(
  templateBody: string,
  values: ReminderTemplateValues,
): string[] {
  const keys = extractTemplateVariables(templateBody);
  const positional = [
    values.contactName?.trim() || "Hola",
    values.serviceName?.trim() || "",
    values.localLabel?.trim() || "",
    values.portalUrl?.trim() || "",
  ];
  return keys.map((key, index) => {
    if (/^\d+$/.test(key)) {
      return positional[Number(key) - 1] ?? "";
    }
    const mapped = namedTemplateValue(key);
    if (mapped === "contactName") return positional[0];
    if (mapped === "serviceName") return positional[1];
    if (mapped === "localLabel") return positional[2];
    if (mapped === "portalUrl") return positional[3];
    return positional[index] ?? "";
  });
}

// ------------------------------------------------------------
// DB helpers — explicit schedule / reset / cancel
// ------------------------------------------------------------

function errorCode(err: unknown): string {
  if (!err || typeof err !== "object") return "unknown_error";
  const obj = err as { code?: unknown; status?: unknown; message?: unknown };
  if (typeof obj.code === "string" && obj.code.trim() !== "") {
    return obj.code.slice(0, 64);
  }
  if (typeof obj.status === "number") return `http_${obj.status}`;
  return "send_failed";
}

export async function scheduleAppointmentReminders(
  db: SupabaseClient,
  args: {
    accountId: string;
    appointmentId: string;
    startsAt: string | Date;
    offsets: readonly number[];
    now?: Date;
  },
): Promise<number> {
  const rows = computeReminderSchedule(
    args.startsAt,
    args.offsets,
    args.now ?? new Date(),
  );
  if (rows.length === 0) return 0;
  const payload = rows.map((row) => ({
    account_id: args.accountId,
    appointment_id: args.appointmentId,
    offset_minutes: row.offset_minutes,
    run_at: row.run_at,
    status: "pending",
  }));
  const { error } = await db
    .from("appointment_reminders")
    .upsert(payload, {
      onConflict: "appointment_id,offset_minutes",
      ignoreDuplicates: true,
    });
  if (error) {
    console.error(
      "[scheduling] schedule reminders failed:",
      JSON.stringify({
        accountId: args.accountId,
        appointmentId: args.appointmentId,
        code: error.code,
      }),
    );
    return 0;
  }
  return payload.length;
}

export async function cancelPendingReminders(
  db: SupabaseClient,
  args: { accountId: string; appointmentId: string; now?: Date },
): Promise<number> {
  const nowIso = (args.now ?? new Date()).toISOString();
  const { data, error } = await db
    .from("appointment_reminders")
    .update({ status: "cancelled", updated_at: nowIso })
    .eq("account_id", args.accountId)
    .eq("appointment_id", args.appointmentId)
    .in("status", ["pending", "sending"])
    .select("id");
  if (error) {
    console.error(
      "[scheduling] cancel reminders failed:",
      JSON.stringify({
        accountId: args.accountId,
        appointmentId: args.appointmentId,
        code: error.code,
      }),
    );
    return 0;
  }
  return Array.isArray(data) ? data.length : 0;
}

export async function rescheduleAppointmentReminders(
  db: SupabaseClient,
  args: {
    accountId: string;
    appointmentId: string;
    startsAt: string | Date;
    offsets: readonly number[];
    now?: Date;
  },
): Promise<number> {
  const now = args.now ?? new Date();
  await cancelPendingReminders(db, {
    accountId: args.accountId,
    appointmentId: args.appointmentId,
    now,
  });
  const rows = computeReminderSchedule(args.startsAt, args.offsets, now);
  if (rows.length === 0) return 0;
  const nowIso = now.toISOString();
  const payload = rows.map((row) => ({
    account_id: args.accountId,
    appointment_id: args.appointmentId,
    offset_minutes: row.offset_minutes,
    run_at: row.run_at,
    status: "pending",
    attempts: 0,
    sent_at: null,
    message_id: null,
    error: null,
    updated_at: nowIso,
  }));
  const { error } = await db
    .from("appointment_reminders")
    .upsert(payload, { onConflict: "appointment_id,offset_minutes" });
  if (error) {
    console.error(
      "[scheduling] reschedule reminders failed:",
      JSON.stringify({
        accountId: args.accountId,
        appointmentId: args.appointmentId,
        code: error.code,
      }),
    );
    return 0;
  }
  return payload.length;
}

export async function claimReminder(
  db: SupabaseClient,
  args: {
    id: string;
    accountId: string;
    attempts: number;
    now: Date;
  },
): Promise<boolean> {
  const { data, error } = await db
    .from("appointment_reminders")
    .update({
      status: "sending",
      attempts: args.attempts + 1,
      updated_at: args.now.toISOString(),
    })
    .eq("id", args.id)
    .eq("account_id", args.accountId)
    .eq("status", "pending")
    .select("id")
    .maybeSingle();
  if (error) {
    console.error(
      "[scheduling] claim reminder failed:",
      JSON.stringify({ accountId: args.accountId, reminderId: args.id, code: error.code }),
    );
    return false;
  }
  return Boolean(data);
}

// ------------------------------------------------------------
// Delivery
// ------------------------------------------------------------

interface AppointmentRow {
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
}

interface ConversationRow {
  id: string;
  last_inbound_at: string | null;
}

interface TemplateRow {
  id: string;
  user_id: string;
  name: string;
  category: string;
  language: string | null;
  body_text: string;
  status: string | null;
}

function baseLanguage(language: string): string {
  return language.toLowerCase().split(/[_-]/)[0];
}

async function loadApprovedUtilityTemplate(
  db: SupabaseClient,
  accountId: string,
  name: string,
  requestedLanguage: string | null,
): Promise<TemplateRow | null> {
  const { data, error } = await db
    .from("message_templates")
    .select("*")
    .eq("account_id", accountId)
    .eq("name", name);
  if (error) {
    console.error(
      "[scheduling] reminder template lookup failed:",
      JSON.stringify({ accountId, code: error.code }),
    );
    return null;
  }
  const rows = (Array.isArray(data) ? data : data ? [data] : []) as unknown[];
  const approved = rows.filter((row): row is TemplateRow => {
    if (!row || typeof row !== "object") return false;
    const r = row as Record<string, unknown>;
    if (typeof r.id !== "string" || typeof r.body_text !== "string") return false;
    if (typeof r.name !== "string" || typeof r.user_id !== "string") return false;
    const category = typeof r.category === "string" ? r.category : "";
    const status = typeof r.status === "string" ? r.status.toUpperCase() : "";
    return category === "Utility" && status === "APPROVED";
  });
  if (approved.length === 0) return null;
  if (requestedLanguage) {
    const wanted = requestedLanguage.toLowerCase();
    const exact = approved.find(
      (row) => (row.language ?? "").toLowerCase() === wanted,
    );
    if (exact) return exact;
    const base = baseLanguage(requestedLanguage);
    const sameBase = approved.find(
      (row) => row.language && baseLanguage(row.language) === base,
    );
    if (sameBase) return sameBase;
  }
  return approved[0] ?? null;
}

async function resolveConversation(
  db: SupabaseClient,
  accountId: string,
  appointment: AppointmentRow,
): Promise<{ ok: true; conversation: ConversationRow | null } | { ok: false }> {
  let result: { data: unknown; error: { code?: string } | null };
  if (appointment.conversation_id) {
    result = await db
      .from("conversations")
      .select("id, last_inbound_at")
      .eq("id", appointment.conversation_id)
      .eq("account_id", accountId)
      .maybeSingle();
  } else {
    result = await db
      .from("conversations")
      .select("id, last_inbound_at")
      .eq("account_id", accountId)
      .eq("contact_id", appointment.contact_id)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
  }
  if (result.error) return { ok: false };
  const data = result.data;
  if (!data || typeof data !== "object") {
    return { ok: true, conversation: null };
  }
  const row = data as Record<string, unknown>;
  if (typeof row.id !== "string") return { ok: true, conversation: null };
  return {
    ok: true,
    conversation: {
      id: row.id,
      last_inbound_at:
        typeof row.last_inbound_at === "string" ? row.last_inbound_at : null,
    },
  };
}

async function loadName(
  db: SupabaseClient,
  table: "scheduling_services" | "scheduling_staff" | "contacts",
  accountId: string,
  id: string,
): Promise<{ ok: true; name: string } | { ok: false }> {
  const { data, error } = await db
    .from(table)
    .select("name")
    .eq("id", id)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) return { ok: false };
  if (!data || typeof data !== "object") return { ok: true, name: "" };
  const name = (data as Record<string, unknown>).name;
  return { ok: true, name: typeof name === "string" ? name : "" };
}

function sentId(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const r = result as { whatsappMessageId?: unknown; messageId?: unknown };
  if (typeof r.whatsappMessageId === "string" && r.whatsappMessageId) {
    return r.whatsappMessageId;
  }
  if (typeof r.messageId === "string") return r.messageId;
  return "";
}

export async function deliverReminder(
  db: SupabaseClient,
  reminder: Pick<AppointmentReminder, "account_id" | "appointment_id" | "offset_minutes">,
  options: { now?: Date; env?: NodeJS.ProcessEnv } = {},
): Promise<ReminderSendResult> {
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;

  const { data: apptData, error: apptError } = await db
    .from("appointments")
    .select(
      "id, account_id, contact_id, conversation_id, service_id, staff_id, starts_at, ends_at, timezone, status",
    )
    .eq("id", reminder.appointment_id)
    .eq("account_id", reminder.account_id)
    .maybeSingle();
  if (apptError) {
    return { kind: "failed", code: "appointment_lookup_failed" };
  }
  if (!apptData || typeof apptData !== "object") {
    return { kind: "skipped", reason: "appointment_not_found" };
  }
  const appointment = apptData as AppointmentRow;
  if (appointment.status !== "confirmed") {
    return { kind: "skipped", reason: "appointment_not_confirmed" };
  }
  const startMs = Date.parse(appointment.starts_at);
  if (!Number.isFinite(startMs) || startMs <= now.getTime()) {
    return { kind: "skipped", reason: "appointment_in_past" };
  }

  let settings: SchedulingSettings;
  try {
    settings = await getSchedulingSettings(db, reminder.account_id);
  } catch {
    return { kind: "failed", code: "settings_lookup_failed" };
  }
  if (!settings.reminders_enabled) {
    return { kind: "skipped", reason: "reminders_disabled" };
  }

  const [serviceRes, staffRes, contactRes, conversationRes] = await Promise.all([
    loadName(db, "scheduling_services", reminder.account_id, appointment.service_id),
    loadName(db, "scheduling_staff", reminder.account_id, appointment.staff_id),
    loadName(db, "contacts", reminder.account_id, appointment.contact_id),
    resolveConversation(db, reminder.account_id, appointment),
  ]);
  if (!serviceRes.ok || !staffRes.ok || !conversationRes.ok) {
    return { kind: "failed", code: "context_lookup_failed" };
  }
  if (!conversationRes.conversation) {
    return { kind: "skipped", reason: "no_conversation" };
  }
  const conversation = conversationRes.conversation;
  const serviceName = serviceRes.name;
  const staffName = staffRes.name;
  const contactName = contactRes.ok ? contactRes.name : "";
  const tz = appointment.timezone || settings.timezone || DEFAULT_SCHEDULING_TIMEZONE;

  const portalLink = createPortalLink({
    accountId: reminder.account_id,
    appointmentId: appointment.id,
    startsAt: appointment.starts_at,
    portalEnabled: settings.portal_enabled,
    now,
    env,
  });
  const portalUrl = portalLink?.url ?? null;

  const withinWindow = hasOpenServiceWindow(conversation.last_inbound_at, now);
  try {
    if (withinWindow) {
      const text = buildReminderMessage({
        serviceName,
        staffName,
        startsAt: appointment.starts_at,
        timezone: tz,
        portalUrl,
      });
      const result = await sendMessageToConversation(db, reminder.account_id, {
        conversationId: conversation.id,
        messageType: "text",
        contentText: text,
        senderId: null,
        bypassConversationQuota: true,
      });
      return { kind: "sent", messageId: sentId(result) };
    }

    const templateName = settings.reminder_template_name?.trim();
    if (!templateName) {
      return { kind: "skipped", reason: "no_template_outside_window" };
    }
    const template = await loadApprovedUtilityTemplate(
      db,
      reminder.account_id,
      templateName,
      settings.reminder_template_language,
    );
    if (!template) {
      return { kind: "skipped", reason: "no_template_outside_window" };
    }
    let localLabel = "";
    try {
      localLabel =
        formatLocalDateTime(new Date(appointment.starts_at), tz) || "";
    } catch {
      localLabel = "";
    }
    const templateParams = buildReminderTemplateParams(template.body_text, {
      contactName,
      serviceName,
      localLabel,
      portalUrl,
    });
    const result = await sendMessageToConversation(db, reminder.account_id, {
      conversationId: conversation.id,
      messageType: "template",
      templateName,
      templateLanguage: template.language || settings.reminder_template_language || undefined,
      templateParams,
      senderId: null,
      bypassConversationQuota: true,
    });
    return { kind: "sent", messageId: sentId(result) };
  } catch (err) {
    return { kind: "failed", code: errorCode(err) };
  }
}

async function logReminderEvent(
  db: SupabaseClient,
  args: {
    accountId: string;
    appointmentId: string;
    eventType: string;
    payload: Record<string, unknown>;
  },
): Promise<void> {
  const { error } = await db.from("appointment_events").insert({
    account_id: args.accountId,
    appointment_id: args.appointmentId,
    event_type: args.eventType,
    actor_type: "system",
    payload: args.payload,
  });
  if (error) {
    console.error(
      "[scheduling] reminder event insert failed:",
      JSON.stringify({
        accountId: args.accountId,
        appointmentId: args.appointmentId,
        eventType: args.eventType,
        code: error.code,
      }),
    );
  }
}

async function updateReminderRow(
  db: SupabaseClient,
  row: Pick<AppointmentReminder, "id" | "account_id">,
  patch: Record<string, unknown>,
): Promise<void> {
  const { error } = await db
    .from("appointment_reminders")
    .update(patch)
    .eq("id", row.id)
    .eq("account_id", row.account_id)
    .eq("status", "sending");
  if (error) {
    console.error(
      "[scheduling] reminder update failed:",
      JSON.stringify({
        accountId: row.account_id,
        reminderId: row.id,
        code: error.code,
      }),
    );
  }
}

// ------------------------------------------------------------
// Cron drain
// ------------------------------------------------------------

export async function processDueReminders(
  db: SupabaseClient,
  options: { now?: Date; env?: NodeJS.ProcessEnv; batchSize?: number } = {},
): Promise<ReminderDrainCounters> {
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const batchSize = Math.max(1, options.batchSize ?? REMINDER_BATCH_SIZE);
  const counters: ReminderDrainCounters = {
    sent: 0,
    skipped: 0,
    failed: 0,
    retried: 0,
    requeued: 0,
  };
  const nowIso = now.toISOString();

  // Recover rows left in `sending` by a crashed worker.
  const staleIso = new Date(now.getTime() - REMINDER_STALE_CLAIM_MS).toISOString();
  const { data: stalled, error: stalledError } = await db
    .from("appointment_reminders")
    .update({ status: "pending", run_at: nowIso, updated_at: nowIso })
    .eq("status", "sending")
    .lt("updated_at", staleIso)
    .select("id");
  if (stalledError) {
    console.error(
      "[scheduling] requeue stalled reminders failed:",
      JSON.stringify({ code: stalledError.code }),
    );
  } else if (Array.isArray(stalled)) {
    counters.requeued = stalled.length;
  }

  const { data: due, error: dueError } = await db
    .from("appointment_reminders")
    .select("*")
    .eq("status", "pending")
    .lte("run_at", nowIso)
    .order("run_at", { ascending: true })
    .limit(batchSize);
  if (dueError) {
    console.error(
      "[scheduling] list due reminders failed:",
      JSON.stringify({ code: dueError.code }),
    );
    return counters;
  }
  const rows = (Array.isArray(due) ? due : []) as Array<Partial<AppointmentReminder>>;

  for (const row of rows) {
    if (
      typeof row.id !== "string" ||
      typeof row.account_id !== "string" ||
      typeof row.appointment_id !== "string"
    ) {
      continue;
    }
    const attempts = typeof row.attempts === "number" ? row.attempts : 0;
    const claimed = await claimReminder(db, {
      id: row.id,
      accountId: row.account_id,
      attempts,
      now,
    });
    if (!claimed) continue;

    let outcome: ReminderSendResult;
    try {
      outcome = await deliverReminder(
        db,
        {
          account_id: row.account_id,
          appointment_id: row.appointment_id,
          offset_minutes: row.offset_minutes ?? 0,
        },
        { now, env },
      );
    } catch (err) {
      outcome = { kind: "failed", code: errorCode(err) };
    }

    if (outcome.kind === "sent") {
      await updateReminderRow(db, row as Pick<AppointmentReminder, "id" | "account_id">, {
        status: "sent",
        sent_at: now.toISOString(),
        message_id: outcome.messageId ?? null,
        error: null,
        updated_at: now.toISOString(),
      });
      await logReminderEvent(db, {
        accountId: row.account_id,
        appointmentId: row.appointment_id,
        eventType: "reminder_sent",
        payload: { offset_minutes: row.offset_minutes ?? 0 },
      });
      counters.sent += 1;
      continue;
    }

    if (outcome.kind === "skipped") {
      await updateReminderRow(db, row as Pick<AppointmentReminder, "id" | "account_id">, {
        status: "skipped",
        error: outcome.reason ?? "skipped",
        updated_at: now.toISOString(),
      });
      await logReminderEvent(db, {
        accountId: row.account_id,
        appointmentId: row.appointment_id,
        eventType: "reminder_skipped",
        payload: {
          offset_minutes: row.offset_minutes ?? 0,
          reason: outcome.reason ?? "skipped",
        },
      });
      counters.skipped += 1;
      continue;
    }

    const nextAttempts = attempts + 1;
    const code = outcome.code ?? "send_failed";
    if (nextAttempts >= REMINDER_MAX_ATTEMPTS) {
      await updateReminderRow(db, row as Pick<AppointmentReminder, "id" | "account_id">, {
        status: "failed",
        error: code,
        updated_at: now.toISOString(),
      });
      await logReminderEvent(db, {
        accountId: row.account_id,
        appointmentId: row.appointment_id,
        eventType: "reminder_failed",
        payload: {
          offset_minutes: row.offset_minutes ?? 0,
          attempts: nextAttempts,
          code,
        },
      });
      counters.failed += 1;
      console.error(
        "[scheduling] reminder permanently failed:",
        JSON.stringify({
          accountId: row.account_id,
          appointmentId: row.appointment_id,
          reminderId: row.id,
          attempts: nextAttempts,
          code,
        }),
      );
    } else {
      const retryAt = new Date(
        now.getTime() + reminderRetryDelayMs(nextAttempts),
      ).toISOString();
      await updateReminderRow(db, row as Pick<AppointmentReminder, "id" | "account_id">, {
        status: "pending",
        run_at: retryAt,
        error: code,
        updated_at: now.toISOString(),
      });
      console.error(
        "[scheduling] reminder send failed (will retry):",
        JSON.stringify({
          accountId: row.account_id,
          appointmentId: row.appointment_id,
          reminderId: row.id,
          attempts: nextAttempts,
          code,
        }),
      );
      counters.retried += 1;
    }
  }

  return counters;
}

// ------------------------------------------------------------
// Stale holds expiry for the cron (all accounts, bounded batch)
// ------------------------------------------------------------

export interface HoldExpiryCounters {
  expired_holds: number;
  deposits_expired: number;
}

export async function expireStaleHoldsForCronDetailed(
  db: SupabaseClient,
  options: { now?: Date; limit?: number } = {},
): Promise<HoldExpiryCounters> {
  const now = options.now ?? new Date();
  const limit = Math.max(1, options.limit ?? 200);
  const nowIso = now.toISOString();
  const { data, error } = await db
    .from("appointments")
    .select("id, account_id, status")
    .in("status", ["held", "pending_payment"])
    .lte("hold_expires_at", nowIso)
    .limit(limit);
  if (error) {
    console.error(
      "[scheduling] due holds lookup failed:",
      JSON.stringify({ code: error.code }),
    );
    return { expired_holds: 0, deposits_expired: 0 };
  }
  const rows = (Array.isArray(data) ? data : []) as Array<{
    id?: unknown;
    account_id?: unknown;
    status?: unknown;
  }>;
  const dueIds = rows
    .map((row) => (typeof row.id === "string" ? row.id : null))
    .filter((id): id is string => id !== null);
  const accountIds = [
    ...new Set(
      rows
        .map((row) => (typeof row.account_id === "string" ? row.account_id : null))
        .filter((id): id is string => id !== null),
    ),
  ];
  const depositDueByAccount = new Map<string, number>();
  for (const row of rows) {
    if (
      typeof row.account_id === "string" &&
      row.status === "pending_payment"
    ) {
      depositDueByAccount.set(
        row.account_id,
        (depositDueByAccount.get(row.account_id) ?? 0) + 1,
      );
    }
  }
  let expired = 0;
  let depositsExpired = 0;
  for (const accountId of accountIds) {
    const result = await expireStaleHolds(db, { accountId, now });
    if (result.ok) {
      expired += result.expired;
      if (result.expired > 0) {
        depositsExpired += depositDueByAccount.get(accountId) ?? 0;
      }
    } else {
      console.error(
        "[scheduling] expire stale holds failed:",
        JSON.stringify({ accountId, code: result.errorCode }),
      );
    }
  }
  if (dueIds.length > 0) {
    const { error: reminderError } = await db
      .from("appointment_reminders")
      .update({ status: "cancelled", updated_at: nowIso })
      .in("appointment_id", dueIds)
      .in("status", ["pending", "sending"]);
    if (reminderError) {
      console.error(
        "[scheduling] cancel expired hold reminders failed:",
        JSON.stringify({ code: reminderError.code }),
      );
    }
  }
  return { expired_holds: expired, deposits_expired: depositsExpired };
}

export async function expireStaleHoldsForCron(
  db: SupabaseClient,
  options: { now?: Date; limit?: number } = {},
): Promise<number> {
  const counters = await expireStaleHoldsForCronDetailed(db, options);
  return counters.expired_holds;
}

export type { AppointmentReminder };
