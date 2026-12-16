/**
 * scheduleCollectionReminders — recordatorios de cobranza M4 (T3B.5).
 *
 * Programa, para un deal con fecha de vencimiento, la secuencia de la
 * Ley 2300 de 2023:
 *   - pre_due     día -2  (recordatorio antes del vencimiento)
 *   - post_due_1  día +1  (seguimiento post-vencimiento)
 *   - post_due_3  día +3  (seguimiento post-vencimiento)
 *
 * Cada instante pasa por `nextLegalSlot` (./schedule): nada se programa
 * fuera de la ventana legal lun-vie 07:00-19:00 / sáb 08:00-15:00
 * America/Bogota. Copy cálido, sin lenguaje de cobro jurídico.
 *
 * MECANISMO DE SCHEDULING (por qué automations y no flows):
 * el engine de flows NO tiene ejecución diferida (su cron solo barre
 * runs vencidos por timeout). El mecanismo "run at" existente del
 * repo es `automation_pending_executions.run_at`: el cron
 * /api/automations/cron drena las filas `status='pending'` vencidas y
 * las reanuda con `resumePendingExecution` → `executeStepsFrom` desde
 * `next_step_position`. Por eso cada recordatorio se materializa como:
 *
 *   1 automation (trigger_type 'time_based', is_active)
 *     └─ 1 step send_message (position 0, texto ya interpolado)
 *   1 pending_execution (run_at = slot legal, next_step_position 0)
 *
 * UNA automation por recordatorio (y no una con 3 steps) porque
 * `executeStepsFrom` corre TODOS los steps desde la posición de
 * reanudación hasta el final del scope: tres pendings sobre una misma
 * automation de 3 steps enviarían los 3 mensajes en el primer drenaje.
 *
 * 'time_based' nunca es despachado por webhooks ni tag-events (el cron
 * de automations solo drena pending executions), así que estas
 * automations solo se ejecutan en su run_at — no hay doble disparo.
 *
 * STOP SI DEAL WON (Fase 1): se verifica al programar (deal won/lost →
 * no se crea nada). El engine de automations no tiene condición de
 * deal-status, así que un deal ganado ENTRE la programación y el
 * drenaje igual enviaría el mensaje; cerrarlo en runtime (guard en el
 * step o cancelación al mudar el deal) es trabajo futuro. La guarda de
 * runtime equivalente sí existe en la plantilla de flow
 * `collections_reminder` (condition var deal_status equals won → end).
 *
 * Best-effort: NUNCA lanza. Cada fallo queda en `skipped` con su
 * razón; los slots ya vencidos no se programan (un recordatorio
 * atrasado carece de sentido). Idempotencia por deal: si ya existen
 * automations de cobranza ancladas al deal (trigger_config->>deal_id),
 * no se duplican.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import { isUniqueViolation } from "@/lib/contacts/dedupe";
import { getT } from "@/lib/i18n/translate";
import { resolveLocale } from "@/i18n/locale";
import { paymentLinkUrl } from "@/lib/wompi/client";

import {
  expireOverduePaymentLinks,
  isPaymentLinkExpired,
  isPaymentLinkOpen,
  type PaymentLinkLifecycleRow,
} from "./lifecycle";
import {
  COLLECTIONS_TIMEZONE,
  addDaysInTimeZone,
  atHourInTimeZone,
  dateFromTimeZoneParts,
  isWithinLegalWindow,
  nextLegalSlot,
} from "./schedule";

const t = getT("Collections.reminders");

export type ReminderKind = "pre_due" | "post_due_1" | "post_due_3";

/** Secuencia del brief de M4: día -2, +1 y +3 del vencimiento. */
export const REMINDER_OFFSETS = [
  { kind: "pre_due", days: -2 },
  { kind: "post_due_1", days: 1 },
  { kind: "post_due_3", days: 3 },
] as const;

/** Hora preferida de envío: 09:00 de Bogotá (dentro de toda ventana). */
export const REMINDER_PREFERRED_HOUR = 9;

export type SkipReason =
  | "invalid_due_date"
  | "no_due_date"
  | "no_open_link"
  | "deal_not_found"
  | "deal_won"
  | "deal_lost"
  | "no_contact"
  | "no_owner"
  | "idempotency_check_failed"
  | "already_scheduled"
  | "slot_in_past"
  | "outside_legal_window"
  | "automation_insert_failed"
  | "step_insert_failed"
  | "pending_insert_failed"
  | "internal_error";

