// ============================================================
// dian/delivery.ts — delivery enqueue + worker processors for
// WhatsApp (PDF document via signed URL) and email (Resend with
// XML+PDF attachments).
//
// Security/privacy:
//  - Signed URLs are generated server-side with a short TTL (10 min)
//    and handed only to the WhatsApp send helper; they are never
//    stored in outbox payloads, events or logs.
//  - Events store only channel/request id/error codes/message id or
//    a truncated hash of the recipient email — never secrets, raw
//    URLs or full PII.
//  - Delivery jobs are bounded: permanent failures (outside 24h
//    window, Meta errors, Resend 4xx) fail immediately without
//    infinite retries; transient storage/Resend 5xx errors use the
//    outbox backoff with max_attempts.
// ============================================================

import { createHash } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import { hasModule as defaultHasModule } from "@/lib/billing/subscription";
import type { FeatureFlagChecker } from "@/lib/feature-flags/server";
import {
  SendMessageError,
  sendMessageToConversation,
  type SendMessageResult,
} from "@/lib/whatsapp/send-message";

import { getDianConfig } from "./config";
import { getContactProfile } from "./contact-profiles";
import { dianDeliveryEmailEnabled } from "./gate";
import {
  dianMaxAttempts,
  dianRequestTimeoutMs,
  PDF_MAX_BYTES,
  SIGNED_URL_TTL_SEC,
  XML_MAX_BYTES,
} from "./limits";
import { formatCOP } from "./money";
import {
  completeOutboxJob,
  enqueueOrResetOutboxJob,
  enqueueOutboxJob,
  failOutboxJob,
  getOutboxJobByDedupe,
} from "./outbox";
import {
  DIAN_BUCKET,
  assertAccountPath,
  createSignedUrl,
  downloadObject,
  type DianStorageClient,
} from "./storage";
import {
  DianError,
  type DianInvoiceRow,
  type DianOutboxRow,
} from "./types";
import { isValidEmail } from "./validation";

export const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;
export const RESEND_EMAILS_URL = "https://api.resend.com/emails";
const WINDOW_CLOCK_SKEW_MS = 5 * 60 * 1000;

export type DeliveryChannel = "whatsapp" | "email";

export interface EnqueueDeliveryInput {
  channel: DeliveryChannel;
  conversationId?: string | null;
  email?: string | null;
  requestId: string;
}

export interface EnqueueDeliveryResult {
  job: DianOutboxRow;
  replayed: boolean;
}

export type DianSendWhatsappFn = (
  db: SupabaseClient,
  accountId: string,
  params: {
    conversationId: string;
    messageType: string;
    contentText?: string | null;
    mediaUrl?: string | null;
    filename?: string | null;
    senderId?: string | null;
    bypassConversationQuota?: boolean;
  },
) => Promise<SendMessageResult>;

export interface DianDeliveryDeps {
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  hasModule?: (accountId: string, module: "dian") => Promise<boolean>;
  isEnabled?: FeatureFlagChecker;
  storage?: DianStorageClient;
  sendWhatsapp?: DianSendWhatsappFn;
  deliveryFetch?: typeof fetch;
}

export interface DeliveryJobOutcome {
  outcome: "ok" | "retried" | "failed";
}

