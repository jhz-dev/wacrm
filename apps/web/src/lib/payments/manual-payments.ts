// ============================================================
// payments/manual-payments — core for manual transfer / Bre-B
// payment instructions.
//
// Shared by the HTTP routes and the AI tool `create_bank_transfer_request`.
// Sequence: validate → replay by (account_id, request_id) → tenancy for
// contact/deal/conversation → pick bank account (explicit → default →
// oldest) → snapshot → insert pending (expires in 30d) → optional
// WhatsApp send through the composer core. A Meta send failure never
// reverts the created request; it returns sent:false plus the text so
// the agent can copy it manually.
//
// Never logs account numbers, ID numbers, holder names or message
// content — only ids/status/codes.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { isUniqueViolation } from "@/lib/contacts/dedupe";
import { sendMessageToConversation } from "@/lib/whatsapp/send-message";

import { resolveBankAccountForRequest } from "./bank-accounts";
import {
  isUuidString,
  MAX_AMOUNT_CENTS,
  validateManualConcept,
  type BankAccountDto,
  type BankAccountType,
  type BankIdType,
} from "./validation";

export { MAX_AMOUNT_CENTS };

export interface BankAccountSnapshot {
  bankAccountId: string;
  label: string;
  bankName: string;
  accountType: BankAccountType;
  accountNumber: string;
  idType: BankIdType;
  idNumber: string;
  holderName: string;
  breBKey: string | null;
}

export type ManualPaymentRequestStatus =
  | "pending"
  | "confirmed"
  | "rejected"
  | "expired"
  | "cancelled";