export interface ScheduledReminder {
  kind: ReminderKind;
  /** Instante ya ajustado a la ventana legal. */
  runAt: Date;
  automationId: string;
  pendingId: string;
}

export interface SkippedReminder {
  kind?: ReminderKind;
  reason: SkipReason;
}

export interface ScheduleCollectionRemindersResult {
  scheduled: ScheduledReminder[];
  skipped: SkippedReminder[];
}

export interface ScheduleCollectionRemindersInput {
  /** Cliente service-role (o fake-db en tests): el patrón del engine. */
  db: SupabaseClient;
  accountId: string;
  dealId: string;
  dueDate: Date | string;
  /** Seam de tests / clock injection. Default: ahora. */
  now?: Date;
}

interface DealRow {
  id: string;
  user_id: string | null;
  contact_id: string | null;
  conversation_id: string | null;
  title: string;
  status: string | null;
}

/**
 * Slot legal para el recordatorio a `days` días del vencimiento:
 * corre la fecha calendario en Bogotá (no en UTC), fija las 09:00 y
 * ajusta a la ventana legal con nextLegalSlot.
 */
export function reminderSlot(dueDate: Date, days: number): Date {
  const target = atHourInTimeZone(
    addDaysInTimeZone(dueDate, days),
    REMINDER_PREFERRED_HOUR,
  );
  return nextLegalSlot(target, REMINDER_PREFERRED_HOUR);
}

/** Versión pura (sin DB): slots futuros de la secuencia completa. */
export function computeReminderSlots(
  dueDate: Date,
  now: Date = new Date(),
): Array<{ kind: ReminderKind; runAt: Date }> {
  return REMINDER_OFFSETS.flatMap(({ kind, days }) => {
    const runAt = reminderSlot(dueDate, days);
    return runAt.getTime() > now.getTime() ? [{ kind, runAt }] : [];
  });
}

/** Etiqueta de fecha del copy, en la zona legal y el locale del build. */
function formatDueDate(due: Date): string {
  const locale = resolveLocale(process.env.NEXT_PUBLIC_APP_LOCALE);
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeZone: COLLECTIONS_TIMEZONE,
  }).format(due);
}

/** Formato DATE de Postgres (`deals.expected_close_date`): 'YYYY-MM-DD'. */
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Normaliza el vencimiento a un instant utilizable.
 *
 * FIX 4 — las fechas date-only NO pasan por `new Date(string)`: el
 * parser ISO de JS las interpreta como medianoche UTC, que en Bogotá
 * (UTC-5) es las 19:00 del día ANTERIOR — todos los recordatorios
 * caerían un día antes y el copy mostraría la fecha equivocada. Se
 * construyen como el mediodía de PARED en la zona legal (a las 12:00
 * ningún offset razonable cambia el día calendario). Los ISO con hora
 * (y los Date) conservan su instant exacto. Inválido → null.
 */
export function normalizeDueDate(input: Date | string): Date | null {
  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? null : input;
  }
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  const dateOnly = DATE_ONLY_RE.exec(trimmed);
  if (dateOnly) {
    const [, year, month, day] = dateOnly;
    const parsed = dateFromTimeZoneParts(
      { year: Number(year), month: Number(month), day: Number(day), hour: 12 },
      COLLECTIONS_TIMEZONE,
    );
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const parsedIso = new Date(trimmed);
  return Number.isNaN(parsedIso.getTime()) ? null : parsedIso;
}

