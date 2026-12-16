// ============================================================
// dian/invoices.ts — account-scoped invoice draft domain.
//
// Draft creation/update always recomputes line and invoice totals
// server-side from integer cents/micros (never trusts client totals).
// Links (contact/deal/conversation/payment_link) are verified inside
// the account. Idempotency keys are unique per account and replays
// return the existing draft without duplicating rows.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { getDianConfig } from "./config";
import { getContactProfile } from "./contact-profiles";
import {
  parseDecimalToCents,
  parseQuantityToMicros,
  rateBpFromPercent,
} from "./money";
import { enqueueOrResetOutboxJob } from "./outbox";
import {
  calculateInvoiceTotals,
  normalizeWithholdingRates,
  type InvoiceLineInput,
} from "./tax";
import {
  hasValidationErrors,
  validateInvoiceDraft,
  validateInvoiceForIssue,
  validateInvoiceLineInput,
  type ContactProfileValidationInput,
  type IssueInvoiceSubjectConfig,
} from "./validation";
import {
  DIAN_DOCUMENT_TYPES,
  DIAN_INVOICE_SOURCES,
  DIAN_INVOICE_STATUSES,
  DIAN_TAX_TYPES,
  DianError,
  type DianConfigView,
  type DianContactProfileRow,
  type DianDocumentType,
  type DianEventRow,
  type DianInvoiceItemRow,
  type DianInvoiceRow,
  type DianInvoiceSource,
  type DianInvoiceStatus,
  type DianInvoiceWithItems,
  type DianOutboxRow,
  type DianProviderName,
  type DianTaxType,
  type DianWithholdingRates,
  type ValidationIssue,
} from "./types";
import type { DianInvoiceTotals } from "./provider/totals";

const SOURCE_SET: ReadonlySet<string> = new Set(DIAN_INVOICE_SOURCES);
const TAX_TYPE_SET: ReadonlySet<string> = new Set(DIAN_TAX_TYPES);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface InvoiceDraftItemInput {
  description: string;
  itemCode?: string | null;
  unitCode?: string | null;
  quantity?: string | number;
  quantityMicros?: number;
  unitPriceCents?: number;
  unitPrice?: string | number;
  discountCents?: number;
  taxType?: DianTaxType;
  taxRateBp?: number;
  taxRatePercent?: string | number;
}

export interface CreateInvoiceDraftInput {
  contactId?: string | null;
  dealId?: string | null;
  conversationId?: string | null;
  paymentLinkId?: string | null;
  documentType?: DianDocumentType;
  issueDate?: string;
  notes?: string | null;
  items: InvoiceDraftItemInput[];
  withholdingRates?: DianWithholdingRates;
  idempotencyKey: string;
  source?: DianInvoiceSource;
}

export interface UpdateInvoiceDraftInput {
  contactId?: string | null;
  dealId?: string | null;
  conversationId?: string | null;
  paymentLinkId?: string | null;
  issueDate?: string;
  notes?: string | null;
  items?: InvoiceDraftItemInput[];
  withholdingRates?: DianWithholdingRates;
}

export interface CreateCreditNoteDraftInput {
  reason: string;
  items?: InvoiceDraftItemInput[];
  withholdingRates?: DianWithholdingRates;
  idempotencyKey: string;
  issueDate?: string;
  notes?: string | null;
}

export interface CreateCreditNoteDraftResult extends DianInvoiceWithItems {
  replayed: boolean;
}

export interface CreateInvoiceDraftResult extends DianInvoiceWithItems {
  replayed: boolean;
}

