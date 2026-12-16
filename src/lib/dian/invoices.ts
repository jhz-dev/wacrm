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

import {
  parseDecimalToCents,
  parseQuantityToMicros,
  rateBpFromPercent,
} from "./money";
import {
  calculateInvoiceTotals,
  normalizeWithholdingRates,
  type InvoiceLineInput,
} from "./tax";
import {
  hasValidationErrors,
  validateInvoiceDraft,
  validateInvoiceLineInput,
} from "./validation";
import {
  DIAN_INVOICE_SOURCES,
  DIAN_TAX_TYPES,
  DianError,
  type DianDocumentType,
  type DianInvoiceItemRow,
  type DianInvoiceRow,
  type DianInvoiceSource,
  type DianInvoiceStatus,
  type DianInvoiceWithItems,
  type DianTaxType,
  type DianWithholdingRates,
} from "./types";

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

export type { DianInvoiceSource };