export async function scheduleCollectionReminders(
  input: ScheduleCollectionRemindersInput,
): Promise<ScheduleCollectionRemindersResult> {
  const scheduled: ScheduledReminder[] = [];
  const skipped: SkippedReminder[] = [];
  // FIX 3: automation en construcción dentro del loop. Si un throw
  // inesperado corta la iteración a mitad, el catch externo la borra —
  // nunca quedan automations huérfanas (steps sin pending = mensajes
  // que no se envían pero ensucian la UI y la tabla).
  let inFlightAutomation: { id: string; reused: boolean } | null = null;
  try {
    const { db, accountId, dealId } = input;
    // FIX 4: nunca `new Date(string)` crudo — date-only se ancla al día
    // de pared en Bogotá (ver normalizeDueDate).
    const due = normalizeDueDate(input.dueDate);
    if (!due) {
      return { scheduled, skipped: [{ reason: "invalid_due_date" }] };
    }
    const now = input.now ?? new Date();

    // 1) Deal + tenancy explícita (service-role bypasses RLS: el filtro
    //    account_id ES el cinturón, patrón payment-links/route.ts).
    const { data: dealData, error: dealErr } = await db
      .from("deals")
      .select("id, user_id, contact_id, conversation_id, title, status")
      .eq("id", dealId)
      .eq("account_id", accountId)
      .maybeSingle();
    if (dealErr || !dealData) {
      return { scheduled, skipped: [{ reason: "deal_not_found" }] };
    }
    const deal = dealData as DealRow;

    // 2) Stop si deal won. Lost también: cobrar un deal perdido sería
    //    cobranza indebida (el brief solo pide won; lost se documenta
    //    como decisión).
    if (deal.status === "won") {
      return { scheduled, skipped: [{ reason: "deal_won" }] };
    }
    if (deal.status === "lost") {
      return { scheduled, skipped: [{ reason: "deal_lost" }] };
    }
    // send_message del engine exige contacto (y resuelve conversación
    // por contacto); sin contacto no hay a quién escribirle.
    if (!deal.contact_id) {
      return { scheduled, skipped: [{ reason: "no_contact" }] };
    }
    if (!deal.user_id) {
      return { scheduled, skipped: [{ reason: "no_owner" }] };
    }

    // 3) Idempotencia (FIX 3, pending-aware): SOLO bloquean los
    //    recordatorios realmente en cola. Automations del deal sin
    //    pendings 'pending' (escritura parcial cuyo cleanup falló,
    //    cancelación previa por won/lost, drenaje completado) son
    //    re-programables — un early-return ciego a las automations
    //    dejaba el deal lockeado sin recordatorios activos.
    const { data: existing, error: existingErr } = await db
      .from("automations")
      .select("id, trigger_config")
      .eq("account_id", accountId)
      .filter("trigger_config->>deal_id", "eq", dealId)
      .limit(100);
    if (existingErr) {
      // Ante la duda, NO programar: duplicar recordatorios de cobranza
      // es peor (ilegal-adjunto) que no enviarlos.
      return { scheduled, skipped: [{ reason: "idempotency_check_failed" }] };
    }
    // Reutilizamos la automation existente por (deal, reminder): el
    // unique parcial de 069 cubre también las canceladas/desactivadas,
    // así que un re-schedule (cambio de fecha o link reabierto) debe
    // reactivarla en vez de insertar una nueva (que daría 23505).
    const existingByKind = new Map<ReminderKind, string>();
    if (existing && existing.length > 0) {
      const existingIds = existing.map((a) => (a as { id: string }).id);
      for (const row of existing as Array<{
        id: string;
        trigger_config?: Record<string, unknown> | null;
      }>) {
        const kind = row.trigger_config?.reminder;
        if (
          (kind === "pre_due" || kind === "post_due_1" || kind === "post_due_3") &&
          !existingByKind.has(kind)
        ) {
          existingByKind.set(kind, row.id);
        }
      }
      const { data: queued, error: queuedErr } = await db
        .from("automation_pending_executions")
        .select("id")
        .eq("account_id", accountId)
        .in("automation_id", existingIds)
        .eq("status", "pending")
        .limit(1);
      if (queuedErr) {
        return { scheduled, skipped: [{ reason: "idempotency_check_failed" }] };
      }
      if (queued && queued.length > 0) {
        return { scheduled, skipped: [{ reason: "already_scheduled" }] };
      }
    }

    // 4) Payment link abierto más reciente del deal (ledger M4). La
    //    lookup es best-effort: si falla o no hay, se usa el copy con
    //    instrucciones (el cliente responde y el agente resuelve). Un
    //    link open con expires_at vencido no se usa y se marca expired.
    let paymentUrl: string | null = null;
    const { data: linkData } = await db
      .from("payment_links")
      .select("id, gateway_link_id, status, expires_at")
      .eq("account_id", accountId)
      .eq("deal_id", dealId)
      .eq("status", "open")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (linkData) {
      const linkRow = linkData as {
        gateway_link_id: string;
        status?: string | null;
        expires_at?: string | null;
      };
      if (isPaymentLinkExpired(linkRow, now)) {
        await expireOverduePaymentLinks(
          db,
          accountId,
          [linkData as PaymentLinkLifecycleRow],
          now,
        );
      } else {
        paymentUrl = paymentLinkUrl(linkRow.gateway_link_id);
      }
    }

    const dueLabel = formatDueDate(due);

    // FIX 3: limpieza de la escritura parcial. Si step o pending fallan
    // tras crear la automation, se borra lo creado en ESTA llamada
    // (steps por FK cascade en la DB real; en fake-db se borran
    // explícitamente). Best-effort: si el cleanup también falla, la
    // idempotencia pending-aware igual permite reprogramar.
    const cleanupOrphan = async (
      automationId: string,
      reused: boolean,
    ): Promise<void> => {
      try {
        await db.from("automation_steps").delete().eq("automation_id", automationId);
        if (reused) {
          // La automation ya existía (histórico/logs): no la borramos,
          // la dejamos inactiva para que no quede huérfana activa.
          await db
            .from("automations")
            .update({ is_active: false })
            .eq("id", automationId)
            .eq("account_id", accountId);
        } else {
          await db
            .from("automations")
            .delete()
            .eq("id", automationId)
            .eq("account_id", accountId);
        }
      } catch (cleanupErr) {
        console.error(
          "[collections] orphan automation cleanup failed:",
          cleanupErr,
        );
      }
    };

    // 5) Un trío automation + step + pending_execution por recordatorio.
    for (const { kind, days } of REMINDER_OFFSETS) {
      const runAt = reminderSlot(due, days);
      if (runAt.getTime() <= now.getTime()) {
        skipped.push({ kind, reason: "slot_in_past" });
        continue;
      }
      // Cinturón de seguridad de la invariante legal: nextLegalSlot ya
      // lo garantiza; si algún refactor lo rompiera, NO se programa.
      if (!isWithinLegalWindow(runAt)) {
        skipped.push({ kind, reason: "outside_legal_window" });
        continue;
      }

      const text = t(`messages.${kind}.${paymentUrl ? "link" : "noLink"}`, {
        title: deal.title,
        due: dueLabel,
        url: paymentUrl ?? "",
      });

      const automationPayload = {
        user_id: deal.user_id,
        name: t(`names.${kind}`, { title: deal.title }),
        description: t("description"),
        // 'time_based' nunca lo despachan webhook/tag-events (y desde
        // I2c FIX 1 tampoco el engine route): la única vía de
        // ejecución es el drenaje del cron por run_at.
        trigger_type: "time_based",
        trigger_config: {
          // Marker del unique index parcial (069): sin él la
          // idempotencia a nivel DB no cubre estas filas.
          source: "collections_reminder",
          deal_id: dealId,
          reminder: kind,
          // schedule presente para satisfacer validateTriggerForActivation
          // si alguien edita la automation desde la UI.
          schedule: runAt.toISOString(),
          timezone: COLLECTIONS_TIMEZONE,
        },
        is_active: true,
      };
      const existingId = existingByKind.get(kind);
      let automationId: string;
      let reused = false;
      if (existingId) {
        const { data: updatedAuto, error: updErr } = await db
          .from("automations")
          .update(automationPayload)
          .eq("id", existingId)
          .eq("account_id", accountId)
          .select("id")
          .maybeSingle();
        if (updErr || !updatedAuto) {
          skipped.push({ kind, reason: "automation_insert_failed" });
          continue;
        }
        automationId = existingId;
        reused = true;
        // Reemplazar los steps de la automation reactivada.
        await db
          .from("automation_steps")
          .delete()
          .eq("automation_id", automationId);
      } else {
        const { data: autoRow, error: autoErr } = await db
          .from("automations")
          .insert({
            account_id: accountId,
            ...automationPayload,
          })
          .select("id")
          .maybeSingle();
        if (autoErr || !autoRow) {
          // I2c FIX 2: 23505 = otro scheduler concurrente ya ganó la
          // carrera (unique partial index de 069). No duplicar: el winner
          // tiene la secuencia completa — informar already_scheduled.
          if (isUniqueViolation(autoErr)) {
            return {
              scheduled,
              skipped: [...skipped, { reason: "already_scheduled" }],
            };
          }
          skipped.push({ kind, reason: "automation_insert_failed" });
          continue;
        }
        automationId = (autoRow as { id: string }).id;
      }
      inFlightAutomation = { id: automationId, reused };

      const { error: stepErr } = await db.from("automation_steps").insert({
        automation_id: automationId,
        parent_step_id: null,
        branch: null,
        step_type: "send_message",
        step_config: { text },
        position: 0,
      });
      if (stepErr) {
        // FIX 3: la automation sin step nunca enviaría nada — huérfana.
        await cleanupOrphan(automationId, reused);
        inFlightAutomation = null;
        skipped.push({ kind, reason: "step_insert_failed" });
        continue;
      }

      const { data: pendRow, error: pendErr } = await db
        .from("automation_pending_executions")
        .insert({
          automation_id: automationId,
          account_id: accountId,
          user_id: deal.user_id,
          contact_id: deal.contact_id,
          // Sin log: resumePendingExecution/finalizeLog no-op con null;
          // el audit trail del envío queda en messages vía engineSendText.
          log_id: null,
          parent_step_id: null,
          branch: null,
          parked_step_id: null,
          // next_step_position 0 + parked null → resumePendingExecution
          // corre el scope raíz desde el inicio (resolveResumePoint).
          next_step_position: 0,
          context: {
            ...(deal.conversation_id
              ? { conversation_id: deal.conversation_id }
              : {}),
            vars: {
              deal_id: dealId,
              deal_title: deal.title,
              due_date: due.toISOString(),
              ...(paymentUrl ? { payment_url: paymentUrl } : {}),
            },
          },
          run_at: runAt.toISOString(),
          status: "pending",
        })
        .select("id")
        .maybeSingle();
      if (pendErr || !pendRow) {
        // FIX 3: automation + step sin pending = nada los ejecuta jamás.
        await cleanupOrphan(automationId, reused);
        inFlightAutomation = null;
        skipped.push({ kind, reason: "pending_insert_failed" });
        continue;
      }

      scheduled.push({
        kind,
        runAt,
        automationId,
        pendingId: (pendRow as { id: string }).id,
      });
      inFlightAutomation = null;
    }

    return { scheduled, skipped };
  } catch (err) {
    // Best-effort: nunca lanza hacia el caller (patrón fire-and-forget
    // de runAutomationsForTrigger).
    console.error("[collections] scheduleCollectionReminders failed:", err);
    // FIX 3: si el throw sorprendió a mitad de una iteración, borrar la
    // automation en vuelo (los scheduled previos son tríos completos y
    // se conservan — no son huérfanos).
    if (inFlightAutomation !== null) {
      const orphan = inFlightAutomation as { id: string; reused: boolean };
      try {
        await input.db.from("automation_steps").delete().eq("automation_id", orphan.id);
        if (orphan.reused) {
          await input.db
            .from("automations")
            .update({ is_active: false })
            .eq("id", orphan.id)
            .eq("account_id", input.accountId);
        } else {
          await input.db
            .from("automations")
            .delete()
            .eq("id", orphan.id)
            .eq("account_id", input.accountId);
        }
      } catch (cleanupErr) {
        console.error("[collections] orphan cleanup (catch) failed:", cleanupErr);
      }
    }
    return { scheduled, skipped: [...skipped, { reason: "internal_error" }] };
  }
}