function todayInBogota(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function normalizeIdempotencyKey(value: unknown): string {
  if (typeof value !== "string") {
    throw new DianError("invalid_idempotency_key", "Idempotency key is required");
  }
  const key = value.trim();
  if (key.length < 1 || key.length > 120) {
    throw new DianError(
      "invalid_idempotency_key",
      "Idempotency key must be 1..120 characters",
    );
  }
  return key;
}

function normalizeDraftItem(
  input: InvoiceDraftItemInput,
  index: number,
): InvoiceLineInput {
  if (!input || typeof input !== "object") {
    throw new DianError("items_required", "Invalid invoice item");
  }
  if (typeof input.description !== "string") {
    throw new DianError("invalid_description", "Item description is required");
  }
  const description = input.description.trim();
  const itemCode =
    input.itemCode === undefined || input.itemCode === null
      ? null
      : String(input.itemCode).trim() || null;
  const unitCode =
    input.unitCode === undefined || input.unitCode === null
      ? "94"
      : String(input.unitCode).trim() || "94";

  let quantityMicros: number;
  if (input.quantityMicros !== undefined) {
    if (
      typeof input.quantityMicros !== "number" ||
      !Number.isSafeInteger(input.quantityMicros) ||
      input.quantityMicros <= 0
    ) {
      throw new DianError("invalid_quantity", "Invalid item quantity");
    }
    quantityMicros = input.quantityMicros;
  } else if (input.quantity !== undefined) {
    const parsed = parseQuantityToMicros(input.quantity);
    if (parsed === null || parsed <= 0) {
      throw new DianError("invalid_quantity", "Invalid item quantity");
    }
    quantityMicros = parsed;
  } else {
    throw new DianError("invalid_quantity", "Item quantity is required");
  }

  let unitPriceCents: number;
  if (input.unitPriceCents !== undefined) {
    if (
      typeof input.unitPriceCents !== "number" ||
      !Number.isSafeInteger(input.unitPriceCents) ||
      input.unitPriceCents < 0
    ) {
      throw new DianError("invalid_amount", "Invalid unit price");
    }
    unitPriceCents = input.unitPriceCents;
  } else if (input.unitPrice !== undefined) {
    const parsed = parseDecimalToCents(input.unitPrice);
    if (parsed === null || parsed < 0) {
      throw new DianError("invalid_amount", "Invalid unit price");
    }
    unitPriceCents = parsed;
  } else {
    throw new DianError("invalid_amount", "Item unit price is required");
  }

  const discountCents = input.discountCents ?? 0;
  if (
    typeof discountCents !== "number" ||
    !Number.isSafeInteger(discountCents) ||
    discountCents < 0
  ) {
    throw new DianError("invalid_discount", "Invalid item discount");
  }

  const taxType = (input.taxType ?? "iva") as DianTaxType;
  if (!TAX_TYPE_SET.has(taxType)) {
    throw new DianError("invalid_tax_type", "Unsupported tax type");
  }
  let taxRateBp: number;
  if (input.taxRateBp !== undefined) {
    if (
      typeof input.taxRateBp !== "number" ||
      !Number.isSafeInteger(input.taxRateBp) ||
      input.taxRateBp < 0 ||
      input.taxRateBp > 10_000
    ) {
      throw new DianError("invalid_tax_rate", "Invalid tax rate");
    }
    taxRateBp = input.taxRateBp;
  } else if (input.taxRatePercent !== undefined) {
    const parsed = rateBpFromPercent(input.taxRatePercent);
    if (parsed === null) {
      throw new DianError("invalid_tax_rate", "Invalid tax rate");
    }
    taxRateBp = parsed;
  } else {
    taxRateBp = taxType === "iva" ? 1900 : 0;
  }

  const line: InvoiceLineInput = {
    description,
    itemCode,
    unitCode,
    quantityMicros,
    unitPriceCents,
    discountCents,
    taxType,
    taxRateBp,
  };
  const issues = validateInvoiceLineInput(line, index);
  if (hasValidationErrors(issues)) {
    throw new DianError(issues[0].code, "Invalid invoice item", { issues });
  }
  return line;
}

function normalizeDraftItems(
  items: readonly InvoiceDraftItemInput[] | null | undefined,
): InvoiceLineInput[] {
  if (!Array.isArray(items) || items.length === 0) {
    throw new DianError("items_required", "At least one invoice item is required");
  }
  return items.map((item, index) => normalizeDraftItem(item, index));
}

function validateDraftOrThrow(input: {
  issueDate: string;
  notes: string | null;
  items: readonly InvoiceLineInput[];
  withholdingRates: DianWithholdingRates;
}): void {
  const issues = validateInvoiceDraft({
    documentType: "invoice",
    currency: "COP",
    issueDate: input.issueDate,
    notes: input.notes,
    items: input.items,
    withholdingRates: input.withholdingRates,
  });
  if (hasValidationErrors(issues)) {
    throw new DianError(issues[0].code, "Invalid invoice draft", { issues });
  }
}

function rowsToLineInputs(
  items: readonly DianInvoiceItemRow[],
): InvoiceLineInput[] {
  return items
    .slice()
    .sort((a, b) => a.line_number - b.line_number)
    .map((item) => ({
      description: item.description,
      itemCode: item.item_code,
      unitCode: item.unit_code,
      quantityMicros: item.quantity_micros,
      unitPriceCents: item.unit_price_cents,
      discountCents: item.discount_cents,
      taxType: item.tax_type,
      taxRateBp: item.tax_rate_bp,
    }));
}

function buildItemRows(
  accountId: string,
  invoiceId: string,
  lines: ReturnType<typeof calculateInvoiceTotals>["lines"],
): Record<string, unknown>[] {
  return lines.map((line) => ({
    account_id: accountId,
    invoice_id: invoiceId,
    line_number: line.lineNumber,
    description: line.description,
    item_code: line.itemCode,
    unit_code: line.unitCode,
    quantity_micros: line.quantityMicros,
    unit_price_cents: line.unitPriceCents,
    gross_cents: line.grossCents,
    discount_cents: line.discountCents,
    tax_base_cents: line.taxBaseCents,
    tax_type: line.taxType,
    tax_rate_bp: line.taxRateBp,
    tax_cents: line.taxCents,
    line_total_cents: line.lineTotalCents,
  }));
}

async function findByIdempotency(
  db: SupabaseClient,
  accountId: string,
  idempotencyKey: string,
): Promise<DianInvoiceRow | null> {
  const { data, error } = await db
    .from("dian_invoices")
    .select("*")
    .eq("account_id", accountId)
    .eq("idempotency_key", idempotencyKey)
    .maybeSingle();
  if (error) {
    throw new DianError("invoice_read_failed", "Could not read invoice", {
      transient: true,
    });
  }
  return (data as DianInvoiceRow | null) ?? null;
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

async function loadInvoiceItems(
  db: SupabaseClient,
  accountId: string,
  invoiceId: string,
): Promise<DianInvoiceItemRow[]> {
  const { data, error } = await db
    .from("dian_invoice_items")
    .select("*")
    .eq("account_id", accountId)
    .eq("invoice_id", invoiceId)
    .order("line_number", { ascending: true });
  if (error) {
    throw new DianError("invoice_read_failed", "Could not read invoice items", {
      transient: true,
    });
  }
  return (data as DianInvoiceItemRow[] | null) ?? [];
}

async function recordEvent(
  db: SupabaseClient,
  accountId: string,
  invoiceId: string,
  eventType: string,
  payload: Record<string, unknown>,
): Promise<void> {
  // Best-effort audit: an event write failure must not lose the draft.
  try {
    await db.from("dian_events").insert({
      account_id: accountId,
      invoice_id: invoiceId,
      event_type: eventType,
      payload,
    });
  } catch {
    // ignore
  }
}

async function assertContactInAccount(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
): Promise<void> {
  const { data, error } = await db
    .from("contacts")
    .select("id")
    .eq("id", contactId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) {
    throw new DianError("contact_lookup_failed", "Could not verify contact", {
      transient: true,
    });
  }
  if (!data) throw new DianError("contact_not_found", "Contact does not exist");
}

async function assertDealInAccount(
  db: SupabaseClient,
  accountId: string,
  dealId: string,
): Promise<string | null> {
  const { data, error } = await db
    .from("deals")
    .select("id, contact_id")
    .eq("id", dealId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) {
    throw new DianError("deal_lookup_failed", "Could not verify deal", {
      transient: true,
    });
  }
  if (!data) throw new DianError("deal_not_found", "Deal does not exist");
  const record = data as { id?: string; contact_id?: string | null };
  return typeof record.contact_id === "string" ? record.contact_id : null;
}

async function assertConversationInAccount(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
): Promise<void> {
  const { data, error } = await db
    .from("conversations")
    .select("id")
    .eq("id", conversationId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) {
    throw new DianError(
      "conversation_lookup_failed",
      "Could not verify conversation",
      { transient: true },
    );
  }
  if (!data) {
    throw new DianError("conversation_not_found", "Conversation does not exist");
  }
}

async function assertPaymentLinkInAccount(
  db: SupabaseClient,
  accountId: string,
  paymentLinkId: string,
): Promise<void> {
  const { data, error } = await db
    .from("payment_links")
    .select("id")
    .eq("id", paymentLinkId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) {
    throw new DianError(
      "payment_link_lookup_failed",
      "Could not verify payment link",
      { transient: true },
    );
  }
  if (!data) {
    throw new DianError("payment_link_not_found", "Payment link does not exist");
  }
}

export async function getInvoiceWithItems(
  db: SupabaseClient,
  accountId: string,
  invoiceId: string,
): Promise<DianInvoiceWithItems | null> {
  const invoice = await loadInvoice(db, accountId, invoiceId);
  if (!invoice) return null;
  const items = await loadInvoiceItems(db, accountId, invoiceId);
  return { invoice, items };
}

export async function getInvoice(
  db: SupabaseClient,
  accountId: string,
  invoiceId: string,
): Promise<DianInvoiceRow | null> {
  return loadInvoice(db, accountId, invoiceId);
}

export async function createInvoiceDraft(
  db: SupabaseClient,
  accountId: string,
  actorId: string | null,
  input: CreateInvoiceDraftInput,
): Promise<CreateInvoiceDraftResult> {
  if (!accountId) throw new DianError("invalid_account", "Account is required");
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);

  const existing = await findByIdempotency(db, accountId, idempotencyKey);
  if (existing) {
    const items = await loadInvoiceItems(db, accountId, existing.id);
    return { invoice: existing, items, replayed: true };
  }

  if (input.documentType !== undefined && input.documentType !== "invoice") {
    throw new DianError(
      "unsupported_document_type",
      "Credit notes are created through the credit-note flow",
    );
  }
  const source = input.source ?? "manual";
  if (!SOURCE_SET.has(source)) {
    throw new DianError("invalid_source", "Invalid invoice source");
  }

  let contactId = input.contactId ?? null;
  if (input.dealId) {
    const dealContact = await assertDealInAccount(db, accountId, input.dealId);
    if (!contactId && dealContact) contactId = dealContact;
  }
  if (contactId) await assertContactInAccount(db, accountId, contactId);
  if (input.conversationId) {
    await assertConversationInAccount(db, accountId, input.conversationId);
  }
  if (input.paymentLinkId) {
    await assertPaymentLinkInAccount(db, accountId, input.paymentLinkId);
  }

  const issueDate = input.issueDate?.trim() || todayInBogota();
  if (!isValidIsoDate(issueDate)) {
    throw new DianError("invalid_date", "Invalid issue date");
  }
  const notes =
    input.notes === undefined || input.notes === null
      ? null
      : input.notes.trim() || null;
  const items = normalizeDraftItems(input.items);
  const withholdingRates = input.withholdingRates ?? {};
  validateDraftOrThrow({ issueDate, notes, items, withholdingRates });
  const calculation = calculateInvoiceTotals(items, withholdingRates);
  const normalizedRates = normalizeWithholdingRates(withholdingRates);
  const nowIso = new Date().toISOString();

  const invoiceInsert = {
    account_id: accountId,
    document_type: "invoice",
    status: "draft",
    contact_id: contactId,
    deal_id: input.dealId ?? null,
    conversation_id: input.conversationId ?? null,
    payment_link_id: input.paymentLinkId ?? null,
    issue_date: issueDate,
    currency: "COP",
    subtotal_cents: calculation.totals.subtotalCents,
    discounts_cents: calculation.totals.discountsCents,
    iva_cents: calculation.totals.ivaCents,
    inc_cents: calculation.totals.incCents,
    ica_cents: calculation.totals.icaCents,
    tax_total_cents: calculation.totals.taxTotalCents,
    withholding_income_cents: calculation.totals.withholdingIncomeCents,
    withholding_iva_cents: calculation.totals.withholdingIvaCents,
    withholding_ica_cents: calculation.totals.withholdingIcaCents,
    withholding_total_cents: calculation.totals.withholdingTotalCents,
    total_cents: calculation.totals.totalCents,
    withholding_rates: normalizedRates,
    notes,
    source,
    idempotency_key: idempotencyKey,
    created_by: actorId,
    created_at: nowIso,
    updated_at: nowIso,
  };

  const { data: insertedInvoice, error: invoiceError } = await db
    .from("dian_invoices")
    .insert(invoiceInsert)
    .select("*")
    .single();
  if (invoiceError || !insertedInvoice) {
    const code =
      invoiceError &&
      typeof invoiceError === "object" &&
      "code" in invoiceError
        ? String((invoiceError as { code?: unknown }).code)
        : "";
    if (code === "23505") {
      const replay = await findByIdempotency(db, accountId, idempotencyKey);
      if (replay) {
        const itemsReplay = await loadInvoiceItems(db, accountId, replay.id);
        return { invoice: replay, items: itemsReplay, replayed: true };
      }
    }
    throw new DianError("invoice_create_failed", "Could not create draft", {
      transient: true,
    });
  }
  const invoice = insertedInvoice as DianInvoiceRow;
  const itemRows = buildItemRows(accountId, invoice.id, calculation.lines);
  const { data: insertedItems, error: itemsError } = await db
    .from("dian_invoice_items")
    .insert(itemRows)
    .select("*");
  if (itemsError) {
    await db
      .from("dian_invoices")
      .delete()
      .eq("id", invoice.id)
      .eq("account_id", accountId);
    throw new DianError("invoice_create_failed", "Could not create draft items", {
      transient: true,
    });
  }
  const itemsResult = Array.isArray(insertedItems)
    ? (insertedItems as DianInvoiceItemRow[]).slice().sort((a, b) => a.line_number - b.line_number)
    : await loadInvoiceItems(db, accountId, invoice.id);

  await recordEvent(db, accountId, invoice.id, "draft_created", {
    source,
    item_count: items.length,
  });

  return { invoice, items: itemsResult, replayed: false };
}

export async function createCreditNoteDraft(
  db: SupabaseClient,
  accountId: string,
  actorId: string | null,
  originalInvoiceId: string,
  input: CreateCreditNoteDraftInput,
): Promise<CreateCreditNoteDraftResult> {
  if (!accountId) throw new DianError("invalid_account", "Account is required");
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);

  const existing = await findByIdempotency(db, accountId, idempotencyKey);
  if (existing) {
    const items = await loadInvoiceItems(db, accountId, existing.id);
    return { invoice: existing, items, replayed: true };
  }

  const original = await loadInvoice(db, accountId, originalInvoiceId);
  if (!original) {
    throw new DianError("invoice_not_found", "Invoice does not exist");
  }
  if (
    original.status !== "accepted" ||
    original.document_type !== "invoice"
  ) {
    throw new DianError(
      "credit_note_requires_accepted_invoice",
      "A credit note requires an accepted invoice",
      { httpStatus: 409 },
    );
  }
  const originalCufe =
    typeof original.cufe === "string" ? original.cufe.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{96}$/.test(originalCufe)) {
    throw new DianError("invalid_cufe", "Original invoice CUFE is invalid", {
      httpStatus: 409,
    });
  }
  if (typeof input.reason !== "string" || input.reason.trim().length === 0) {
    throw new DianError(
      "credit_note_reason_required",
      "Credit note reason is required",
    );
  }
  const reason = input.reason.trim();
  if (reason.length > 500) {
    throw new DianError(
      "credit_note_reason_too_long",
      "Credit note reason is too long",
    );
  }

  const originalItems = await loadInvoiceItems(db, accountId, original.id);
  const sourceItems: InvoiceDraftItemInput[] =
    input.items !== undefined
      ? input.items
      : originalItems.map((item) => ({
          description: item.description,
          itemCode: item.item_code,
          unitCode: item.unit_code,
          quantityMicros: item.quantity_micros,
          unitPriceCents: item.unit_price_cents,
          discountCents: item.discount_cents,
          taxType: item.tax_type,
          taxRateBp: item.tax_rate_bp,
        }));

  const issueDate = input.issueDate?.trim() || todayInBogota();
  if (!isValidIsoDate(issueDate)) {
    throw new DianError("invalid_date", "Invalid issue date");
  }
  const notes =
    input.notes === undefined || input.notes === null
      ? null
      : input.notes.trim() || null;
  const items = normalizeDraftItems(sourceItems);
  const withholdingRates =
    input.withholdingRates ?? original.withholding_rates ?? {};
  validateDraftOrThrow({ issueDate, notes, items, withholdingRates });
  const calculation = calculateInvoiceTotals(items, withholdingRates);
  if (calculation.totals.totalCents <= 0) {
    throw new DianError("invalid_amount", "Credit note total must be positive");
  }
  if (calculation.totals.totalCents > original.total_cents) {
    throw new DianError(
      "credit_note_exceeds_original",
      "Credit note exceeds the original invoice total",
      { httpStatus: 409 },
    );
  }
  const normalizedRates = normalizeWithholdingRates(withholdingRates);
  const nowIso = new Date().toISOString();

  const invoiceInsert = {
    account_id: accountId,
    document_type: "credit_note",
    status: "draft",
    contact_id: original.contact_id,
    deal_id: original.deal_id,
    conversation_id: original.conversation_id,
    payment_link_id: null,
    referred_invoice_id: original.id,
    referred_cufe: originalCufe,
    credit_note_reason: reason,
    issue_date: issueDate,
    currency: "COP",
    subtotal_cents: calculation.totals.subtotalCents,
    discounts_cents: calculation.totals.discountsCents,
    iva_cents: calculation.totals.ivaCents,
    inc_cents: calculation.totals.incCents,
    ica_cents: calculation.totals.icaCents,
    tax_total_cents: calculation.totals.taxTotalCents,
    withholding_income_cents: calculation.totals.withholdingIncomeCents,
    withholding_iva_cents: calculation.totals.withholdingIvaCents,
    withholding_ica_cents: calculation.totals.withholdingIcaCents,
    withholding_total_cents: calculation.totals.withholdingTotalCents,
    total_cents: calculation.totals.totalCents,
    withholding_rates: normalizedRates,
    notes,
    source: "manual",
    idempotency_key: idempotencyKey,
    created_by: actorId,
    created_at: nowIso,
    updated_at: nowIso,
  };

  const { data: insertedInvoice, error: invoiceError } = await db
    .from("dian_invoices")
    .insert(invoiceInsert)
    .select("*")
    .single();
  if (invoiceError || !insertedInvoice) {
    const code =
      invoiceError &&
      typeof invoiceError === "object" &&
      "code" in invoiceError
        ? String((invoiceError as { code?: unknown }).code)
        : "";
    if (code === "23505") {
      const replay = await findByIdempotency(db, accountId, idempotencyKey);
      if (replay) {
        const replayItems = await loadInvoiceItems(db, accountId, replay.id);
        return { invoice: replay, items: replayItems, replayed: true };
      }
    }
    throw new DianError(
      "invoice_create_failed",
      "Could not create credit note draft",
      { transient: true },
    );
  }
  const creditNote = insertedInvoice as DianInvoiceRow;
  const itemRows = buildItemRows(accountId, creditNote.id, calculation.lines);
  const { data: insertedItems, error: itemsError } = await db
    .from("dian_invoice_items")
    .insert(itemRows)
    .select("*");
  if (itemsError) {
    await db
      .from("dian_invoices")
      .delete()
      .eq("id", creditNote.id)
      .eq("account_id", accountId);
    throw new DianError(
      "invoice_create_failed",
      "Could not create credit note items",
      { transient: true },
    );
  }
  const itemsResult = Array.isArray(insertedItems)
    ? (insertedItems as DianInvoiceItemRow[])
        .slice()
        .sort((a, b) => a.line_number - b.line_number)
    : await loadInvoiceItems(db, accountId, creditNote.id);

  await recordEvent(db, accountId, creditNote.id, "draft_created", {
    source: "manual",
    item_count: items.length,
    credit_note: true,
    referred_invoice_id: original.id,
  });

  return { invoice: creditNote, items: itemsResult, replayed: false };
}