export interface ManualPaymentRequestDto {
  id: string;
  accountId: string;
  contactId: string | null;
  conversationId: string | null;
  dealId: string | null;
  bankAccountId: string | null;
  bankAccountSnapshot: BankAccountSnapshot;
  amountCents: number;
  currency: string;
  concept: string;
  status: ManualPaymentRequestStatus;
  requestId: string | null;
  createdByUserId: string | null;
  sentAt: string | null;
  expiresAt: string;
  confirmedAt: string | null;
  confirmedByUserId: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ManualPaymentRequestRow {
  id?: unknown;
  account_id?: unknown;
  contact_id?: unknown;
  conversation_id?: unknown;
  deal_id?: unknown;
  bank_account_id?: unknown;
  bank_account_snapshot?: unknown;
  amount_cents?: unknown;
  currency?: unknown;
  concept?: unknown;
  status?: unknown;
  request_id?: unknown;
  created_by_user_id?: unknown;
  sent_at?: unknown;
  expires_at?: unknown;
  confirmed_at?: unknown;
  confirmed_by_user_id?: unknown;
  rejected_at?: unknown;
  rejection_reason?: unknown;
  cancelled_at?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asSnapshot(raw: unknown): BankAccountSnapshot {
  const value =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const accountType: BankAccountType =
    value.accountType === "checking" ? "checking" : "savings";
  const idType: BankIdType = value.idType === "nit" ? "nit" : "cc";
  return {
    bankAccountId: str(value.bankAccountId),
    label: str(value.label),
    bankName: str(value.bankName),
    accountType,
    accountNumber: str(value.accountNumber),
    idType,
    idNumber: str(value.idNumber),
    holderName: str(value.holderName),
    breBKey: nullableStr(value.breBKey),
  };
}

/** Map a raw manual_payment_requests row (server-side) to its DTO. */
export function manualPaymentRequestDtoFromRow(
  raw: unknown,
): ManualPaymentRequestDto {
  return toRequestDto(
    (raw && typeof raw === "object" ? raw : {}) as ManualPaymentRequestRow,
  );
}

function toRequestDto(row: ManualPaymentRequestRow): ManualPaymentRequestDto {
  const statusRaw = str(row.status);
  const status: ManualPaymentRequestStatus =
    statusRaw === "confirmed" ||
    statusRaw === "rejected" ||
    statusRaw === "expired" ||
    statusRaw === "cancelled"
      ? statusRaw
      : "pending";
  return {
    id: str(row.id),
    accountId: str(row.account_id),
    contactId: nullableStr(row.contact_id),
    conversationId: nullableStr(row.conversation_id),
    dealId: nullableStr(row.deal_id),
    bankAccountId: nullableStr(row.bank_account_id),
    bankAccountSnapshot: asSnapshot(row.bank_account_snapshot),
    amountCents: typeof row.amount_cents === "number" ? row.amount_cents : 0,
    currency: str(row.currency) || "COP",
    concept: str(row.concept),
    status,
    requestId: nullableStr(row.request_id),
    createdByUserId: nullableStr(row.created_by_user_id),
    sentAt: nullableStr(row.sent_at),
    expiresAt: str(row.expires_at),
    confirmedAt: nullableStr(row.confirmed_at),
    confirmedByUserId: nullableStr(row.confirmed_by_user_id),
    rejectedAt: nullableStr(row.rejected_at),
    rejectionReason: nullableStr(row.rejection_reason),
    cancelledAt: nullableStr(row.cancelled_at),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function snapshotFromAccount(account: BankAccountDto): BankAccountSnapshot {
  return {
    bankAccountId: account.id,
    label: account.label,
    bankName: account.bankName,
    accountType: account.accountType,
    accountNumber: account.accountNumber,
    idType: account.idType,
    idNumber: account.idNumber,
    holderName: account.holderName,
    breBKey: account.breBKey,
  };
}

export function formatCopFromCents(amountCents: number): string {
  return new Intl.NumberFormat("es-CO", {
    style: "currency",
    currency: "COP",
    maximumFractionDigits: 0,
  }).format(amountCents / 100);
}

/** Client-facing (es-CO) payment instructions built from the snapshot. */
export function buildManualPaymentInstructionsEs(args: {
  amountCents: number;
  concept: string;
  bank: BankAccountSnapshot;
}): string {
  const { amountCents, concept, bank } = args;
  const accountTypeLabel =
    bank.accountType === "checking" ? "Corriente" : "Ahorros";
  const idTypeLabel = bank.idType === "nit" ? "NIT" : "Cédula";
  const lines = [
    "Hola, estos son los datos para tu pago por transferencia:",
    `Monto: ${formatCopFromCents(amountCents)}`,
    `Concepto: ${concept}`,
    `Banco: ${bank.bankName}`,
    `Tipo de cuenta: ${accountTypeLabel}`,
    `Número de cuenta: ${bank.accountNumber}`,
    `Titular: ${bank.holderName}`,
    `Identificación: ${idTypeLabel} ${bank.idNumber}`,
  ];
  if (bank.breBKey) {
    lines.push(`Llave Bre-B: ${bank.breBKey}`);
  }
  lines.push(
    "Cuando hagas la transferencia, envía el comprobante por este chat para confirmar tu pago.",
  );
  return lines.join("\n");
}

export interface CreateManualPaymentRequestArgs {
  db: SupabaseClient;
  accountId: string;
  userId: string;
  contactId: string;
  conversationId?: string | null;
  dealId?: string | null;
  bankAccountId?: string | null;
  amountCents: number;
  concept: string;
  requestId?: string | null;
  /** Send the instructions to the resolved conversation chat. */
  sendToChat?: boolean;
}

export type ManualPaymentFailure =
  | { status: "invalid_amount" }
  | { status: "amount_too_large" }
  | { status: "invalid_concept" }
  | { status: "invalid_request_id" }
  | { status: "config_required" }
  | { status: "contact_not_found" }
  | { status: "deal_not_found" }
  | { status: "conversation_not_found" }
  | { status: "bank_account_not_found" }
  | { status: "save_failed" };

export type CreateManualPaymentRequestResult =
  | {
      status: "created" | "replayed";
      request: ManualPaymentRequestDto;
      sent: boolean;
      instructionsText: string;
    }
  | ManualPaymentFailure;

function replayResult(
  row: ManualPaymentRequestRow,
): CreateManualPaymentRequestResult {
  const request = toRequestDto(row);
  return {
    status: "replayed",
    request,
    sent: request.sentAt != null,
    instructionsText: buildManualPaymentInstructionsEs({
      amountCents: request.amountCents,
      concept: request.concept,
      bank: request.bankAccountSnapshot,
    }),
  };
}

async function replayByRequestId(
  db: SupabaseClient,
  accountId: string,
  requestId: string,
): Promise<CreateManualPaymentRequestResult | undefined> {
  const { data, error } = await db
    .from("manual_payment_requests")
    .select("*")
    .eq("account_id", accountId)
    .eq("request_id", requestId)
    .maybeSingle();
  if (error) {
    console.error(
      "[payments createManualPaymentRequest] replay lookup failed:",
      JSON.stringify({ accountId, code: "replay_lookup_failed" }),
    );
    return undefined;
  }
  if (!data) return undefined;
  return replayResult(data as ManualPaymentRequestRow);
}

export async function createManualPaymentRequest(
  args: CreateManualPaymentRequestArgs,
): Promise<CreateManualPaymentRequestResult> {
  const {
    db,
    accountId,
    userId,
    contactId,
    conversationId = null,
    dealId = null,
    bankAccountId = null,
    amountCents,
    concept,
    requestId = null,
    sendToChat = false,
  } = args;

  if (
    typeof amountCents !== "number" ||
    !Number.isInteger(amountCents) ||
    amountCents <= 0
  ) {
    return { status: "invalid_amount" };
  }
  if (amountCents > MAX_AMOUNT_CENTS) {
    return { status: "amount_too_large" };
  }
  const safeConcept = validateManualConcept(concept);
  if (!safeConcept) {
    return { status: "invalid_concept" };
  }
  if (requestId !== null && !isUuidString(requestId)) {
    return { status: "invalid_request_id" };
  }

  if (requestId) {
    const replay = await replayByRequestId(db, accountId, requestId);
    if (replay) return replay;
  }

  const { data: contact } = await db
    .from("contacts")
    .select("id")
    .eq("id", contactId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (!contact) {
    return { status: "contact_not_found" };
  }

  if (dealId) {
    const { data: deal } = await db
      .from("deals")
      .select("id")
      .eq("id", dealId)
      .eq("account_id", accountId)
      .eq("contact_id", contactId)
      .maybeSingle();
    if (!deal) {
      return { status: "deal_not_found" };
    }
  }

  let resolvedConversationId: string | null = null;
  if (conversationId) {
    const { data: conv } = await db
      .from("conversations")
      .select("id")
      .eq("id", conversationId)
      .eq("account_id", accountId)
      .eq("contact_id", contactId)
      .maybeSingle();
    if (!conv) {
      return { status: "conversation_not_found" };
    }
    resolvedConversationId = str((conv as { id?: unknown }).id);
  } else {
    const { data: conv } = await db
      .from("conversations")
      .select("id")
      .eq("contact_id", contactId)
      .eq("account_id", accountId)
      .maybeSingle();
    resolvedConversationId = conv ? str((conv as { id?: unknown }).id) : null;
  }

  const bankResult = await resolveBankAccountForRequest(
    db,
    accountId,
    bankAccountId,
  );
  if (!bankResult.ok) return { status: "save_failed" };
  if (bankResult.explicitMissing) return { status: "bank_account_not_found" };
  if (!bankResult.account) return { status: "config_required" };
  const snapshot = snapshotFromAccount(bankResult.account);

  const instructionsText = buildManualPaymentInstructionsEs({
    amountCents,
    concept: safeConcept,
    bank: snapshot,
  });

  const localId = crypto.randomUUID();
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAtIso = new Date(
    now.getTime() + 30 * 24 * 60 * 60 * 1000,
  ).toISOString();

  const { data: inserted, error: insertError } = await db
    .from("manual_payment_requests")
    .insert({
      id: localId,
      account_id: accountId,
      contact_id: contactId,
      conversation_id: resolvedConversationId,
      deal_id: dealId,
      bank_account_id: bankResult.account.id,
      bank_account_snapshot: snapshot,
      amount_cents: amountCents,
      currency: "COP",
      concept: safeConcept,
      status: "pending",
      request_id: requestId,
      created_by_user_id: userId,
      sent_at: null,
      expires_at: expiresAtIso,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .select("*")
    .maybeSingle();

  if (insertError || !inserted) {
    if (requestId && isUniqueViolation(insertError)) {
      const replay = await replayByRequestId(db, accountId, requestId);
      if (replay) return replay;
    }
    console.error(
      "[payments createManualPaymentRequest] insert failed:",
      JSON.stringify({ accountId, requestId: localId, code: "insert_failed" }),
    );
    return { status: "save_failed" };
  }

  const created = toRequestDto(inserted as ManualPaymentRequestRow);

  let sent = false;
  if (sendToChat && resolvedConversationId) {
    try {
      await sendMessageToConversation(db, accountId, {
        conversationId: resolvedConversationId,
        messageType: "text",
        contentText: instructionsText,
        senderId: userId,
      });
      sent = true;
      const sentAt = new Date().toISOString();
      const { error: sentErr } = await db
        .from("manual_payment_requests")
        .update({ sent_at: sentAt, updated_at: sentAt })
        .eq("id", localId)
        .eq("account_id", accountId);
      if (sentErr) {
        console.error(
          "[payments createManualPaymentRequest] sent_at update failed:",
          JSON.stringify({ accountId, requestId: localId, code: "sent_at_failed" }),
        );
      } else {
        created.sentAt = sentAt;
        created.updatedAt = sentAt;
      }
    } catch (err) {
      const code =
        typeof (err as { code?: unknown })?.code === "string"
          ? (err as { code: string }).code
          : err instanceof Error
            ? err.name
            : "error";
      console.error(
        "[payments createManualPaymentRequest] chat send failed:",
        JSON.stringify({
          accountId,
          requestId: localId,
          conversationId: resolvedConversationId,
          code,
        }),
      );
    }
  }

  return {
    status: "created",
    request: created,
    sent,
    instructionsText,
  };
}

const MANUAL_REQUEST_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "confirmed",
  "rejected",
  "expired",
  "cancelled",
]);

export function isManualPaymentStatus(
  value: unknown,
): value is ManualPaymentRequestStatus {
  return typeof value === "string" && MANUAL_REQUEST_STATUSES.has(value);
}

export type ManualPaymentListResult =
  | { ok: true; requests: ManualPaymentRequestDto[] }
  | { ok: false; status: "load_failed" };

export async function listManualRequests(
  db: SupabaseClient,
  args: {
    accountId: string;
    contactId?: string | null;
    conversationId?: string | null;
    status?: ManualPaymentRequestStatus | null;
    limit?: number;
  },
): Promise<ManualPaymentListResult> {
  const limit = Math.max(
    1,
    Math.min(Math.floor(args.limit ?? 50), 100),
  );
  let query = db
    .from("manual_payment_requests")
    .select("*")
    .eq("account_id", args.accountId);
  if (args.contactId) query = query.eq("contact_id", args.contactId);
  if (args.conversationId) {
    query = query.eq("conversation_id", args.conversationId);
  }
  if (args.status) query = query.eq("status", args.status);
  const { data, error } = await query
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) return { ok: false, status: "load_failed" };
  const rows = Array.isArray(data) ? (data as ManualPaymentRequestRow[]) : [];
  return { ok: true, requests: rows.map(toRequestDto) };
}

export type ManualPaymentGetResult =
  | { ok: true; request: ManualPaymentRequestDto | null }
  | { ok: false; status: "load_failed" };

export async function getManualRequest(
  db: SupabaseClient,
  accountId: string,
  id: string,
): Promise<ManualPaymentGetResult> {
  const { data, error } = await db
    .from("manual_payment_requests")
    .select("*")
    .eq("id", id)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) return { ok: false, status: "load_failed" };
  return {
    ok: true,
    request: data ? toRequestDto(data as ManualPaymentRequestRow) : null,
  };
}

export type ManualPaymentCancelResult =
  | { ok: true; request: ManualPaymentRequestDto }
  | { ok: false; status: "not_found" | "invalid_status" | "load_failed" | "save_failed" };

export async function cancelManualRequest(
  db: SupabaseClient,
  args: { accountId: string; id: string },
): Promise<ManualPaymentCancelResult> {
  const current = await getManualRequest(db, args.accountId, args.id);
  if (!current.ok) return { ok: false, status: "load_failed" };
  if (!current.request) return { ok: false, status: "not_found" };
  if (current.request.status !== "pending") {
    return { ok: false, status: "invalid_status" };
  }
  const nowIso = new Date().toISOString();
  const { data, error } = await db
    .from("manual_payment_requests")
    .update({ status: "cancelled", cancelled_at: nowIso, updated_at: nowIso })
    .eq("id", args.id)
    .eq("account_id", args.accountId)
    .eq("status", "pending")
    .select("*")
    .maybeSingle();
  if (error) return { ok: false, status: "save_failed" };
  if (!data) return { ok: false, status: "invalid_status" };
  return { ok: true, request: toRequestDto(data as ManualPaymentRequestRow) };
}