// ------------------------------------------------------------
// Cancelación (FIX 2: deal won/lost/deleted post-programación)
// ------------------------------------------------------------

/** Por qué se cancelan los recordatorios de un deal. */
export type CancelReason =
  | "deal_won"
  | "deal_lost"
  | "deal_deleted"
  | "deal_rescheduled"
  | "link_cancelled";

export interface CancelCollectionRemindersInput {
  db: SupabaseClient;
  accountId: string;
  dealId: string;
  reason: CancelReason;
  /** Seam de tests / clock injection. Default: ahora. */
  now?: Date;
}

export interface CancelCollectionRemindersResult {
  canceledAutomations: number;
  canceledPendings: number;
  /** True si algún paso falló (best-effort: nunca lanza). */
  failed?: boolean;
}

/**
 * Cancela los recordatorios de cobranza programados para un deal.
 *
 * MECANISMO (por qué 'expired' y no 'canceled'): la CHECK de
 * `automation_pending_executions` (006, reescrita en 045) solo admite
 * pending|running|done|failed|awaiting_reply|expired|superseded —
 * 'canceled' violaría la constraint en producción. 'expired' es el
 * status de cancelación EXISTENTE del engine: resumePendingExecution
 * marca así los pendings de una automation pausada. El drain del cron
 * filtra `status='pending'`, así que una fila 'expired' jamás se drena.
 *
 * Dos cinturones:
 *   1. pendings 'pending' del deal → 'expired' (el cron no los ve).
 *   2. automations → is_active=false + razón en trigger_config. Si una
 *      fila igual llegara al drain, resumePendingExecution rechaza
 *      automations inactivas (las marca 'expired' con log) — el mismo
 *      patrón de pausa del engine.
 *
 * Solo toca filas del deal (trigger_config->>deal_id) y solo pendings
 * 'pending' — el histórico done/failed/expired queda intacto. Nunca
 * lanza: los callers (webhook de reconciliación, ruta de cancelación)
 * son best-effort y una caída acá no puede romper ni el cobro ni la
 * transición del deal.
 */