export async function updateInvoiceDraft(
  db: SupabaseClient,
  accountId: string,
  actorId: string | null,
  invoiceId: string,
  input: UpdateInvoiceDraftInput,
): Promise<DianInvoiceWithItems> {
  void actorId;
  if (!accountId) throw new DianError("invalid_account", "Account is required");
  const existing = await loadInvoice(db, accountId, invoiceId);
  if (!existing) throw new DianError("invoice_not_found", "Invoice does not exist");
  if (existing.status !== "draft") {
    throw new DianError("invoice_not_draft", "Only draft invoices can be edited");
  }
  const existingItems = await loadInvoiceItems(db, accountId, invoiceId);

  let contactId = existing.contact_id;
  if (input.contactId !== undefined) {
    contactId = input.contactId;
    if (contactId) await assertContactInAccount(db, accountId, contactId);
  }
  let dealId = existing.deal_id;
  if (input.dealId !== undefined) {
    dealId = input.dealId;
    if (dealId) {
      const dealContact = await assertDealInAccount(db, accountId, dealId);
      if (!contactId && dealContact) {
        contactId = dealContact;
        await assertContactInAccount(db, accountId, contactId);
      }
    }
  }
  let conversationId = existing.conversation_id;
  if (input.conversationId !== undefined) {
    conversationId = input.conversationId;
    if (conversationId) {
      await assertConversationInAccount(db, accountId, conversationId);
    }
  }
  let paymentLinkId = existing.payment_link_id;
  if (input.paymentLinkId !== undefined) {
    paymentLinkId = input.paymentLinkId;
    if (paymentLinkId) {
      await assertPaymentLinkInAccount(db, accountId, paymentLinkId);
    }
  }

  const issueDate =
    input.issueDate !== undefined ? input.issueDate.trim() : existing.issue_date;
  if (!isValidIsoDate(issueDate)) {
    throw new DianError("invalid_date", "Invalid issue date");
  }
  const notes =
    input.notes !== undefined
      ? input.notes === null
        ? null
        : input.notes.trim() || null
      : existing.notes;
  const items =
    input.items !== undefined
      ? normalizeDraftItems(input.items)
      : rowsToLineInputs(existingItems);
  if (items.length === 0) {
    throw new DianError("items_required", "At least one invoice item is required");
  }
  const withholdingRates =
    input.withholdingRates !== undefined
      ? input.withholdingRates
      : existing.withholding_rates ?? {};
  validateDraftOrThrow({ issueDate, notes, items, withholdingRates });
  const calculation = calculateInvoiceTotals(items, withholdingRates);
  const normalizedRates = normalizeWithholdingRates(withholdingRates);
  const nowIso = new Date().toISOString();

  const { error: updateError } = await db
    .from("dian_invoices")
    .update({
      contact_id: contactId,
      deal_id: dealId,
      conversation_id: conversationId,
      payment_link_id: paymentLinkId,
      issue_date: issueDate,
      notes,
      subtotal_cents: calculation.totals.subtotalCents,
      discounts_cents: calculation.totals.discountsCents,
      iva_cents: calculation.totals.ivaCents,
      inc_cents: calculation.totals.incCents,
      ica_cents: calculation.totals.icaCents,
      tax_total_cents: calculation.totals.taxTotalCents,
      withholding_income_cents: calculation.totals.withholdingIncomeCents,
      withholding_iva_cents: calculation.totals.withholdingIvaCents,
      withholding_ica_cents: calculation.totals.withholdingIcaCents,
      withholding_total_cents: calculation.totals.withholdingTotalCents,
      total_cents: calculation.totals.totalCents,
      withholding_rates: normalizedRates,
      updated_at: nowIso,
    })
    .eq("id", invoiceId)
    .eq("account_id", accountId);
  if (updateError) {
    throw new DianError("invoice_update_failed", "Could not update draft", {
      transient: true,
    });
  }

  if (input.items !== undefined) {
    const { error: deleteError } = await db
      .from("dian_invoice_items")
      .delete()
      .eq("invoice_id", invoiceId)
      .eq("account_id", accountId);
    if (deleteError) {
      throw new DianError("invoice_update_failed", "Could not replace draft items", {
        transient: true,
      });
    }
    const { error: insertError } = await db
      .from("dian_invoice_items")
      .insert(buildItemRows(accountId, invoiceId, calculation.lines))
      .select("*");
    if (insertError) {
      throw new DianError("invoice_update_failed", "Could not replace draft items", {
        transient: true,
      });
    }
  }

  await recordEvent(db, accountId, invoiceId, "draft_updated", {
    item_count: items.length,
  });

  const updated = await loadInvoice(db, accountId, invoiceId);
  if (!updated) {
    throw new DianError("invoice_update_failed", "Could not update draft", {
      transient: true,
    });
  }
  const updatedItems = await loadInvoiceItems(db, accountId, invoiceId);
  return { invoice: updated, items: updatedItems };
}

