// ============================================================
// scheduling/notifications.ts — deterministic customer-facing
// messages for WhatsApp confirmations (book/reschedule/cancel).
//
// Copy is fixed Spanish (Colombia-first, same precedent as M4
// collections). Notes and cancellation reasons are NEVER included
// in customer messages, model results, or logs (PHI minimization).
// Sending is best-effort: a Meta failure never reverts a committed
// appointment.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { sendMessageToConversation } from "@/lib/whatsapp/send-message";

import { wallClockParts, weekdayNameEs } from "./time";
import {
  DEFAULT_SCHEDULING_TIMEZONE,
  type AppointmentStatus,
} from "./types";

/** Centavos COP → "$ 50.000" (es-CO, sin decimales). */
export function formatCopFromCents(amountCents: number): string {
  return new Intl.NumberFormat("es-CO", {
    style: "currency",
    currency: "COP",
    maximumFractionDigits: 0,
  }).format(amountCents / 100);
}

/** "2026-12-18 14:30 (viernes)" in the given IANA timezone. */
export function formatAppointmentLocalLabel(
  instantIso: string,
  timeZone: string = DEFAULT_SCHEDULING_TIMEZONE,
): string {
  const instant = new Date(instantIso);
  if (Number.isNaN(instant.getTime())) return instantIso;
  const tz = timeZone || DEFAULT_SCHEDULING_TIMEZONE;
  try {
    const parts = wallClockParts(instant, tz);
    return `${parts.date} ${parts.time} (${weekdayNameEs(parts.weekday)})`;
  } catch {
    return instantIso;
  }
}

export interface AppointmentMessageDetails {
  serviceName: string;
  staffName: string;
  startsAt: string;
  timezone: string;
  priceCents?: number | null;
  depositAmountCents?: number | null;
  policyText?: string | null;
  status?: AppointmentStatus;
  /** Signed self-service portal URL (present only when portal is enabled + configured). */
  portalUrl?: string | null;
}

function appendPortalLink(
  lines: string[],
  portalUrl?: string | null,
): string[] {
  const url = portalUrl?.trim();
  if (url) {
    lines.push(`Gestiona tu cita: ${url}`);
  }
  return lines;
}

function summaryLines(details: AppointmentMessageDetails): string[] {
  const tz = details.timezone || DEFAULT_SCHEDULING_TIMEZONE;
  const local = formatAppointmentLocalLabel(details.startsAt, tz);
  const lines = [
    `Servicio: ${details.serviceName || "Sin especificar"}`,
    `Profesional: ${details.staffName || "Por asignar"}`,
    `Fecha y hora: ${local} (${tz})`,
  ];
  if (details.priceCents !== null && details.priceCents !== undefined) {
    lines.push(`Valor: ${formatCopFromCents(details.priceCents)}`);
  }
  const policy = details.policyText?.trim();
  if (policy) lines.push(`Política: ${policy}`);
  return lines;
}

export function buildBookingConfirmationMessage(
  details: AppointmentMessageDetails,
): string {
  const pending = details.status === "pending_payment";
  const header = pending
    ? "⏳ Tu cita quedó reservada pendiente de pago."
    : "✅ Tu cita quedó confirmada.";
  const lines = [header, ...summaryLines(details)];
  if (
    pending &&
    details.depositAmountCents !== null &&
    details.depositAmountCents !== undefined
  ) {
    lines.push(`Abono: ${formatCopFromCents(details.depositAmountCents)}`);
  }
  if (pending) {
    lines.push("Para confirmar tu cita paga el abono.");
  }
  appendPortalLink(lines, details.portalUrl);
  return lines.join("\n");
}

export function buildRescheduleConfirmationMessage(
  details: AppointmentMessageDetails & { previousStartsAt?: string | null },
): string {
  const lines = ["🔄 Tu cita fue reagendada.", ...summaryLines(details)];
  if (details.previousStartsAt) {
    const previous = formatAppointmentLocalLabel(
      details.previousStartsAt,
      details.timezone || DEFAULT_SCHEDULING_TIMEZONE,
    );
    lines.push(`Horario anterior: ${previous}`);
  }
  appendPortalLink(lines, details.portalUrl);
  return lines.join("\n");
}

export function buildCancelConfirmationMessage(
  details: AppointmentMessageDetails,
): string {
  return ["❌ Tu cita fue cancelada.", ...summaryLines(details)].join("\n");
}

export interface SendSchedulingMessageArgs {
  db: SupabaseClient;
  accountId: string;
  conversationId: string;
  /** Null/omitted for system-sent messages (reminders, portal actions). */
  senderUserId?: string | null;
  text: string;
  /**
   * Transactional scheduling confirmations bypass the monthly
   * conversation over-limit send block by default. AI scheduling tool
   * confirmations pass `false` so the core gate still applies to tools.
   */
  bypassConversationQuota?: boolean;
}

/**
 * Send one canonical scheduling message to the conversation.
 * Best-effort: logs only ids + error code (never message text/PHI)
 * and returns false on failure.
 */
export async function sendSchedulingMessage(
  args: SendSchedulingMessageArgs,
): Promise<boolean> {
  if (!args.conversationId?.trim()) return false;
  try {
    await sendMessageToConversation(args.db, args.accountId, {
      conversationId: args.conversationId,
      messageType: "text",
      contentText: args.text,
      senderId: args.senderUserId ?? null,
      bypassConversationQuota: args.bypassConversationQuota !== false,
    });
    return true;
  } catch (err) {
    const code =
      typeof (err as { code?: unknown })?.code === "string"
        ? (err as { code: string }).code
        : "send_failed";
    console.error(
      "[scheduling] confirmation send failed:",
      JSON.stringify({
        accountId: args.accountId,
        conversationId: args.conversationId,
        code,
      }),
    );
    return false;
  }
}
