// ============================================================
// scheduling/deposits.ts — Wompi BYOA deposits for appointments
// (S6, fail-closed).
//
// - Pure deposit rule: fixed COP cents or percent of service price
//   (floor). The DB RPC also snapshots the amount; this helper is the
//   app-side source for validation/gating and tool copy.
// - Gate: scheduling_deposits_enabled + collections module +
//   connected Wompi BYOA account (private key). Any error → false.
// - Payment link: wraps createCollectionLink with a deterministic
//   request id per appointment and links payment_links.appointment_id;
//   failures expire the pending appointment and free the slot.
// - Reconciliation: confirms pending_payment → confirmed when Wompi
//   approves the deposit; late payments on expired/cancelled
//   appointments log a greppable CRITICAL marker and alert the owner
//   without reactivating or refunding anything.
//
// Server-only: imports billing/collections/Wompi/WhatsApp helpers.
// Never import from client components.
// ============================================================

import { createHash } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import { hasModule } from "@/lib/billing/subscription";
import type { FeatureFlagChecker } from "@/lib/feature-flags/server";
import { incrementUsage } from "@/lib/billing/usage";
import {
  createCollectionLink,
  type CreateCollectionLinkArgs,
  type CreateCollectionLinkResult,
} from "@/lib/collections/payment-links";
import { getT } from "@/lib/i18n/translate";
import { getWompiConfig, type WompiConfigView } from "@/lib/wompi/byoa-config";

import { schedulingDepositsEnabled } from "./gate";
import {
  buildBookingConfirmationMessage,
  formatCopFromCents,
  sendSchedulingMessage,
} from "./notifications";
import { buildPortalUrlForAppointment } from "./portal-token";
import { scheduleAppointmentReminders } from "./reminders";
import { getSchedulingSettings, resolveSchedulingSettings } from "./settings";
import {
  DEFAULT_SCHEDULING_TIMEZONE,
  type AppointmentStatus,
  type DepositType,
  type SchedulingSettings,
} from "./types";

type Db = SupabaseClient;

const t = getT("Scheduling.notifications");

// ------------------------------------------------------------
// Pure deposit rule
// ------------------------------------------------------------

export interface DepositRuleInput {
  depositType: DepositType | string | null | undefined;
  depositValue: number | null | undefined;
  priceCents: number | null | undefined;
}

/** Exact deposit amount in COP cents, or null when the rule is invalid. */
export function computeDepositAmountCents(
  input: DepositRuleInput,
): number | null {
  const value = input.depositValue;
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (input.depositType === "fixed") {
    return value > 0 ? value : null;
  }
  if (input.depositType === "percent") {
    if (value < 1 || value > 100) return null;
    const price = input.priceCents;
    if (typeof price !== "number" || !Number.isInteger(price) || price <= 0) {
      return null;
    }
    const amount = Math.floor((price * value) / 100);
    return amount > 0 ? amount : null;
  }
  return null;
}