export async function cancelInvoiceDraft(
  db: SupabaseClient,
  accountId: string,
  actorId: string | null,
  invoiceId: string,
): Promise<DianInvoiceRow> {
  void actorId;
  if (!accountId) throw new DianError("invalid_account", "Account is required");
  const existing = await loadInvoice(db, accountId, invoiceId);
  if (!existing) throw new DianError("invoice_not_found", "Invoice does not exist");
  if (existing.status !== "draft") {
    throw new DianError(
      "invoice_not_draft",
      "Only draft invoices can be cancelled",
    );
  }
  const nowIso = new Date().toISOString();
  const { error } = await db
    .from("dian_invoices")
    .update({
      status: "cancelled",
      cancelled_at: nowIso,
      updated_at: nowIso,
    })
    .eq("id", invoiceId)
    .eq("account_id", accountId);
  if (error) {
    throw new DianError("invoice_update_failed", "Could not cancel draft", {
      transient: true,
    });
  }
  const updated = await loadInvoice(db, accountId, invoiceId);
  if (!updated) {
    throw new DianError("invoice_update_failed", "Could not cancel draft", {
      transient: true,
    });
  }
  return updated;
}

export function isInvoiceEditableStatus(status: DianInvoiceStatus): boolean {
  return status === "draft";
}