export async function cancelCollectionReminders(
  input: CancelCollectionRemindersInput,
): Promise<CancelCollectionRemindersResult> {
  const { db, accountId, dealId, reason } = input;
  const now = input.now ?? new Date();
  try {
    const { data: autos, error: autosErr } = await db
      .from("automations")
      .select("id, trigger_config")
      .eq("account_id", accountId)
      .filter("trigger_config->>deal_id", "eq", dealId);
    if (autosErr) {
      console.error("[collections] cancel: automation lookup failed:", autosErr);
      return { canceledAutomations: 0, canceledPendings: 0, failed: true };
    }
    if (!autos || autos.length === 0) {
      return { canceledAutomations: 0, canceledPendings: 0 };
    }

    const ids = autos.map((a) => (a as { id: string }).id);

    // 1) Expirar las filas en cola (el drain del cron solo lee 'pending').
    const { data: expiredRows, error: expErr } = await db
      .from("automation_pending_executions")
      .update({ status: "expired" })
      .eq("account_id", accountId)
      .in("automation_id", ids)
      .eq("status", "pending")
      .select("id");
    if (expErr) {
      console.error("[collections] cancel: pending expire failed:", expErr);
    }

    // 2) Desactivar las automations y dejar la razón auditada en
    //    trigger_config (preservando deal_id/schedule/timezone).
    for (const auto of autos) {
      const row = auto as { id: string; trigger_config: Record<string, unknown> | null };
      const { error: deactErr } = await db
        .from("automations")
        .update({
          is_active: false,
          trigger_config: {
            ...(row.trigger_config ?? {}),
            canceled: reason,
            canceled_at: now.toISOString(),
          },
        })
        .eq("id", row.id)
        .eq("account_id", accountId);
      if (deactErr) {
        console.error("[collections] cancel: deactivate failed:", deactErr);
      }
    }

    return {
      canceledAutomations: ids.length,
      canceledPendings: expErr ? 0 : ((expiredRows as unknown[] | null)?.length ?? 0),
      ...(expErr ? { failed: true } : {}),
    };
  } catch (err) {
    console.error("[collections] cancelCollectionReminders failed:", err);
    return { canceledAutomations: 0, canceledPendings: 0, failed: true };
  }
}