interface ConversationRow {
  id: string;
  account_id: string;
  contact_id: string | null;
  last_inbound_at: string | null;
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function payloadString(
  payload: Record<string, unknown> | null | undefined,
  keys: readonly string[],
): string | null {
  if (!payload) return null;
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

function normalizeRequestId(value: unknown): string {
  if (typeof value !== "string") {
    throw new DianError("invalid_body", "requestId is required");
  }
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > 100) {
    throw new DianError("invalid_body", "Invalid requestId");
  }
  return trimmed;
}

function hashEmail(email: string): string {
  return createHash("sha256")
    .update(email.trim().toLowerCase())
    .digest("hex")
    .slice(0, 16);
}

async function loadInvoice(
  db: SupabaseClient,
  accountId: string,
  invoiceId: string,
): Promise<DianInvoiceRow | null> {
  const { data, error } = await db
    .from("dian_invoices")
    .select("*")
    .eq("id", invoiceId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) {
    throw new DianError("invoice_read_failed", "Could not read invoice", {
      transient: true,
    });
  }
  return (data as DianInvoiceRow | null) ?? null;
}

async function loadConversation(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
): Promise<ConversationRow | null> {
  const { data, error } = await db
    .from("conversations")
    .select("id, account_id, contact_id, last_inbound_at")
    .eq("id", conversationId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) {
    throw new DianError(
      "conversation_not_found",
      "Conversation does not exist",
      { httpStatus: 404 },
    );
  }
  return (data as ConversationRow | null) ?? null;
}

async function loadContactEmail(
  db: SupabaseClient,
  accountId: string,
  contactId: string | null,
): Promise<string | null> {
  if (!contactId) return null;
  try {
    const { data } = await db
      .from("contacts")
      .select("id, email")
      .eq("id", contactId)
      .eq("account_id", accountId)
      .maybeSingle();
    const record = (data ?? null) as { email?: unknown } | null;
    return typeof record?.email === "string" && record.email.trim().length > 0
      ? record.email.trim()
      : null;
  } catch {
    return null;
  }
}

async function resolveRecipientEmail(
  db: SupabaseClient,
  accountId: string,
  invoice: DianInvoiceRow,
  override?: string | null,
): Promise<string | null> {
  if (typeof override === "string" && override.trim().length > 0) {
    return override.trim();
  }
  const contactEmail = await loadContactEmail(
    db,
    accountId,
    invoice.contact_id,
  );
  if (contactEmail) return contactEmail;
  if (invoice.contact_id) {
    try {
      const profile = await getContactProfile(
        db,
        accountId,
        invoice.contact_id,
      );
      if (profile?.email && profile.email.trim().length > 0) {
        return profile.email.trim();
      }
    } catch {
      return null;
    }
  }
  return null;
}

// ------------------------------------------------------------
// Delivery audit events (best-effort, idempotent)
// ------------------------------------------------------------

async function recordDeliveryEvent(
  db: SupabaseClient,
  accountId: string,
  invoiceId: string,
  eventType: "delivery_queued" | "delivery_sent" | "delivery_failed",
  payload: Record<string, unknown>,
  dedupe: {
    channel: DeliveryChannel;
    requestId: string;
    attempt?: number;
    perChannel?: boolean;
  },
): Promise<void> {
  try {
    const { data } = await db
      .from("dian_events")
      .select("id, payload")
      .eq("account_id", accountId)
      .eq("invoice_id", invoiceId)
      .eq("event_type", eventType);
    const rows = Array.isArray(data)
      ? (data as Array<{ id?: unknown; payload?: unknown }>)
      : [];
    const duplicate = rows.some((row) => {
      const existing =
        row.payload &&
        typeof row.payload === "object" &&
        !Array.isArray(row.payload)
          ? (row.payload as Record<string, unknown>)
          : {};
      if (existing.channel !== dedupe.channel) return false;
      if (dedupe.perChannel) return true;
      if (existing.request_id !== dedupe.requestId) return false;
      if (dedupe.attempt === undefined) return true;
      return Number(existing.attempt) === dedupe.attempt;
    });
    if (duplicate) return;
    await db.from("dian_events").insert({
      account_id: accountId,
      invoice_id: invoiceId,
      event_type: eventType,
      payload,
    });
  } catch {
    // best-effort audit; delivery outcome must not fail on event writes
  }
}

// ------------------------------------------------------------
// Enqueue
// ------------------------------------------------------------

export async function enqueueDelivery(
  db: SupabaseClient,
  accountId: string,
  invoiceId: string,
  actorId: string | null,
  input: EnqueueDeliveryInput,
  options: {
    env?: NodeJS.ProcessEnv;
    now?: Date;
    isEnabled?: FeatureFlagChecker;
  } = {},
): Promise<EnqueueDeliveryResult> {
  void actorId;
  if (!accountId) throw new DianError("invalid_account", "Account is required");
  const channel = input.channel;
  if (channel !== "whatsapp" && channel !== "email") {
    throw new DianError("invalid_channel", "Unsupported delivery channel");
  }
  const requestId = normalizeRequestId(input.requestId);
  const invoice = await loadInvoice(db, accountId, invoiceId);
  if (!invoice) {
    throw new DianError("invoice_not_found", "Invoice does not exist");
  }
  if (invoice.status !== "accepted") {
    throw new DianError(
      "invalid_status",
      "Only accepted documents can be delivered",
      { httpStatus: 409 },
    );
  }
  if (!invoice.xml_path || !invoice.pdf_path) {
    throw new DianError(
      "not_ready",
      "Invoice documents are not stored yet",
      { httpStatus: 409 },
    );
  }

  const payload: Record<string, unknown> = {
    channel,
    requestId,
  };

  if (channel === "whatsapp") {
    const conversationId =
      typeof input.conversationId === "string"
        ? input.conversationId.trim()
        : "";
    if (!conversationId) {
      throw new DianError("conversation_not_found", "Conversation is required", {
        httpStatus: 404,
      });
    }
    const conversation = await loadConversation(
      db,
      accountId,
      conversationId,
    );
    if (
      !conversation ||
      (invoice.contact_id &&
        conversation.contact_id !== invoice.contact_id)
    ) {
      throw new DianError(
        "conversation_not_found",
        "Conversation does not belong to the invoice contact",
        { httpStatus: 404 },
      );
    }
    payload.conversationId = conversation.id;
  } else {
    const env = options.env ?? process.env;
    if (
      !(await dianDeliveryEmailEnabled(
        { accountId },
        {
          env,
          ...(options.isEnabled ? { isEnabled: options.isEnabled } : {}),
        },
      ))
    ) {
      throw new DianError(
        "email_not_configured",
        "Email delivery is not configured",
        { httpStatus: 409 },
      );
    }
    const email = await resolveRecipientEmail(
      db,
      accountId,
      invoice,
      input.email,
    );
    if (!isValidEmail(email)) {
      throw new DianError("invalid_email", "A valid recipient email is required");
    }
    payload.email = email.trim();
  }

  const dedupeKey = `send:${invoiceId}:${requestId}`;
  const existing = await getOutboxJobByDedupe(db, accountId, dedupeKey);
  if (existing) {
    return { job: existing, replayed: true };
  }
  const jobType = channel === "whatsapp" ? "send_whatsapp" : "send_email";
  const job = await enqueueOutboxJob(db, {
    accountId,
    invoiceId,
    jobType,
    dedupeKey,
    payload,
    nextAttemptAt: (options.now ?? new Date()).toISOString(),
  });
  await recordDeliveryEvent(
    db,
    accountId,
    invoiceId,
    "delivery_queued",
    { channel, request_id: requestId, ok: true },
    { channel, requestId },
  );
  return { job, replayed: false };
}

// ------------------------------------------------------------
// Worker processors
// ------------------------------------------------------------

function deliveryLabel(invoice: DianInvoiceRow): string {
  if (invoice.prefix && invoice.number) {
    return `${invoice.prefix}-${invoice.number}`;
  }
  if (invoice.number) return String(invoice.number);
  return invoice.id.slice(0, 8);
}

function safeFileStem(invoice: DianInvoiceRow): string {
  const kind = invoice.document_type === "credit_note" ? "NotaCredito" : "Factura";
  const label = deliveryLabel(invoice).replace(/[^A-Za-z0-9_-]/g, "-");
  return `${kind}-${label}`;
}

export function buildDeliveryFilename(
  invoice: DianInvoiceRow,
  extension: "pdf" | "xml",
): string {
  return `${safeFileStem(invoice)}.${extension}`;
}

export function buildWhatsappCaption(invoice: DianInvoiceRow): string {
  const noun =
    invoice.document_type === "credit_note"
      ? "Nota crédito electrónica"
      : "Factura electrónica";
  const amount = formatCOP(invoice.total_cents);
  return `${noun} ${deliveryLabel(invoice)} por ${amount}.`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildDeliveryEmail(
  invoice: DianInvoiceRow,
  issuerName: string | null,
): { subject: string; text: string; html: string } {
  const noun =
    invoice.document_type === "credit_note"
      ? "Nota crédito electrónica"
      : "Factura electrónica";
  const label = deliveryLabel(invoice);
  const amount = formatCOP(invoice.total_cents);
  const issuer = issuerName?.trim() || null;
  const subject = `${noun} ${label}`;
  const lines = [
    `Adjuntamos su ${noun.toLowerCase()} ${label} por ${amount}.`,
    issuer ? `Emisor: ${issuer}.` : null,
    "Los archivos XML y PDF van adjuntos a este correo.",
  ].filter((entry): entry is string => entry !== null);
  const text = lines.join("\n");
  const html = lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("");
  return { subject, text, html };
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

async function failDelivery(
  db: SupabaseClient,
  job: DianOutboxRow,
  invoice: DianInvoiceRow,
  channel: DeliveryChannel,
  requestId: string,
  failure: {
    code: string;
    message: string;
    transient: boolean;
  },
  options: { now: Date; maxAttempts: number; emailHash?: string },
): Promise<DeliveryJobOutcome> {
  const eventPayload: Record<string, unknown> = {
    channel,
    request_id: requestId,
    ok: false,
    error_code: truncate(failure.code, 80),
    attempt: job.attempts,
  };
  if (failure.transient) eventPayload.transient = true;
  if (options.emailHash) eventPayload.email_hash = options.emailHash;
  await recordDeliveryEvent(
    db,
    job.account_id,
    invoice.id,
    "delivery_failed",
    eventPayload,
    {
      channel,
      requestId,
      attempt: job.attempts,
    },
  );
  const next = await failOutboxJob(
    db,
    job,
    {
      code: failure.code,
      transient: failure.transient,
      message: failure.message,
    },
    { now: options.now, maxAttempts: options.maxAttempts },
  );
  return { outcome: next === "pending" ? "retried" : "failed" };
}

function mapWhatsappFailure(err: unknown): { code: string; message: string } {
  if (err instanceof SendMessageError) {
    if (err.code === "whatsapp_not_configured") {
      return { code: "whatsapp_not_configured", message: "WhatsApp is not configured" };
    }
    if (err.code === "not_found") {
      return { code: "conversation_not_found", message: "Conversation not found" };
    }
    if (err.code === "meta_error") {
      if (
        /131047|re-?engagement|24[\s-]?hour|window/i.test(err.message)
      ) {
        return { code: "outside_window", message: "WhatsApp 24h window closed" };
      }
      return { code: "send_failed", message: "WhatsApp send failed" };
    }
    return { code: "send_failed", message: "WhatsApp send failed" };
  }
  void err;
  return { code: "send_failed", message: "WhatsApp send failed" };
}

async function processWhatsappDelivery(
  db: SupabaseClient,
  job: DianOutboxRow,
  invoice: DianInvoiceRow,
  deps: DianDeliveryDeps,
  now: Date,
  maxAttempts: number,
): Promise<DeliveryJobOutcome> {
  const requestId =
    payloadString(job.payload, ["requestId", "request_id"]) ?? "";
  const conversationId = payloadString(job.payload, [
    "conversationId",
    "conversation_id",
  ]);
  if (!conversationId) {
    return failDelivery(
      db,
      job,
      invoice,
      "whatsapp",
      requestId,
      {
        code: "conversation_not_found",
        message: "Conversation is missing",
        transient: false,
      },
      { now, maxAttempts },
    );
  }
  let conversation: ConversationRow | null;
  try {
    conversation = await loadConversation(db, job.account_id, conversationId);
  } catch {
    return failDelivery(
      db,
      job,
      invoice,
      "whatsapp",
      requestId,
      {
        code: "conversation_not_found",
        message: "Conversation not found",
        transient: false,
      },
      { now, maxAttempts },
    );
  }
  if (
    !conversation ||
    (invoice.contact_id && conversation.contact_id !== invoice.contact_id)
  ) {
    return failDelivery(
      db,
      job,
      invoice,
      "whatsapp",
      requestId,
      {
        code: "conversation_not_found",
        message: "Conversation not found",
        transient: false,
      },
      { now, maxAttempts },
    );
  }

  const inboundRaw = conversation.last_inbound_at;
  const inboundMs =
    typeof inboundRaw === "string" ? Date.parse(inboundRaw) : Number.NaN;
  const delta = Number.isFinite(inboundMs) ? now.getTime() - inboundMs : Number.NaN;
  if (
    !Number.isFinite(delta) ||
    delta > WHATSAPP_WINDOW_MS ||
    delta < -WINDOW_CLOCK_SKEW_MS
  ) {
    return failDelivery(
      db,
      job,
      invoice,
      "whatsapp",
      requestId,
      {
        code: "outside_window",
        message: "WhatsApp 24h customer service window is closed",
        transient: false,
      },
      { now, maxAttempts },
    );
  }

  let pdfPath: string;
  try {
    pdfPath = assertAccountPath(invoice.pdf_path ?? "", job.account_id);
  } catch {
    return failDelivery(
      db,
      job,
      invoice,
      "whatsapp",
      requestId,
      {
        code: "not_ready",
        message: "Invoice PDF path is invalid",
        transient: false,
      },
      { now, maxAttempts },
    );
  }

  const storage = deps.storage ?? (db as unknown as DianStorageClient);
  let signedUrl: string;
  try {
    signedUrl = await createSignedUrl(
      storage,
      DIAN_BUCKET,
      pdfPath,
      SIGNED_URL_TTL_SEC,
    );
  } catch {
    return failDelivery(
      db,
      job,
      invoice,
      "whatsapp",
      requestId,
      {
        code: "storage_error",
        message: "Could not sign document URL",
        transient: true,
      },
      { now, maxAttempts },
    );
  }

  const sender = deps.sendWhatsapp ?? sendMessageToConversation;
  let result: SendMessageResult;
  try {
    result = await sender(db, job.account_id, {
      conversationId: conversation.id,
      messageType: "document",
      mediaUrl: signedUrl,
      filename: buildDeliveryFilename(invoice, "pdf"),
      contentText: buildWhatsappCaption(invoice),
      // Transactional DIAN invoice delivery: exempt from the
      // conversation over-limit block (server-side allowlist).
      bypassConversationQuota: true,
    });
  } catch (err) {
    const mapped = mapWhatsappFailure(err);
    return failDelivery(
      db,
      job,
      invoice,
      "whatsapp",
      requestId,
      { code: mapped.code, message: mapped.message, transient: false },
      { now, maxAttempts },
    );
  }

  const sentPayload: Record<string, unknown> = {
    channel: "whatsapp",
    request_id: requestId,
    ok: true,
  };
  if (typeof result?.messageId === "string" && result.messageId.length > 0) {
    sentPayload.message_id = result.messageId;
  }
  if (
    typeof result?.whatsappMessageId === "string" &&
    result.whatsappMessageId.length > 0
  ) {
    sentPayload.whatsapp_message_id = result.whatsappMessageId;
  }
  await recordDeliveryEvent(
    db,
    job.account_id,
    invoice.id,
    "delivery_sent",
    sentPayload,
    { channel: "whatsapp", requestId, perChannel: true },
  );
  await completeOutboxJob(db, job, { now });
  return { outcome: "ok" };
}

async function processEmailDelivery(
  db: SupabaseClient,
  job: DianOutboxRow,
  invoice: DianInvoiceRow,
  deps: DianDeliveryDeps,
  now: Date,
  maxAttempts: number,
): Promise<DeliveryJobOutcome> {
  const env = deps.env ?? process.env;
  const requestId =
    payloadString(job.payload, ["requestId", "request_id"]) ?? "";
  const apiKey = (env.RESEND_API_KEY ?? "").trim();
  const emailEnabled = await dianDeliveryEmailEnabled(
    { accountId: job.account_id },
    {
      env,
      ...(deps.isEnabled ? { isEnabled: deps.isEnabled } : {}),
    },
  );
  if (!emailEnabled || !apiKey) {
    return failDelivery(
      db,
      job,
      invoice,
      "email",
      requestId,
      {
        code: "email_not_configured",
        message: "Email delivery is not configured",
        transient: false,
      },
      { now, maxAttempts },
    );
  }
  const from = (env.DIAN_EMAIL_FROM ?? "").trim();
  const payloadEmail = payloadString(job.payload, ["email"]);
  const email = await resolveRecipientEmail(
    db,
    job.account_id,
    invoice,
    payloadEmail,
  );
  if (!isValidEmail(email)) {
    return failDelivery(
      db,
      job,
      invoice,
      "email",
      requestId,
      {
        code: "invalid_email",
        message: "Recipient email is invalid",
        transient: false,
      },
      { now, maxAttempts },
    );
  }
  const normalizedEmail = email.trim();
  const emailHash = hashEmail(normalizedEmail);

  let xmlPath: string;
  let pdfPath: string;
  try {
    xmlPath = assertAccountPath(invoice.xml_path ?? "", job.account_id);
    pdfPath = assertAccountPath(invoice.pdf_path ?? "", job.account_id);
  } catch {
    return failDelivery(
      db,
      job,
      invoice,
      "email",
      requestId,
      {
        code: "not_ready",
        message: "Invoice document paths are invalid",
        transient: false,
      },
      { now, maxAttempts, emailHash },
    );
  }

  const storage = deps.storage ?? (db as unknown as DianStorageClient);
  let xmlBytes: Uint8Array;
  let pdfBytes: Uint8Array;
  try {
    xmlBytes = await downloadObject(
      storage,
      DIAN_BUCKET,
      xmlPath,
      XML_MAX_BYTES,
    );
    pdfBytes = await downloadObject(
      storage,
      DIAN_BUCKET,
      pdfPath,
      PDF_MAX_BYTES,
    );
  } catch (err) {
    const transient = err instanceof DianError ? err.transient : true;
    return failDelivery(
      db,
      job,
      invoice,
      "email",
      requestId,
      {
        code: err instanceof DianError ? err.code : "storage_error",
        message: "Could not read stored documents",
        transient,
      },
      { now, maxAttempts, emailHash },
    );
  }

  let issuerName: string | null = null;
  let replyTo: string | null = null;
  try {
    const config = await getDianConfig(db, job.account_id);
    issuerName = config?.legalName ?? null;
    if (config?.email && isValidEmail(config.email)) {
      replyTo = config.email.trim();
    }
  } catch {
    issuerName = null;
  }

  const content = buildDeliveryEmail(invoice, issuerName);
  const body: Record<string, unknown> = {
    from,
    to: [normalizedEmail],
    subject: content.subject,
    text: content.text,
    html: content.html,
    attachments: [
      {
        filename: buildDeliveryFilename(invoice, "pdf"),
        content: bytesToBase64(pdfBytes),
      },
      {
        filename: buildDeliveryFilename(invoice, "xml"),
        content: bytesToBase64(xmlBytes),
      },
    ],
  };
  if (replyTo) body.reply_to = replyTo;

  const fetchImpl = deps.deliveryFetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    dianRequestTimeoutMs(env),
  );
  let response: Response;
  try {
    response = await fetchImpl(RESEND_EMAILS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch {
    return failDelivery(
      db,
      job,
      invoice,
      "email",
      requestId,
      {
        code: "email_send_failed",
        message: "Resend request failed",
        transient: true,
      },
      { now, maxAttempts, emailHash },
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const status = response.status;
    const transient = status === 408 || status === 429 || status >= 500;
    return failDelivery(
      db,
      job,
      invoice,
      "email",
      requestId,
      {
        code: transient ? "email_send_failed" : "email_rejected",
        message: `Resend API error (${status})`,
        transient,
      },
      { now, maxAttempts, emailHash },
    );
  }

  let resendId: string | null = null;
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const id = (parsed as Record<string, unknown>).id;
      if (typeof id === "string" && id.length > 0) {
        resendId = truncate(id, 120);
      }
    }
  } catch {
    resendId = null;
  }

  const sentPayload: Record<string, unknown> = {
    channel: "email",
    request_id: requestId,
    ok: true,
    email_hash: emailHash,
  };
  if (resendId) sentPayload.message_id = resendId;
  await recordDeliveryEvent(
    db,
    job.account_id,
    invoice.id,
    "delivery_sent",
    sentPayload,
    { channel: "email", requestId, perChannel: true },
  );
  await completeOutboxJob(db, job, { now });
  return { outcome: "ok" };
}

export async function processDeliveryJob(
  db: SupabaseClient,
  job: DianOutboxRow,
  deps: DianDeliveryDeps = {},
): Promise<DeliveryJobOutcome> {
  const env = deps.env ?? process.env;
  const now = deps.now?.() ?? new Date();
  const maxAttempts = job.max_attempts ?? dianMaxAttempts(env);
  const channel: DeliveryChannel | null =
    job.job_type === "send_whatsapp"
      ? "whatsapp"
      : job.job_type === "send_email"
        ? "email"
        : null;
  if (!channel) {
    await failOutboxJob(
      db,
      job,
      {
        code: "invalid_job_type",
        transient: false,
        message: "Unsupported delivery job",
      },
      { now, maxAttempts },
    );
    return { outcome: "failed" };
  }
  const invoice = job.invoice_id
    ? await loadInvoice(db, job.account_id, job.invoice_id)
    : null;
  if (!invoice) {
    await failOutboxJob(
      db,
      job,
      {
        code: "invoice_not_found",
        transient: false,
        message: "Invoice not found",
      },
      { now, maxAttempts },
    );
    return { outcome: "failed" };
  }
  const requestId =
    payloadString(job.payload, ["requestId", "request_id"]) ?? "";
  if (invoice.status !== "accepted") {
    return failDelivery(
      db,
      job,
      invoice,
      channel,
      requestId,
      {
        code: "invalid_status",
        message: "Only accepted documents can be delivered",
        transient: false,
      },
      { now, maxAttempts },
    );
  }
  if (!invoice.xml_path || !invoice.pdf_path) {
    if (invoice.status === "accepted") {
      try {
        await enqueueOrResetOutboxJob(db, {
          accountId: job.account_id,
          invoiceId: invoice.id,
          jobType: "fetch_documents",
          dedupeKey: `docs:${invoice.id}`,
          payload: {},
          nextAttemptAt: now.toISOString(),
        });
      } catch {
        // best-effort docs fetch enqueue; delivery still fails cleanly
      }
    }
    return failDelivery(
      db,
      job,
      invoice,
      channel,
      requestId,
      {
        code: "not_ready",
        message: "Invoice documents are not stored yet",
        transient: false,
      },
      { now, maxAttempts },
    );
  }

  let moduleAvailable = true;
  try {
    const checker = deps.hasModule ?? defaultHasModule;
    moduleAvailable = (await checker(job.account_id, "dian")) === true;
  } catch {
    moduleAvailable = false;
  }
  if (!moduleAvailable) {
    return failDelivery(
      db,
      job,
      invoice,
      channel,
      requestId,
      {
        code: "module_disabled",
        message: "DIAN module is not enabled for this account",
        transient: false,
      },
      { now, maxAttempts },
    );
  }

  if (channel === "whatsapp") {
    return processWhatsappDelivery(db, job, invoice, deps, now, maxAttempts);
  }
  return processEmailDelivery(db, job, invoice, deps, now, maxAttempts);
}