export function isInvoiceIssuedStatus(status: DianInvoiceStatus): boolean {
  return status === "queued" || status === "submitted" || status === "accepted";
}

export function isInvoiceTerminalStatus(status: DianInvoiceStatus): boolean {
  return status === "accepted" || status === "rejected" || status === "cancelled";
}

export function canRetryInvoice(
  invoice: Pick<DianInvoiceRow, "status" | "error_code">,
  options: { isAdmin?: boolean } = {},
): boolean {
  if (invoice.status !== "failed") return false;
  if (invoice.error_code === "submission_uncertain") {
    return options.isAdmin === true;
  }
  return true;
}

const ALLOWED_STATUS_TRANSITIONS: Readonly<
  Record<DianInvoiceStatus, readonly DianInvoiceStatus[]>
> = {
  draft: ["queued", "cancelled"],
  queued: ["submitted", "accepted", "rejected", "failed"],
  submitted: ["accepted", "rejected", "failed"],
  accepted: [],
  rejected: [],
  cancelled: [],
  failed: ["queued", "submitted", "accepted", "rejected"],
};

export function canTransitionInvoiceStatus(
  from: DianInvoiceStatus,
  to: DianInvoiceStatus,
): boolean {
  if (from === to) return true;
  return ALLOWED_STATUS_TRANSITIONS[from]?.includes(to) ?? false;
}

// ============================================================
// List / detail / delete
// ============================================================

export const DEFAULT_INVOICE_LIST_LIMIT = 50;
export const MAX_INVOICE_LIST_LIMIT = 100;