function uuidFromHash(input: string): string {
  const hash = createHash("sha256").update(input).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

/** Deterministic UUID tying one Wompi link to one appointment. */
export function deriveDepositPaymentLinkRequestId(appointmentId: string): string {
  return uuidFromHash(`scheduling:deposit:link:${appointmentId}`);
}

function deriveDepositEventKey(appointmentId: string, eventType: string): string {
  return uuidFromHash(`scheduling:deposit:event:${eventType}:${appointmentId}`);
}

// ------------------------------------------------------------
// Gate + link creation
// ------------------------------------------------------------

type WompiConnectionView = Pick<WompiConfigView, "status" | "hasPrivateKey">;

export interface DepositDeps {
  isEnabled?: FeatureFlagChecker;
  hasCollectionsModule?: (accountId: string) => Promise<boolean>;
  getWompiConnection?: (accountId: string) => Promise<WompiConnectionView>;
  createLink?: (
    args: CreateCollectionLinkArgs,
  ) => Promise<CreateCollectionLinkResult>;
}

/**
 * True only when deposits flag is on, the account has the collections
 * module and its Wompi BYOA account is connected with a private key.
 * Any error fails CLOSED (false).
 */
export async function isDepositCheckoutAvailable(
  accountId: string,
  deps: DepositDeps = {},
): Promise<boolean> {
  if (!accountId) return false;
  if (
    !(await schedulingDepositsEnabled(
      { accountId },
      deps.isEnabled ? { isEnabled: deps.isEnabled } : {},
    ))
  ) {
    return false;
  }
  const checkCollections =
    deps.hasCollectionsModule ?? ((id: string) => hasModule(id, "collections"));
  const loadWompi = deps.getWompiConnection ?? getWompiConfig;
  let moduleOk = false;
  let wompiOk = false;
  try {
    moduleOk = (await checkCollections(accountId)) === true;
  } catch {
    moduleOk = false;
  }
  if (!moduleOk) return false;
  try {
    const config = await loadWompi(accountId);
    wompiOk = config?.status === "connected" && config.hasPrivateKey === true;
  } catch {
    wompiOk = false;
  }
  return moduleOk && wompiOk;
}

export interface CreateDepositPaymentLinkArgs {
  accountId: string;
  appointmentId: string;
  contactId: string;
  conversationId?: string | null;
  serviceName: string;
  amountCents: number;
  source?: "ai" | "human" | "portal";
  senderUserId?: string | null;
  now?: Date;
  deps?: DepositDeps;
}

export type CreateDepositPaymentLinkResult =
  | { ok: true; linkId: string; url: string; sent: boolean }
  | { ok: false; errorCode: "deposit_unavailable" | "deposit_link_failed" };

/**
 * Creates (or replays) the Wompi BYOA link for an appointment deposit,
 * attaches it to the appointment ledger row and audits
 * `deposit_link_created`. `sendToChat` is enabled so the customer gets
 * the link through the existing collections core.
 */
export async function createDepositPaymentLink(
  db: Db,
  args: CreateDepositPaymentLinkArgs,
): Promise<CreateDepositPaymentLinkResult> {
  const now = args.now ?? new Date();
  const nowIso = now.toISOString();
  const requestId = deriveDepositPaymentLinkRequestId(args.appointmentId);
  const linkName = `Abono: ${args.serviceName.trim() || "cita"}`;
  const createLink = args.deps?.createLink ?? createCollectionLink;

  let result: CreateCollectionLinkResult;
  try {
    result = await createLink({
      db,
      accountId: args.accountId,
      contactId: args.contactId,
      dealId: null,
      appointmentId: args.appointmentId,
      conversationId: args.conversationId ?? null,
      amountCents: args.amountCents,
      name: linkName,
      requestId,
      sendToChat: true,
      senderUserId: args.senderUserId ?? null,
    });
  } catch (err) {
    console.error(
      "[scheduling deposits] createCollectionLink threw:",
      JSON.stringify({
        accountId: args.accountId,
        appointmentId: args.appointmentId,
        code: err instanceof Error ? err.name : "unknown",
      }),
    );
    return { ok: false, errorCode: "deposit_link_failed" };
  }

  if (result.status !== "created" && result.status !== "replayed") {
    console.warn(
      "[scheduling deposits] payment link failed:",
      JSON.stringify({
        accountId: args.accountId,
        appointmentId: args.appointmentId,
        status: result.status,
      }),
    );
    return {
      ok: false,
      errorCode:
        result.status === "not_configured"
          ? "deposit_unavailable"
          : "deposit_link_failed",
    };
  }

  const { data: linked, error: linkError } = await db
    .from("appointments")
    .update({
      deposit_payment_link_id: result.id,
      updated_at: nowIso,
    })
    .eq("account_id", args.accountId)
    .eq("id", args.appointmentId)
    .eq("status", "pending_payment")
    .is("deposit_payment_link_id", null)
    .select("id")
    .maybeSingle();
  if (linkError) {
    // The payment_links row already carries appointment_id, so webhook
    // reconciliation still works even if this denormalized link id
    // failed to persist. Log ids only and keep the booking pending.
    console.error(
      "[scheduling deposits] attach payment link failed:",
      JSON.stringify({
        accountId: args.accountId,
        appointmentId: args.appointmentId,
        linkId: result.id,
        code: linkError.code ?? "db_error",
      }),
    );
  } else if (linked) {
    const actorType =
      args.source === "ai"
        ? "ai"
        : args.source === "portal"
          ? "portal"
          : "user";
    const { error: eventError } = await db.from("appointment_events").insert({
      account_id: args.accountId,
      appointment_id: args.appointmentId,
      event_type: "deposit_link_created",
      actor_type: actorType,
      payload: {
        payment_link_id: result.id,
        amount_cents: args.amountCents,
        sent: result.sent,
        status: result.status,
      },
      idempotency_key: deriveDepositEventKey(
        args.appointmentId,
        "deposit_link_created",
      ),
      created_at: nowIso,
    });
    if (eventError && eventError.code !== "23505") {
      console.error(
        "[scheduling deposits] deposit_link_created event failed:",
        JSON.stringify({
          accountId: args.accountId,
          appointmentId: args.appointmentId,
          code: eventError.code ?? "db_error",
        }),
      );
    }
  }

  return { ok: true, linkId: result.id, url: result.url, sent: result.sent };
}

/** Frees the slot when creating the deposit link fails after booking. */
export async function expirePendingDepositAppointment(
  db: Db,
  args: { accountId: string; appointmentId: string; now?: Date; reason?: string },
): Promise<void> {
  const now = args.now ?? new Date();
  const nowIso = now.toISOString();
  const reason = args.reason ?? "deposit_link_failed";
  const { data, error } = await db
    .from("appointments")
    .update({
      status: "expired",
      hold_expires_at: null,
      cancelled_at: nowIso,
      cancelled_by: "system",
      cancel_reason: reason,
      calendar_sync_status: "not_applicable",
      updated_at: nowIso,
    })
    .eq("account_id", args.accountId)
    .eq("id", args.appointmentId)
    .eq("status", "pending_payment")
    .select("id")
    .maybeSingle();
  if (error) {
    console.error(
      "[scheduling deposits] expire pending appointment failed:",
      JSON.stringify({
        accountId: args.accountId,
        appointmentId: args.appointmentId,
        code: error.code ?? "db_error",
      }),
    );
    return;
  }
  if (!data) return;
  const { error: eventError } = await db.from("appointment_events").insert({
    account_id: args.accountId,
    appointment_id: args.appointmentId,
    event_type: "expired",
    actor_type: "system",
    payload: { reason },
    idempotency_key: deriveDepositEventKey(args.appointmentId, `expired:${reason}`),
    created_at: nowIso,
  });
  if (eventError && eventError.code !== "23505") {
    console.error(
      "[scheduling deposits] expired event failed:",
      JSON.stringify({
        accountId: args.accountId,
        appointmentId: args.appointmentId,
        code: eventError.code ?? "db_error",
      }),
    );
  }
  const { error: reminderError } = await db
    .from("appointment_reminders")
    .update({ status: "cancelled", updated_at: nowIso })
    .eq("account_id", args.accountId)
    .eq("appointment_id", args.appointmentId)
    .in("status", ["pending", "sending"]);
  if (reminderError) {
    console.error(
      "[scheduling deposits] cancel pending reminders failed:",
      JSON.stringify({
        accountId: args.accountId,
        appointmentId: args.appointmentId,
        code: reminderError.code ?? "db_error",
      }),
    );
  }
}

// ------------------------------------------------------------
// Webhook reconciliation — APPROVED on a link with appointment_id
// ------------------------------------------------------------

export interface DepositLinkRow {
  id: string;
  account_id: string;
  contact_id: string | null;
  appointment_id: string;
  gateway_link_id?: string | null;
  name?: string;
  amount_cents: number;
  status: string;
}

interface DepositAppointmentRow {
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
  deposit_amount_cents?: number | null;
}

export type DepositConfirmOutcome =
  | "confirmed"
  | "already_confirmed"
  | "late"
  | "missing";

export interface DepositConfirmOptions {
  paidAt: string;
  txnId?: string | null;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}

async function loadDepositAppointment(
  db: Db,
  link: DepositLinkRow,
): Promise<DepositAppointmentRow | null> {
  const { data, error } = await db
    .from("appointments")
    .select(
      "id, account_id, contact_id, conversation_id, service_id, staff_id, starts_at, ends_at, timezone, status, price_cents, deposit_amount_cents",
    )
    .eq("id", link.appointment_id)
    .eq("account_id", link.account_id)
    .maybeSingle();
  if (error) throw error;
  return (data as DepositAppointmentRow | null) ?? null;
}

function logDepositCritical(
  marker: string,
  fields: Record<string, string | number | null | undefined>,
): void {
  console.error(
    `[scheduling][CRÍTICO][${marker}] pago tardío de abono — no se reintenta/reactiva automáticamente; requiere revisión manual (reembolso o reapertura):`,
    JSON.stringify(fields),
  );
}

async function resolveConversationId(
  db: Db,
  appointment: DepositAppointmentRow,
): Promise<string | null> {
  if (appointment.conversation_id) return appointment.conversation_id;
  try {
    const { data } = await db
      .from("conversations")
      .select("id")
      .eq("account_id", appointment.account_id)
      .eq("contact_id", appointment.contact_id)
      .maybeSingle();
    const id = (data as { id?: unknown } | null)?.id;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

async function loadOwnerId(db: Db, accountId: string): Promise<string | null> {
  try {
    const { data } = await db
      .from("accounts")
      .select("owner_user_id")
      .eq("id", accountId)
      .maybeSingle();
    const owner = (data as { owner_user_id?: unknown } | null)?.owner_user_id;
    return typeof owner === "string" ? owner : null;
  } catch {
    return null;
  }
}

async function notifyDepositOwner(
  db: Db,
  args: {
    accountId: string;
    contactId: string | null;
    conversationId: string | null;
    type: "scheduling_deposit_paid" | "scheduling_deposit_late";
    title: string;
    body: string;
    linkId: string;
  },
): Promise<void> {
  try {
    const ownerId = await loadOwnerId(db, args.accountId);
    if (!ownerId) {
      console.log(
        `[scheduling deposits] cuenta ${args.accountId} sin owner — notificación in-app omitida (link ${args.linkId})`,
      );
      return;
    }
    const { error } = await db.from("notifications").insert({
      account_id: args.accountId,
      user_id: ownerId,
      type: args.type,
      title: args.title,
      body: args.body,
      contact_id: args.contactId,
      conversation_id: args.conversationId,
    });
    if (error) {
      console.error(
        "[scheduling deposits] notificación in-app falló:",
        JSON.stringify({
          accountId: args.accountId,
          linkId: args.linkId,
          type: args.type,
          code: error.code ?? "db_error",
        }),
      );
    }
  } catch (err) {
    console.error(
      "[scheduling deposits] notificación in-app lanzó:",
      JSON.stringify({
        accountId: args.accountId,
        linkId: args.linkId,
        code: err instanceof Error ? err.name : "unknown",
      }),
    );
  }
}

async function handleLateDepositPayment(
  db: Db,
  link: DepositLinkRow,
  appointment: DepositAppointmentRow | null,
  options: DepositConfirmOptions,
): Promise<void> {
  logDepositCritical("SCHEDULING_DEPOSIT_LATE", {
    accountId: link.account_id,
    appointmentId: link.appointment_id,
    linkId: link.id,
    gatewayLinkId: link.gateway_link_id ?? null,
    appointmentStatus: appointment?.status ?? "missing",
    txnId: options.txnId ?? null,
  });
  if (appointment) {
    const nowIso = (options.now ?? new Date()).toISOString();
    const { error } = await db.from("appointment_events").insert({
      account_id: link.account_id,
      appointment_id: link.appointment_id,
      event_type: "deposit_late_paid",
      actor_type: "system",
      payload: {
        payment_link_id: link.id,
        amount_cents: link.amount_cents,
        appointment_status: appointment.status,
        reason: "late_deposit_payment",
      },
      idempotency_key: deriveDepositEventKey(link.appointment_id, "deposit_late_paid"),
      created_at: nowIso,
    });
    if (error && error.code !== "23505") {
      console.error(
        "[scheduling deposits] deposit_late_paid event failed:",
        JSON.stringify({
          accountId: link.account_id,
          appointmentId: link.appointment_id,
          code: error.code ?? "db_error",
        }),
      );
    }
  }
  const amount = formatCopFromCents(link.amount_cents);
  await notifyDepositOwner(db, {
    accountId: link.account_id,
    contactId: appointment?.contact_id ?? link.contact_id,
    conversationId: appointment?.conversation_id ?? null,
    type: "scheduling_deposit_late",
    title: t("depositLateTitle"),
    body: t("depositLateBody", { amount }),
    linkId: link.id,
  });
}

async function hasConnectedCalendar(
  db: Db,
  accountId: string,
  staffId: string,
): Promise<boolean> {
  try {
    const { data, error } = await db
      .from("calendar_integrations")
      .select("id")
      .eq("account_id", accountId)
      .eq("staff_id", staffId)
      .eq("status", "connected")
      .maybeSingle();
    if (error) return false;
    return Boolean(data);
  } catch {
    return false;
  }
}

/**
 * Confirms an appointment when its deposit link is APPROVED.
 * Conditional `pending_payment → confirmed` update is the concurrency
 * authority: losing the race or paying an expired/cancelled appointment
 * never reactivates it (late payment is logged + owner alerted).
 */
export async function confirmAppointmentFromDeposit(
  db: Db,
  link: DepositLinkRow,
  options: DepositConfirmOptions,
): Promise<DepositConfirmOutcome> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const appointment = await loadDepositAppointment(db, link);
  if (!appointment) {
    logDepositCritical("SCHEDULING_DEPOSIT_LATE", {
      accountId: link.account_id,
      appointmentId: link.appointment_id,
      linkId: link.id,
      gatewayLinkId: link.gateway_link_id ?? null,
      appointmentStatus: "missing",
      txnId: options.txnId ?? null,
    });
    const amount = formatCopFromCents(link.amount_cents);
    await notifyDepositOwner(db, {
      accountId: link.account_id,
      contactId: link.contact_id,
      conversationId: null,
      type: "scheduling_deposit_late",
      title: t("depositLateTitle"),
      body: t("depositLateBody", { amount }),
      linkId: link.id,
    });
    return "missing";
  }

  if (appointment.status !== "pending_payment") {
    if (appointment.status === "confirmed") {
      console.log(
        `[scheduling deposits] appointment ${appointment.id} ya está confirmed — no-op (link ${link.id})`,
      );
      return "already_confirmed";
    }
    await handleLateDepositPayment(db, link, appointment, options);
    return "late";
  }

  const calendarConnected = await hasConnectedCalendar(
    db,
    appointment.account_id,
    appointment.staff_id,
  );
  const calendarSyncStatus = calendarConnected ? "pending" : "not_applicable";

  const { data: updated, error: updateError } = await db
    .from("appointments")
    .update({
      status: "confirmed",
      hold_expires_at: null,
      deposit_paid_at: options.paidAt,
      deposit_payment_link_id: link.id,
      calendar_sync_status: calendarSyncStatus,
      calendar_sync_error: null,
      updated_at: nowIso,
    })
    .eq("id", appointment.id)
    .eq("account_id", appointment.account_id)
    .eq("status", "pending_payment")
    .select("id")
    .maybeSingle();
  if (updateError) throw updateError;
  if (!updated) {
    // A concurrent transition won or the appointment changed state
    // between the lookup and the conditional update.
    const current = await loadDepositAppointment(db, link);
    if (!current) {
      await handleLateDepositPayment(db, link, null, options);
      return "missing";
    }
    if (current.status === "confirmed") return "already_confirmed";
    await handleLateDepositPayment(db, link, current, options);
    return "late";
  }

  // Audit + calendar outbox event.
  const { error: eventError } = await db.from("appointment_events").insert({
    account_id: appointment.account_id,
    appointment_id: appointment.id,
    event_type: "deposit_paid",
    actor_type: "system",
    payload: {
      payment_link_id: link.id,
      amount_cents: link.amount_cents,
      paid_at: options.paidAt,
      starts_at: appointment.starts_at,
      ends_at: appointment.ends_at,
      staff_id: appointment.staff_id,
      service_id: appointment.service_id,
    },
    idempotency_key: deriveDepositEventKey(appointment.id, "deposit_paid"),
    created_at: nowIso,
  });
  if (eventError && eventError.code !== "23505") {
    console.error(
      "[scheduling deposits] deposit_paid event failed:",
      JSON.stringify({
        accountId: appointment.account_id,
        appointmentId: appointment.id,
        code: eventError.code ?? "db_error",
      }),
    );
  }

  let settings: SchedulingSettings;
  try {
    settings = await getSchedulingSettings(db, appointment.account_id);
  } catch {
    settings = resolveSchedulingSettings(null, appointment.account_id);
  }

  if (settings.reminders_enabled) {
    await scheduleAppointmentReminders(db, {
      accountId: appointment.account_id,
      appointmentId: appointment.id,
      startsAt: appointment.starts_at,
      offsets: settings.reminder_offsets_min,
      now,
    });
  }

  // Metering best-effort, awaited inside the webhook after().
  await incrementUsage(db, appointment.account_id, "appointments");

  // Canonical WhatsApp confirmation + portal link (best-effort).
  const [serviceRes, staffRes] = await Promise.all([
    db
      .from("scheduling_services")
      .select("name")
      .eq("id", appointment.service_id)
      .eq("account_id", appointment.account_id)
      .maybeSingle(),
    db
      .from("scheduling_staff")
      .select("name")
      .eq("id", appointment.staff_id)
      .eq("account_id", appointment.account_id)
      .maybeSingle(),
  ]);
  const serviceName =
    typeof (serviceRes.data as { name?: unknown } | null)?.name === "string"
      ? ((serviceRes.data as { name: string }).name)
      : "";
  const staffName =
    typeof (staffRes.data as { name?: unknown } | null)?.name === "string"
      ? ((staffRes.data as { name: string }).name)
      : "";
  const timezone =
    appointment.timezone || settings.timezone || DEFAULT_SCHEDULING_TIMEZONE;
  const portalUrl = buildPortalUrlForAppointment({
    accountId: appointment.account_id,
    appointmentId: appointment.id,
    startsAt: appointment.starts_at,
    portalEnabled: settings.portal_enabled,
    now,
    env: options.env,
  });
  const message = buildBookingConfirmationMessage({
    serviceName,
    staffName,
    startsAt: appointment.starts_at,
    timezone,
    priceCents: appointment.price_cents,
    policyText: settings.cancellation_policy_text,
    status: "confirmed",
    portalUrl,
  });
  const conversationId = await resolveConversationId(db, appointment);
  if (conversationId) {
    await sendSchedulingMessage({
      db,
      accountId: appointment.account_id,
      conversationId,
      senderUserId: null,
      text: message,
    });
  } else {
    console.log(
      `[scheduling deposits] cita ${appointment.id} sin conversación — confirmación al cliente omitida (link ${link.id})`,
    );
  }

  const amountLabel = formatCopFromCents(
    appointment.deposit_amount_cents ?? link.amount_cents,
  );
  await notifyDepositOwner(db, {
    accountId: appointment.account_id,
    contactId: appointment.contact_id,
    conversationId,
    type: "scheduling_deposit_paid",
    title: t("depositPaidTitle"),
    body: t("depositPaidBody", {
      service: serviceName || t("defaultServiceName"),
      amount: amountLabel,
    }),
    linkId: link.id,
  });

  return "confirmed";
}

export type { AppointmentStatus };