// ------------------------------------------------------------
// Re-programación al cambiar la fecha del deal
// ------------------------------------------------------------

export interface RescheduleCollectionRemindersInput {
  db: SupabaseClient;
  accountId: string;
  dealId: string;
  /** Seam de tests / clock injection. Default: ahora. */
  now?: Date;
}

export interface RescheduleCollectionRemindersResult {
  /** Resultado de cancelar la secuencia anterior. */
  canceledAutomations: number;
  canceledPendings: number;
  /** Resultado del re-schedule (vacío si no aplicaba). */
  scheduled: ScheduledReminder[];
  skipped: SkippedReminder[];
  /** True si se programó al menos un recordatorio nuevo. */
  rescheduled: boolean;
  /** True si algún paso falló (best-effort: nunca lanza). */
  failed?: boolean;
}

interface RescheduleDealRow {
  id: string;
  status: string | null;
  expected_close_date: string | null;
}

interface RescheduleLinkRow {
  id: string;
  status: string | null;
  expires_at: string | null;
  created_at?: string | null;
}

/**
 * Re-programa los recordatorios de cobranza de un deal cuando cambia su
 * `expected_close_date` (o al reabrir/actualizar el deal).
 *
 * 1. Cancela la secuencia previa (pendings → expired, automations
 *    inactivas con razón `deal_rescheduled`). Si no había nada, no-op.
 * 2. Si el deal NO está abierto (won/lost/inexistente) → no programa.
 * 3. Si no tiene `expected_close_date` → no programa.
 * 4. Si no hay un payment link `open` vigente (no vencido) → no programa.
 * 5. Reutiliza las automations existentes del deal (unique de 069) y
 *    crea los nuevos pendings en la ventana legal (incluye festivos).
 *
 * Best-effort puro: NUNCA lanza. Devuelve `failed: true` ante errores
 * inesperados para que la ruta responda ok:false sin romper el guardado
 * del deal.
 */