export interface ListInvoicesFilters {
  status?: DianInvoiceStatus[];
  documentType?: DianDocumentType;
  contactId?: string;
  dealId?: string;
  from?: string;
  to?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface ListInvoicesResult {
  invoices: DianInvoiceRow[];
  limit: number;
  offset: number;
  next_offset: number | null;
}

const INVOICE_STATUS_SET: ReadonlySet<string> = new Set(DIAN_INVOICE_STATUSES);
const DOCUMENT_TYPE_SET: ReadonlySet<string> = new Set(DIAN_DOCUMENT_TYPES);

function sanitizeInvoiceSearch(raw: string): string {
  return raw.replace(/[,()*%\\]/g, " ").replace(/\s+/g, " ").trim();
}

export async function listInvoices(
  db: SupabaseClient,
  accountId: string,
  filters: ListInvoicesFilters = {},
): Promise<ListInvoicesResult> {
  if (!accountId) throw new DianError("invalid_account", "Account is required");
  if (filters.documentType && !DOCUMENT_TYPE_SET.has(filters.documentType)) {
    throw new DianError("invalid_filters", "Invalid document type filter");
  }
  if (filters.status) {
    for (const status of filters.status) {
      if (!INVOICE_STATUS_SET.has(status)) {
        throw new DianError("invalid_filters", "Invalid status filter");
      }
    }
  }
  const limit = Math.max(
    1,
    Math.min(
      Math.floor(filters.limit ?? DEFAULT_INVOICE_LIST_LIMIT),
      MAX_INVOICE_LIST_LIMIT,
    ),
  );
  const offset = Math.max(0, Math.floor(filters.offset ?? 0));

  let query = db
    .from("dian_invoices")
    .select("*")
    .eq("account_id", accountId);
  if (filters.status && filters.status.length > 0) {
    query = query.in("status", filters.status);
  }
  if (filters.documentType) {
    query = query.eq("document_type", filters.documentType);
  }
  if (filters.contactId) {
    query = query.eq("contact_id", filters.contactId);
  }
  if (filters.dealId) {
    query = query.eq("deal_id", filters.dealId);
  }
  if (filters.from) {
    query = query.gte("issue_date", filters.from);
  }
  if (filters.to) {
    query = query.lte("issue_date", filters.to);
  }
  if (filters.q) {
    const term = sanitizeInvoiceSearch(filters.q);
    if (term) {
      query = query.or(
        `prefix.ilike.%${term}%,cufe.ilike.%${term}%,notes.ilike.%${term}%`,
      );
    }
  }
  const { data, error } = await query
    .order("created_at", { ascending: false })
    .range(offset, offset + limit);
  if (error) {
    throw new DianError("invoice_read_failed", "Could not list invoices", {
      transient: true,
    });
  }
  const rows = (data as DianInvoiceRow[] | null) ?? [];
  const invoices = rows.slice(0, limit);
  return {
    invoices,
    limit,
    offset,
    next_offset: rows.length > limit ? offset + limit : null,
  };
}

export async function listInvoiceEvents(
  db: SupabaseClient,
  accountId: string,
  invoiceId: string,
): Promise<DianEventRow[]> {
  const { data, error } = await db
    .from("dian_events")
    .select("*")
    .eq("account_id", accountId)
    .eq("invoice_id", invoiceId)
    .order("created_at", { ascending: true });
  if (error) {
    throw new DianError("invoice_read_failed", "Could not read invoice events", {
      transient: true,
    });
  }
  return (data as DianEventRow[] | null) ?? [];
}

export async function getInvoiceDetail(
  db: SupabaseClient,
  accountId: string,
  invoiceId: string,
): Promise<{
  invoice: DianInvoiceRow;
  items: DianInvoiceItemRow[];
  events: DianEventRow[];
} | null> {
  const invoice = await loadInvoice(db, accountId, invoiceId);
  if (!invoice) return null;
  const [items, events] = await Promise.all([
    loadInvoiceItems(db, accountId, invoiceId),
    listInvoiceEvents(db, accountId, invoiceId),
  ]);
  return { invoice, items, events };
}

export async function deleteInvoiceDraft(
  db: SupabaseClient,
  accountId: string,
  actorId: string | null,
  invoiceId: string,
): Promise<void> {
  void actorId;
  if (!accountId) throw new DianError("invalid_account", "Account is required");
  const existing = await loadInvoice(db, accountId, invoiceId);
  if (!existing) throw new DianError("invoice_not_found", "Invoice does not exist");
  if (existing.status !== "draft") {
    throw new DianError(
      "invoice_not_draft",
      "Only draft invoices can be deleted",
    );
  }
  const { error: itemsError } = await db
    .from("dian_invoice_items")
    .delete()
    .eq("invoice_id", invoiceId)
    .eq("account_id", accountId);
  if (itemsError) {
    throw new DianError("invoice_update_failed", "Could not delete draft items", {
      transient: true,
    });
  }
  const { error } = await db
    .from("dian_invoices")
    .delete()
    .eq("id", invoiceId)
    .eq("account_id", accountId);
  if (error) {
    throw new DianError("invoice_update_failed", "Could not delete draft", {
      transient: true,
    });
  }
}

// ============================================================
// Validation / confirmation / retry
// ============================================================

export function configViewToIssueConfig(
  view: DianConfigView | null | undefined,
): IssueInvoiceSubjectConfig | null {
  if (!view) return null;
  return {
    status: view.status,
    environment: view.environment,
    legal_name: view.legalName,
    trade_name: view.tradeName,
    organization_type: view.organizationType,
    document_type_issuer: view.documentTypeIssuer,
    nit: view.nit,
    dv: view.dv,
    tax_level_code: view.taxLevelCode,
    tax_responsibilities: view.taxResponsibilities,
    municipality_code: view.municipalityCode,
    municipality_name: view.municipalityName,
    department_name: view.departmentName,
    address: view.address,
    email: view.email,
    phone: view.phone,
    prefix: view.prefix,
    range_from: view.rangeFrom,
    range_to: view.rangeTo,
    resolution_number: view.resolutionNumber,
    resolution_date: view.resolutionDate,
    provider_account_ref: view.providerAccountRef,
    software_id: view.softwareId,
    hasProviderToken: view.hasProviderToken,
    // Never pass ciphertext around; validated config only needs presence.
    certificate_enc: view.hasCertificate ? "present" : null,
    certificate_expires_at: view.certificateExpiresAt,
  };
}

export function invoiceRowsToLineInputs(
  items: readonly DianInvoiceItemRow[],
): InvoiceLineInput[] {
  return rowsToLineInputs(items);
}

export function invoiceRowToTotals(invoice: DianInvoiceRow): DianInvoiceTotals {
  return {
    subtotalCents: invoice.subtotal_cents,
    discountsCents: invoice.discounts_cents,
    ivaCents: invoice.iva_cents,
    incCents: invoice.inc_cents,
    icaCents: invoice.ica_cents,
    taxTotalCents: invoice.tax_total_cents,
    withholdingIncomeCents: invoice.withholding_income_cents,
    withholdingIvaCents: invoice.withholding_iva_cents,
    withholdingIcaCents: invoice.withholding_ica_cents,
    withholdingTotalCents: invoice.withholding_total_cents,
    totalCents: invoice.total_cents,
  };
}

async function validateInvoiceIssueOrThrow(
  db: SupabaseClient,
  accountId: string,
  invoice: DianInvoiceRow,
  items: readonly DianInvoiceItemRow[],
  options: { now?: Date } = {},
): Promise<{
  config: DianConfigView;
  profile: DianContactProfileRow | null;
}> {
  const config = await getDianConfig(db, accountId);
  let profile: DianContactProfileRow | null = null;
  if (invoice.contact_id) {
    profile = await getContactProfile(db, accountId, invoice.contact_id);
  }
  let referredInvoice:
    | { status?: string; document_type?: DianDocumentType; total_cents?: number }
    | null = null;
  if (invoice.document_type === "credit_note" && invoice.referred_invoice_id) {
    const referred = await loadInvoice(
      db,
      accountId,
      invoice.referred_invoice_id,
    );
    if (referred) {
      referredInvoice = {
        status: referred.status,
        document_type: referred.document_type,
        total_cents: referred.total_cents,
      };
    }
  }
  const issues: ValidationIssue[] = validateInvoiceForIssue(
    invoice,
    rowsToLineInputs(items),
    configViewToIssueConfig(config),
    profile as ContactProfileValidationInput | null,
    options.now ?? new Date(),
    { referredInvoice },
  );
  if (hasValidationErrors(issues)) {
    const first =
      issues.find((entry) => entry.code === "config_not_ready") ??
      issues.find((entry) => entry.severity === "error") ??
      issues[0];
    throw new DianError(first.code, "Invoice cannot be issued", {
      httpStatus: 409,
      issues,
    });
  }
  if (!config) {
    throw new DianError("config_not_ready", "Invoice cannot be issued", {
      httpStatus: 409,
    });
  }
  return { config, profile };
}

export interface ConfirmInvoiceOptions {
  now?: Date;
  idempotencyKey?: string;
}

export interface ConfirmInvoiceResult {
  invoice: DianInvoiceRow;
  items: DianInvoiceItemRow[];
  replayed: boolean;
}

export interface RpcConfirmRow {
  ok?: unknown;
  error_code?: unknown;
  status?: unknown;
}

function parseRpcConfirmRow(data: unknown): RpcConfirmRow | null {
  if (Array.isArray(data)) {
    const first = data[0];
    return first && typeof first === "object"
      ? (first as RpcConfirmRow)
      : null;
  }
  return data && typeof data === "object" ? (data as RpcConfirmRow) : null;
}

export async function confirmInvoiceAndQueue(
  db: SupabaseClient,
  accountId: string,
  actorId: string,
  invoiceId: string,
  options: ConfirmInvoiceOptions = {},
): Promise<ConfirmInvoiceResult> {
  if (!accountId) throw new DianError("invalid_account", "Account is required");
  if (!actorId) throw new DianError("invalid_actor", "Actor is required");
  const invoice = await loadInvoice(db, accountId, invoiceId);
  if (!invoice) {
    throw new DianError("invoice_not_found", "Invoice does not exist");
  }
  const items = await loadInvoiceItems(db, accountId, invoiceId);
  if (isInvoiceIssuedStatus(invoice.status)) {
    return { invoice, items, replayed: true };
  }
  if (invoice.status !== "draft") {
    throw new DianError("invalid_status", "Invoice cannot be confirmed", {
      httpStatus: 409,
    });
  }
  await validateInvoiceIssueOrThrow(db, accountId, invoice, items, {
    now: options.now,
  });

  const jobType =
    invoice.document_type === "credit_note"
      ? "issue_credit_note"
      : "issue_invoice";
  const idempotencyKey =
    options.idempotencyKey?.trim() || `confirm:${invoice.id}`;
  if (idempotencyKey.length > 120) {
    throw new DianError(
      "invalid_idempotency_key",
      "Idempotency key is too long",
    );
  }
  const { data, error } = await db.rpc("dian_confirm_invoice", {
    p_account_id: accountId,
    p_invoice_id: invoiceId,
    p_actor_id: actorId,
    p_idempotency_key: idempotencyKey,
    p_job_type: jobType,
  });
  if (error) {
    throw new DianError("confirm_failed", "Could not confirm invoice", {
      transient: true,
    });
  }
  const row = parseRpcConfirmRow(data);
  if (!row) {
    throw new DianError("confirm_failed", "Could not confirm invoice", {
      transient: true,
    });
  }
  if (row.ok !== true) {
    const code =
      typeof row.error_code === "string" && row.error_code.length > 0
        ? row.error_code
        : "confirm_failed";
    if (code === "not_found") {
      throw new DianError("invoice_not_found", "Invoice does not exist");
    }
    if (code === "invalid_status") {
      throw new DianError("invalid_status", "Invoice cannot be confirmed", {
        httpStatus: 409,
      });
    }
    throw new DianError(code, "Invoice cannot be confirmed", {
      httpStatus: 409,
    });
  }
  const updated = await loadInvoice(db, accountId, invoiceId);
  const status = typeof row.status === "string" ? row.status : null;
  return {
    invoice: updated ?? invoice,
    items,
    replayed: status !== "queued",
  };
}

export interface RetryInvoiceResult {
  invoice: DianInvoiceRow;
  mode: "issue" | "reconcile";
  job: DianOutboxRow;
}

export async function retryFailedInvoice(
  db: SupabaseClient,
  accountId: string,
  actorId: string | null,
  invoiceId: string,
  options: { isAdmin: boolean; now?: Date } = { isAdmin: false },
): Promise<RetryInvoiceResult> {
  if (!accountId) throw new DianError("invalid_account", "Account is required");
  const invoice = await loadInvoice(db, accountId, invoiceId);
  if (!invoice) {
    throw new DianError("invoice_not_found", "Invoice does not exist");
  }
  if (invoice.status !== "failed") {
    throw new DianError("retry_not_allowed", "Invoice is not failed", {
      httpStatus: 409,
    });
  }
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();

  if (invoice.error_code === "submission_uncertain") {
    if (!options.isAdmin) {
      throw new DianError(
        "admin_required",
        "Only admins can retry an uncertain submission",
        { httpStatus: 403 },
      );
    }
    // Never blind-retry an uncertain submission: enqueue a provider lookup
    // first; the worker only relaunches issuance if the lookup confirms
    // the provider has no document for external_id.
    const job = await enqueueOrResetOutboxJob(db, {
      accountId,
      invoiceId,
      jobType: "reconcile_uncertain",
      dedupeKey: `reconcile:${invoiceId}`,
      payload: { relaunch: true, source: "manual_retry" },
      nextAttemptAt: nowIso,
    });
    await recordEvent(db, accountId, invoiceId, "retry_requested", {
      mode: "reconcile_uncertain",
      actor_id: actorId,
    });
    return { invoice, mode: "reconcile", job };
  }

  const jobType =
    invoice.document_type === "credit_note"
      ? "issue_credit_note"
      : "issue_invoice";
  const job = await enqueueOrResetOutboxJob(db, {
    accountId,
    invoiceId,
    jobType,
    dedupeKey: `issue:${invoiceId}`,
    payload: { manual_retry: true },
    nextAttemptAt: nowIso,
  });
  const { error } = await db
    .from("dian_invoices")
    .update({
      status: "queued",
      error_code: null,
      error_message: null,
      next_attempt_at: null,
      updated_at: nowIso,
    })
    .eq("id", invoiceId)
    .eq("account_id", accountId);
  if (error) {
    throw new DianError("invoice_update_failed", "Could not retry invoice", {
      transient: true,
    });
  }
  await recordEvent(db, accountId, invoiceId, "retry_requested", {
    mode: "issue",
    actor_id: actorId,
  });
  const updated = await loadInvoice(db, accountId, invoiceId);
  return { invoice: updated ?? invoice, mode: "issue", job };
}

export async function requestInvoiceReconcile(
  db: SupabaseClient,
  accountId: string,
  actorId: string | null,
  invoiceId: string,
  options: { now?: Date } = {},
): Promise<{ invoice: DianInvoiceRow; job: DianOutboxRow }> {
  const invoice = await loadInvoice(db, accountId, invoiceId);
  if (!invoice) {
    throw new DianError("invoice_not_found", "Invoice does not exist");
  }
  const eligible =
    invoice.status === "submitted" ||
    (invoice.status === "failed" &&
      invoice.error_code === "submission_uncertain");
  if (!eligible) {
    throw new DianError(
      "invalid_status",
      "Invoice cannot be reconciled in its current status",
      { httpStatus: 409 },
    );
  }
  const now = options.now ?? new Date();
  const job = await enqueueOrResetOutboxJob(db, {
    accountId,
    invoiceId,
    jobType: "reconcile_uncertain",
    dedupeKey: `reconcile:${invoiceId}`,
    payload: { relaunch: false, source: "manual_reconcile" },
    nextAttemptAt: now.toISOString(),
  });
  await recordEvent(db, accountId, invoiceId, "reconcile_requested", {
    actor_id: actorId,
  });
  return { invoice, job };
}

// ============================================================
// Monotonic provider status application (worker/webhook/cron)
// ============================================================

export interface ApplyProviderStatusInput {
  status: "submitted" | "accepted" | "rejected" | "failed";
  provider?: DianProviderName | null;
  providerEnvironment?: "test" | "prod" | null;
  providerDocumentId?: string | null;
  prefix?: string | null;
  number?: number | null;
  cufe?: string | null;
  qrUrl?: string | null;
  rejectionReason?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  providerResponse?: Record<string, unknown> | null;
  attempts?: number;
  nextAttemptAt?: string | null;
  source?: "worker" | "webhook" | "reconcile" | "manual";
  now?: Date;
}

export interface ApplyProviderStatusResult {
  invoice: DianInvoiceRow | null;
  changed: boolean;
  previousStatus: DianInvoiceStatus | null;
  appliedStatus: DianInvoiceStatus | null;
  ignoredReason?: string;
}

const CUFE_RE = /^[0-9a-f]{96}$/;
const PREFIX_RE = /^[A-Za-z0-9]{1,10}$/;

function normalizeCufe(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  if (!CUFE_RE.test(trimmed)) {
    throw new DianError("invalid_cufe", "Provider CUFE is not valid");
  }
  return trimmed;
}

function normalizePrefix(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 10 || !PREFIX_RE.test(trimmed)) return null;
  return trimmed;
}

function normalizeNumber(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    return null;
  }
  return value;
}

function truncateText(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

export async function applyProviderStatus(
  db: SupabaseClient,
  accountId: string,
  invoiceId: string,
  input: ApplyProviderStatusInput,
): Promise<ApplyProviderStatusResult> {
  if (!accountId) throw new DianError("invalid_account", "Account is required");
  const invoice = await loadInvoice(db, accountId, invoiceId);
  if (!invoice) {
    return {
      invoice: null,
      changed: false,
      previousStatus: null,
      appliedStatus: null,
      ignoredReason: "not_found",
    };
  }
  const previousStatus = invoice.status;
  if (
    previousStatus === "draft" ||
    previousStatus === "cancelled" ||
    previousStatus === "accepted" ||
    previousStatus === "rejected"
  ) {
    return {
      invoice,
      changed: false,
      previousStatus,
      appliedStatus: previousStatus,
      ignoredReason: "terminal_or_draft",
    };
  }
  if (!canTransitionInvoiceStatus(previousStatus, input.status)) {
    return {
      invoice,
      changed: false,
      previousStatus,
      appliedStatus: previousStatus,
      ignoredReason: "invalid_transition",
    };
  }

  const now = input.now ?? new Date();
  const nowIso = now.toISOString();

  let nextCufe = invoice.cufe;
  if (input.cufe !== undefined && input.cufe !== null) {
    nextCufe = invoice.cufe ?? normalizeCufe(input.cufe);
  }
  if (input.status === "accepted" && !nextCufe) {
    throw new DianError("missing_cufe", "Accepted invoice requires a CUFE");
  }
  const nextPrefix = invoice.prefix ?? normalizePrefix(input.prefix);
  const nextNumber = invoice.number ?? normalizeNumber(input.number);
  const nextProviderDocumentId =
    invoice.provider_document_id ??
    (typeof input.providerDocumentId === "string" &&
    input.providerDocumentId.trim().length > 0
      ? truncateText(input.providerDocumentId.trim(), 120)
      : null);

  const patch: Record<string, unknown> = {
    status: input.status,
    updated_at: nowIso,
  };
  if (input.provider) patch.provider = input.provider;
  if (input.providerEnvironment) {
    patch.provider_environment = input.providerEnvironment;
  }
  if (nextProviderDocumentId && nextProviderDocumentId !== invoice.provider_document_id) {
    patch.provider_document_id = nextProviderDocumentId;
  }
  if (nextPrefix && nextPrefix !== invoice.prefix) patch.prefix = nextPrefix;
  if (nextNumber && nextNumber !== invoice.number) patch.number = nextNumber;
  if (nextCufe && nextCufe !== invoice.cufe) patch.cufe = nextCufe;
  if (
    typeof input.qrUrl === "string" &&
    input.qrUrl.trim().length > 0 &&
    input.qrUrl.trim().length <= 2000
  ) {
    const qr = input.qrUrl.trim();
    if (qr !== invoice.qr_url) patch.qr_url = qr;
  }
  if (input.providerResponse) {
    patch.provider_response = {
      ...(invoice.provider_response ?? {}),
      ...input.providerResponse,
    };
  }
  if (typeof input.attempts === "number" && Number.isSafeInteger(input.attempts) && input.attempts >= 0) {
    patch.attempts = input.attempts;
  }

  if (input.status === "accepted") {
    patch.error_code = null;
    patch.error_message = null;
    patch.next_attempt_at = null;
    patch.submitted_at = invoice.submitted_at ?? nowIso;
    patch.accepted_at = invoice.accepted_at ?? nowIso;
  } else if (input.status === "rejected") {
    const reason = truncateText(
      (input.rejectionReason ?? input.errorMessage ?? "Provider rejected the invoice").trim() ||
        "Provider rejected the invoice",
      500,
    );
    patch.error_code = input.errorCode ?? "provider_rejected";
    patch.error_message = reason;
    patch.next_attempt_at = null;
    patch.submitted_at = invoice.submitted_at ?? nowIso;
    patch.rejected_at = invoice.rejected_at ?? nowIso;
  } else if (input.status === "submitted") {
    patch.error_code = null;
    patch.error_message = null;
    patch.next_attempt_at = null;
    patch.submitted_at = invoice.submitted_at ?? nowIso;
  } else {
    patch.error_code = truncateText(input.errorCode ?? "failed", 80);
    patch.error_message = truncateText(
      input.errorMessage ?? input.errorCode ?? "Invoice failed",
      500,
    );
    patch.next_attempt_at = input.nextAttemptAt ?? null;
  }

  // Detect whether anything meaningful changes; repeated provider events
  // for an already-applied status must be idempotent no-ops.
  const changed = Object.keys(patch).some(
    (key) =>
      key !== "updated_at" &&
      key !== "provider_response" &&
      patch[key] !== (invoice as unknown as Record<string, unknown>)[key],
  );
  if (!changed) {
    return {
      invoice,
      changed: false,
      previousStatus,
      appliedStatus: invoice.status,
    };
  }

  const { data: updatedRows, error } = await db
    .from("dian_invoices")
    .update(patch)
    .eq("id", invoiceId)
    .eq("account_id", accountId)
    .select("*")
    .maybeSingle();
  if (error) {
    throw new DianError("invoice_update_failed", "Could not update invoice", {
      transient: true,
    });
  }
  const updated =
    (updatedRows as DianInvoiceRow | null) ??
    (await loadInvoice(db, accountId, invoiceId)) ??
    invoice;
  if (input.status !== previousStatus) {
    await recordEvent(db, accountId, invoiceId, input.status, {
      from: previousStatus,
      to: input.status,
      provider: input.provider ?? updated.provider ?? null,
      source: input.source ?? "system",
      ...(input.status === "failed"
        ? { error_code: truncateText(input.errorCode ?? "failed", 80) }
        : {}),
      ...(input.status === "rejected"
        ? { error_code: input.errorCode ?? "provider_rejected" }
        : {}),
    });
  }
  return {
    invoice: updated,
    changed: true,
    previousStatus,
    appliedStatus: input.status,
  };
}

export type { DianInvoiceSource };