export async function rescheduleCollectionRemindersForDeal(
  input: RescheduleCollectionRemindersInput,
): Promise<RescheduleCollectionRemindersResult> {
  const { db, accountId, dealId } = input;
  const now = input.now ?? new Date();
  const canceled = await cancelCollectionReminders({
    db,
    accountId,
    dealId,
    reason: "deal_rescheduled",
    now,
  });
  const base = {
    canceledAutomations: canceled.canceledAutomations,
    canceledPendings: canceled.canceledPendings,
  };
  try {
    const { data: dealData, error: dealErr } = await db
      .from("deals")
      .select("id, status, expected_close_date")
      .eq("id", dealId)
      .eq("account_id", accountId)
      .maybeSingle();
    if (dealErr || !dealData) {
      return {
        ...base,
        scheduled: [],
        skipped: [{ reason: "deal_not_found" }],
        rescheduled: false,
        ...(canceled.failed ? { failed: true } : {}),
      };
    }
    const deal = dealData as RescheduleDealRow;
    if (deal.status === "won") {
      return {
        ...base,
        scheduled: [],
        skipped: [{ reason: "deal_won" }],
        rescheduled: false,
        ...(canceled.failed ? { failed: true } : {}),
      };
    }
    if (deal.status === "lost") {
      return {
        ...base,
        scheduled: [],
        skipped: [{ reason: "deal_lost" }],
        rescheduled: false,
        ...(canceled.failed ? { failed: true } : {}),
      };
    }
    if (!deal.expected_close_date) {
      return {
        ...base,
        scheduled: [],
        skipped: [{ reason: "no_due_date" }],
        rescheduled: false,
        ...(canceled.failed ? { failed: true } : {}),
      };
    }

    // Link abierto más reciente del deal. Si está vencido, marcarlo
    // expired (best-effort) y no programar.
    const { data: linkData, error: linkErr } = await db
      .from("payment_links")
      .select("id, status, expires_at, created_at")
      .eq("account_id", accountId)
      .eq("deal_id", dealId)
      .eq("status", "open")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (linkErr) {
      return {
        ...base,
        scheduled: [],
        skipped: [{ reason: "idempotency_check_failed" }],
        rescheduled: false,
        ...(canceled.failed ? { failed: true } : {}),
      };
    }
    if (!linkData) {
      return {
        ...base,
        scheduled: [],
        skipped: [{ reason: "no_open_link" }],
        rescheduled: false,
        ...(canceled.failed ? { failed: true } : {}),
      };
    }
    const link = linkData as RescheduleLinkRow;
    if (!isPaymentLinkOpen(link, now)) {
      if (isPaymentLinkExpired(link, now)) {
        await expireOverduePaymentLinks(db, accountId, [link], now);
      }
      return {
        ...base,
        scheduled: [],
        skipped: [{ reason: "no_open_link" }],
        rescheduled: false,
        ...(canceled.failed ? { failed: true } : {}),
      };
    }

    const sched = await scheduleCollectionReminders({
      db,
      accountId,
      dealId,
      dueDate: deal.expected_close_date,
      now,
    });
    return {
      ...base,
      scheduled: sched.scheduled,
      skipped: sched.skipped,
      rescheduled: sched.scheduled.length > 0,
      ...(canceled.failed ? { failed: true } : {}),
    };
  } catch (err) {
    console.error("[collections] rescheduleCollectionRemindersForDeal failed:", err);
    return {
      ...base,
      scheduled: [],
      skipped: [{ reason: "internal_error" }],
      rescheduled: false,
      failed: true,
    };
  }
}
