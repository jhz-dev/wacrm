// ============================================================
// parser/export.ts — XLSX/CSV export of eligible parser documents.
//
// Pure row builders are deterministic and money-safe (integer minor
// units, decimal strings — never JS floats for money). XLSX is a minimal
// OOXML package zipped with fflate (inline strings, no shared-string
// table); CSV is a flat Documentos sheet with UTF-8 BOM and `;` separators.
// ============================================================

import { randomUUID } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";
import { strToU8, zipSync } from "fflate";

import { isUuid } from "@/lib/api/v1/pagination";

import {
  EXPORT_MAX_DOCUMENTS,
  EXPORT_MAX_LINES,
  STORAGE_MAX_BYTES,
} from "./limits";
import {
  formatDecimal,
  normalizeQuantityString,
  normalizeRateString,
  parseDecimalToMinorUnits,
} from "./money";
import {
  PARSER_DOC_TYPES,
  PARSER_STATUSES,
  isCanonicalReceipt,
  type CanonicalDocument,
  type CanonicalTax,
  type ParserDocType,
  type ParserDocumentLineRow,
  type ParserDocumentRow,
  type ParserStatus,
  type ValidationIssue,
} from "./types";
import {
  PARSER_BUCKET,
  buildExportPath,
  uploadObject,
  type ParserStorageClient,
} from "./storage";
import { isValidDateOnly, isPlainObject, type ParseResult } from "./api";

/** Parser exports only include purpose='parser' rows; receipts are
 * guarded out at query time, and this narrows the shared row type. */
function invoiceExtracted(doc: ParserDocumentRow): CanonicalDocument | null {
  const value = doc.extracted;
  return value && !isCanonicalReceipt(value) ? value : null;
}

export const EXPORT_FORMAT_XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const EXPORT_FORMAT_CSV_MIME = "text/csv";

const ELIGIBLE_STATUSES: ReadonlySet<ParserStatus> = new Set([
  "parsed",
  "approved",
  "exported",
]);

const STATUS_PREFERENCE: Record<string, number> = {
  approved: 0,
  parsed: 1,
  exported: 2,
};

export type ExportFormat = "xlsx" | "csv";

export interface ParserExportFilters {
  document_ids?: string[];
  status?: ParserStatus[];
  doc_type?: ParserDocType[];
  from?: string;
  to?: string;
}

export type ExportCell = string | null;

export interface ExportSheet {
  headers: string[];
  rows: ExportCell[][];
}

export interface ExportTables {
  documents: ExportSheet;
  lines: ExportSheet;
  taxes: ExportSheet;
  notices: ExportSheet;
}

export interface ParserExportDto {
  id: string;
  format: ExportFormat;
  file_name: string;
  row_count: number;
  document_count: number;
  created_at: string;
  download_url: string;
}

export type ExportResult<T> = ({ ok: true } & T) | { ok: false; code: string };

const DOCUMENTS_HEADERS = [
  "Tipo",
  "Prefijo",
  "Número",
  "Fecha emisión",
  "Emisor NIT-DV",
  "Emisor nombre",
  "Receptor tipo doc",
  "Receptor NIT",
  "Receptor nombre",
  "Moneda",
  "Subtotal",
  "Descuentos",
  "Recargos",
  "IVA",
  "INC",
  "ICA",
  "Otras retenciones",
  "Total impuestos",
  "Total pagar",
  "CUFE",
  "Referencia",
  "Estado",
  "Canal",
  "Archivo",
  "Fecha carga",
];

const LINES_HEADERS = [
  "Documento",
  "CUFE",
  "Tipo",
  "Línea",
  "Código",
  "Descripción",
  "Unidad",
  "Cantidad",
  "Precio unitario",
  "Descuento",
  "Recargo",
  "Base",
  "Tarifa",
  "Impuesto",
  "Retención",
  "Total",
];

const TAXES_HEADERS = [
  "Documento",
  "CUFE",
  "Origen",
  "Línea",
  "Código",
  "Tipo tributo",
  "Nombre",
  "Base",
  "Tarifa",
  "Monto",
];

const NOTICES_HEADERS = [
  "Documento",
  "CUFE",
  "Severidad",
  "Código",
  "Campo",
  "Mensaje",
];

function text(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value);
}

function docTypeOf(doc: ParserDocumentRow): string {
  return invoiceExtracted(doc)?.document_type ?? doc.doc_type ?? "";
}

function signFor(doc: ParserDocumentRow): 1 | -1 {
  return docTypeOf(doc) === "credit_note" ? -1 : 1;
}

export function isCreditNote(doc: ParserDocumentRow): boolean {
  return signFor(doc) === -1;
}

function cufeOf(doc: ParserDocumentRow): string {
  return (doc.cufe ?? invoiceExtracted(doc)?.cufe ?? "").toLowerCase();
}

function documentLabel(doc: ParserDocumentRow): string {
  const prefix = invoiceExtracted(doc)?.prefix?.trim() ?? "";
  const number = invoiceExtracted(doc)?.number?.trim() ?? "";
  if (prefix && number) {
    return number.toUpperCase().startsWith(prefix.toUpperCase())
      ? number
      : `${prefix}-${number}`;
  }
  if (number) return number;
  return doc.id;
}

function minorOf(value: unknown): number {
  return parseDecimalToMinorUnits(value, 2) ?? 0;
}

function signedMoney(value: unknown, sign: 1 | -1): string {
  return formatDecimal(minorOf(value) * sign, 2);
}

function signedMoneyOrBlank(value: unknown, sign: 1 | -1): string {
  if (value === null || value === undefined || value === "") return "";
  return formatDecimal(minorOf(value) * sign, 2);
}

function signedRate(value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  return normalizeRateString(value) ?? text(value);
}

function signedQuantity(value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  return normalizeQuantityString(value) ?? text(value);
}

type TaxCategory = "iva" | "inc" | "ica" | "other";

function taxCategory(tax: Pick<CanonicalTax, "code" | "name">): TaxCategory {
  const code = (tax.code ?? "").trim();
  const name = (tax.name ?? "").toUpperCase();
  if (code === "01" || name.includes("IVA")) return "iva";
  if (code === "04" || name.includes("INC")) return "inc";
  if (code === "05" || name.includes("ICA")) return "ica";
  return "other";
}

function taxTypeLabel(tax: Pick<CanonicalTax, "code" | "name">): string {
  switch (taxCategory(tax)) {
    case "iva":
      return "IVA";
    case "inc":
      return "INC";
    case "ica":
      return "ICA";
    default:
      return "Otro";
  }
}

function taxTypeFromCode(code: string | null | undefined): string {
  const normalized = (code ?? "").trim();
  if (normalized === "01") return "IVA";
  if (normalized === "04") return "INC";
  if (normalized === "05") return "ICA";
  return "Otro";
}

interface SignedDocumentTotals {
  subtotal: number;
  discounts: number;
  charges: number;
  iva: number;
  inc: number;
  ica: number;
  otherWithholdings: number;
  totalTaxes: number;
  totalPayable: number;
}

function signedDocumentTotals(doc: ParserDocumentRow): SignedDocumentTotals {
  const sign = signFor(doc);
  const extracted = invoiceExtracted(doc);
  const totals = extracted?.totals;
  let iva = 0;
  let inc = 0;
  let ica = 0;
  let totalTaxes = 0;
  for (const tax of extracted?.taxes ?? []) {
    const amount = minorOf(tax.amount);
    totalTaxes += amount;
    switch (taxCategory(tax)) {
      case "iva":
        iva += amount;
        break;
      case "inc":
        inc += amount;
        break;
      case "ica":
        ica += amount;
        break;
      default:
        break;
    }
  }
  let withholdings = 0;
  for (const tax of extracted?.withholdings ?? []) {
    withholdings += minorOf(tax.amount);
  }
  const apply = (minor: number) => minor * sign;
  return {
    subtotal: apply(minorOf(totals?.line_extension)),
    discounts: apply(minorOf(totals?.allowance_total)),
    charges: apply(minorOf(totals?.charge_total)),
    iva: apply(iva),
    inc: apply(inc),
    ica: apply(ica),
    otherWithholdings: apply(withholdings),
    totalTaxes: apply(totalTaxes),
    totalPayable: apply(minorOf(totals?.payable_amount)),
  };
}

export function buildDocumentsRows(docs: ParserDocumentRow[]): ExportSheet {
  const rows: ExportCell[][] = [];
  const totalsByCurrency = new Map<string, SignedDocumentTotals>();
  const emptyTotals = (): SignedDocumentTotals => ({
    subtotal: 0,
    discounts: 0,
    charges: 0,
    iva: 0,
    inc: 0,
    ica: 0,
    otherWithholdings: 0,
    totalTaxes: 0,
    totalPayable: 0,
  });

  for (const doc of docs) {
    const extracted = invoiceExtracted(doc);
    const supplier = extracted?.supplier ?? null;
    const customer = extracted?.customer ?? null;
    const currency = extracted?.currency ?? "";
    const totals = signedDocumentTotals(doc);

    const existing = totalsByCurrency.get(currency) ?? emptyTotals();
    totalsByCurrency.set(currency, {
      subtotal: existing.subtotal + totals.subtotal,
      discounts: existing.discounts + totals.discounts,
      charges: existing.charges + totals.charges,
      iva: existing.iva + totals.iva,
      inc: existing.inc + totals.inc,
      ica: existing.ica + totals.ica,
      otherWithholdings: existing.otherWithholdings + totals.otherWithholdings,
      totalTaxes: existing.totalTaxes + totals.totalTaxes,
      totalPayable: existing.totalPayable + totals.totalPayable,
    });

    const supplierId = supplier?.id_number ?? "";
    const supplierNitDv =
      supplierId && supplier?.check_digit
        ? `${supplierId}-${supplier.check_digit}`
        : supplierId;

    rows.push([
      docTypeOf(doc),
      extracted?.prefix ?? "",
      extracted?.number ?? "",
      extracted?.issue_date ?? "",
      supplierNitDv,
      supplier?.name ?? "",
      customer?.id_type ?? "",
      customer?.id_number ?? "",
      customer?.name ?? "",
      currency,
      formatDecimal(totals.subtotal, 2),
      formatDecimal(totals.discounts, 2),
      formatDecimal(totals.charges, 2),
      formatDecimal(totals.iva, 2),
      formatDecimal(totals.inc, 2),
      formatDecimal(totals.ica, 2),
      formatDecimal(totals.otherWithholdings, 2),
      formatDecimal(totals.totalTaxes, 2),
      formatDecimal(totals.totalPayable, 2),
      cufeOf(doc),
      extracted?.referenced_invoice ??
        extracted?.referenced_cufe ??
        "",
      doc.status,
      doc.source_channel,
      doc.original_filename ?? "",
      doc.created_at ?? "",
    ]);
  }

  for (const currency of [...totalsByCurrency.keys()].sort()) {
    const totals = totalsByCurrency.get(currency)!;
    const totalRow: ExportCell[] = Array(DOCUMENTS_HEADERS.length).fill("");
    totalRow[0] = `TOTAL ${currency}`;
    totalRow[9] = currency;
    totalRow[10] = formatDecimal(totals.subtotal, 2);
    totalRow[11] = formatDecimal(totals.discounts, 2);
    totalRow[12] = formatDecimal(totals.charges, 2);
    totalRow[13] = formatDecimal(totals.iva, 2);
    totalRow[14] = formatDecimal(totals.inc, 2);
    totalRow[15] = formatDecimal(totals.ica, 2);
    totalRow[16] = formatDecimal(totals.otherWithholdings, 2);
    totalRow[17] = formatDecimal(totals.totalTaxes, 2);
    totalRow[18] = formatDecimal(totals.totalPayable, 2);
    rows.push(totalRow);
  }

  return { headers: [...DOCUMENTS_HEADERS], rows };
}

interface ExportLine {
  line_number: number;
  description: string;
  item_code: string | null;
  unit_code: string | null;
  quantity: string | number | null;
  unit_price: string | number | null;
  discount_amount: string | number | null;
  charge_amount: string | number | null;
  tax_base: string | number | null;
  tax_rate: string | number | null;
  tax_amount: string | number | null;
  withholding_amount: string | number | null;
  line_total: string | number | null;
  tax_code: string | null;
  taxes: CanonicalTax[];
}

function normalizeTaxList(raw: unknown): CanonicalTax[] {
  if (!Array.isArray(raw)) return [];
  const out: CanonicalTax[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    out.push({
      code: typeof item.code === "string" ? item.code : null,
      name: typeof item.name === "string" ? item.name : null,
      rate:
        typeof item.rate === "string" || typeof item.rate === "number"
          ? String(item.rate)
          : null,
      base:
        typeof item.base === "string" || typeof item.base === "number"
          ? String(item.base)
          : null,
      amount: text(item.amount),
    });
  }
  return out;
}

function fromDbLine(row: ParserDocumentLineRow): ExportLine {
  return {
    line_number: row.line_number,
    description: row.description ?? "",
    item_code: row.item_code,
    unit_code: row.unit_code,
    quantity: row.quantity,
    unit_price: row.unit_price,
    discount_amount: row.discount_amount,
    charge_amount: row.charge_amount,
    tax_base: row.tax_base,
    tax_rate: row.tax_rate,
    tax_amount: row.tax_amount,
    withholding_amount: row.withholding_amount,
    line_total: row.line_total,
    tax_code: row.tax_code,
    taxes: normalizeTaxList(row.taxes),
  };
}

function linesByDocument(
  docs: ParserDocumentRow[],
  lines: ParserDocumentLineRow[],
): Map<string, ExportLine[]> {
  const fromDb = new Map<string, ExportLine[]>();
  for (const row of lines) {
    const list = fromDb.get(row.document_id) ?? [];
    list.push(fromDbLine(row));
    fromDb.set(row.document_id, list);
  }
  for (const list of fromDb.values()) {
    list.sort((a, b) => a.line_number - b.line_number);
  }

  const result = new Map<string, ExportLine[]>();
  for (const doc of docs) {
    const dbLines = fromDb.get(doc.id);
    if (dbLines && dbLines.length > 0) {
      result.set(doc.id, dbLines);
      continue;
    }
    const extractedLines = invoiceExtracted(doc)?.lines ?? [];
    result.set(
      doc.id,
      extractedLines.map((line) => ({
        line_number: line.line_number,
        description: line.description,
        item_code: line.item_code,
        unit_code: line.unit_code,
        quantity: line.quantity,
        unit_price: line.unit_price,
        discount_amount: line.discount_amount,
        charge_amount: line.charge_amount,
        tax_base: line.tax_base,
        tax_rate: line.tax_rate,
        tax_amount: line.tax_amount,
        withholding_amount: line.withholding_amount,
        line_total: line.line_total,
        tax_code: line.tax_code,
        taxes: normalizeTaxList(line.taxes),
      })),
    );
  }
  return result;
}

export function buildLinesRows(
  docs: ParserDocumentRow[],
  lines: ParserDocumentLineRow[] = [],
): ExportSheet {
  const rows: ExportCell[][] = [];
  const grouped = linesByDocument(docs, lines);
  for (const doc of docs) {
    const sign = signFor(doc);
    for (const line of grouped.get(doc.id) ?? []) {
      rows.push([
        documentLabel(doc),
        cufeOf(doc),
        docTypeOf(doc),
        String(line.line_number),
        line.item_code ?? "",
        line.description ?? "",
        line.unit_code ?? "",
        signedQuantity(line.quantity),
        signedQuantity(line.unit_price),
        signedMoney(line.discount_amount, sign),
        signedMoney(line.charge_amount, sign),
        signedMoney(line.tax_base, sign),
        signedRate(line.tax_rate),
        signedMoney(line.tax_amount, sign),
        signedMoney(line.withholding_amount, sign),
        signedMoney(line.line_total, sign),
      ]);
    }
  }
  return { headers: [...LINES_HEADERS], rows };
}

export function buildTaxesRows(
  docs: ParserDocumentRow[],
  lines: ParserDocumentLineRow[] = [],
): ExportSheet {
  const rows: ExportCell[][] = [];
  const grouped = linesByDocument(docs, lines);

  for (const doc of docs) {
    const sign = signFor(doc);
    const label = documentLabel(doc);
    const cufe = cufeOf(doc);
    const extracted = invoiceExtracted(doc);

    for (const tax of extracted?.taxes ?? []) {
      rows.push([
        label,
        cufe,
        "documento",
        "",
        tax.code ?? "",
        taxTypeLabel(tax),
        tax.name ?? "",
        signedMoneyOrBlank(tax.base, sign),
        signedRate(tax.rate),
        signedMoney(tax.amount, sign),
      ]);
    }
    for (const tax of extracted?.withholdings ?? []) {
      rows.push([
        label,
        cufe,
        "documento",
        "",
        tax.code ?? "",
        "Retención",
        tax.name ?? "",
        signedMoneyOrBlank(tax.base, sign),
        signedRate(tax.rate),
        signedMoney(tax.amount, sign),
      ]);
    }

    for (const line of grouped.get(doc.id) ?? []) {
      if (line.taxes.length > 0) {
        for (const tax of line.taxes) {
          rows.push([
            label,
            cufe,
            "linea",
            String(line.line_number),
            tax.code ?? "",
            taxTypeLabel(tax),
            tax.name ?? "",
            signedMoneyOrBlank(tax.base, sign),
            signedRate(tax.rate),
            signedMoney(tax.amount, sign),
          ]);
        }
      } else if (
        minorOf(line.tax_amount) !== 0 ||
        line.tax_code
      ) {
        rows.push([
          label,
          cufe,
          "linea",
          String(line.line_number),
          line.tax_code ?? "",
          taxTypeFromCode(line.tax_code),
          "",
          signedMoneyOrBlank(line.tax_base, sign),
          signedRate(line.tax_rate),
          signedMoney(line.tax_amount, sign),
        ]);
      }
      if (minorOf(line.withholding_amount) !== 0) {
        rows.push([
          label,
          cufe,
          "linea",
          String(line.line_number),
          "",
          "Retención",
          "",
          "",
          "",
          signedMoney(line.withholding_amount, sign),
        ]);
      }
    }
  }
  return { headers: [...TAXES_HEADERS], rows };
}

function issueMessage(issue: ValidationIssue): string {
  return issue.messageKey ?? issue.code;
}

export function buildNoticesRows(
  docs: ParserDocumentRow[],
  discarded: ParserDocumentRow[] = [],
): ExportSheet {
  const rows: ExportCell[][] = [];
  for (const doc of docs) {
    const label = documentLabel(doc);
    const cufe = cufeOf(doc);
    for (const issue of doc.validation?.issues ?? []) {
      rows.push([
        label,
        cufe,
        issue.severity,
        issue.code,
        issue.field ?? "",
        issueMessage(issue),
      ]);
    }
    if (doc.review_note && doc.review_note.trim()) {
      rows.push([
        label,
        cufe,
        "info",
        "review_note",
        "review_note",
        doc.review_note,
      ]);
    }
    if (isCreditNote(doc)) {
      rows.push([
        label,
        cufe,
        "info",
        "credit_note_negative",
        "totals",
        "Nota crédito: totales, líneas e impuestos exportados con signo negativo",
      ]);
    }
  }
  for (const doc of discarded) {
    rows.push([
      documentLabel(doc),
      cufeOf(doc),
      "warning",
      "duplicate_cufe",
      "cufe",
      "Documento descartado por CUFE duplicado",
    ]);
  }
  return { headers: [...NOTICES_HEADERS], rows };
}

export function dedupeByCufe(docs: ParserDocumentRow[]): {
  documents: ParserDocumentRow[];
  discarded: ParserDocumentRow[];
} {
  const groups = new Map<string, { index: number; docs: ParserDocumentRow[] }>();
  const selected: { index: number; doc: ParserDocumentRow }[] = [];
  const discarded: ParserDocumentRow[] = [];

  docs.forEach((doc, index) => {
    const cufe = cufeOf(doc);
    if (!cufe) {
      selected.push({ index, doc });
      return;
    }
    const group = groups.get(cufe);
    if (group) group.docs.push(doc);
    else groups.set(cufe, { index, docs: [doc] });
  });

  for (const group of groups.values()) {
    const sorted = [...group.docs].sort((a, b) => {
      const rankA = STATUS_PREFERENCE[a.status] ?? 99;
      const rankB = STATUS_PREFERENCE[b.status] ?? 99;
      if (rankA !== rankB) return rankA - rankB;
      const dateCompare = String(b.created_at ?? "").localeCompare(
        String(a.created_at ?? ""),
      );
      if (dateCompare !== 0) return dateCompare;
      return a.id.localeCompare(b.id);
    });
    const winner = sorted[0];
    selected.push({ index: group.index, doc: winner });
    for (const loser of sorted.slice(1)) discarded.push(loser);
  }

  selected.sort((a, b) => a.index - b.index);
  return {
    documents: selected.map((item) => item.doc),
    discarded,
  };
}

function sortDocumentsForExport(
  docs: ParserDocumentRow[],
): ParserDocumentRow[] {
  return [...docs].sort((a, b) => {
    const dateA = invoiceExtracted(a)?.issue_date || "9999-12-31";
    const dateB = invoiceExtracted(b)?.issue_date || "9999-12-31";
    if (dateA !== dateB) return dateA < dateB ? -1 : 1;
    const createdCompare = String(a.created_at ?? "").localeCompare(
      String(b.created_at ?? ""),
    );
    if (createdCompare !== 0) return createdCompare;
    return a.id.localeCompare(b.id);
  });
}

export interface ExportQueryData {
  documents: ParserDocumentRow[];
  discarded: ParserDocumentRow[];
  lines: ParserDocumentLineRow[];
}

function effectiveLineCount(
  docs: ParserDocumentRow[],
  lines: ParserDocumentLineRow[],
): number {
  const counts = new Map<string, number>();
  for (const line of lines) {
    counts.set(line.document_id, (counts.get(line.document_id) ?? 0) + 1);
  }
  let total = 0;
  for (const doc of docs) {
    const dbCount = counts.get(doc.id);
    total += dbCount && dbCount > 0 ? dbCount : (invoiceExtracted(doc)?.lines.length ?? 0);
  }
  return total;
}

export async function queryExportData(
  db: SupabaseClient,
  accountId: string,
  filters: ParserExportFilters,
): Promise<ExportResult<ExportQueryData>> {
  const requestedStatuses = filters.status?.length
    ? filters.status.filter((status) => ELIGIBLE_STATUSES.has(status))
    : [...ELIGIBLE_STATUSES];
  if (requestedStatuses.length === 0) {
    return { ok: true, documents: [], discarded: [], lines: [] };
  }

  let query = db
    .from("parser_documents")
    .select("*")
    .eq("account_id", accountId)
    .eq("purpose", "parser")
    .in("status", requestedStatuses);
  if (filters.doc_type && filters.doc_type.length > 0) {
    query = query.in("doc_type", filters.doc_type);
  }
  if (filters.document_ids && filters.document_ids.length > 0) {
    query = query.in("id", filters.document_ids);
  }
  if (filters.from) {
    query = query.gte("created_at", `${filters.from}T00:00:00.000Z`);
  }
  if (filters.to) {
    query = query.lte("created_at", `${filters.to}T23:59:59.999Z`);
  }

  const { data, error } = await query.order("created_at", { ascending: true });
  if (error) {
    console.error(
      "[parser export] document query failed:",
      JSON.stringify({ accountId, code: "query_failed" }),
    );
    return { ok: false, code: "query_failed" };
  }
  const eligible = ((data ?? []) as ParserDocumentRow[]).filter((doc) =>
    ELIGIBLE_STATUSES.has(doc.status),
  );
  const deduped = dedupeByCufe(eligible);
  const documents = sortDocumentsForExport(deduped.documents);
  if (documents.length > EXPORT_MAX_DOCUMENTS) {
    return { ok: false, code: "export_too_large" };
  }

  let lines: ParserDocumentLineRow[] = [];
  if (documents.length > 0) {
    const ids = documents.map((doc) => doc.id);
    const { data: lineData, error: lineError } = await db
      .from("parser_document_lines")
      .select("*")
      .eq("account_id", accountId)
      .in("document_id", ids)
      .order("line_number", { ascending: true });
    if (lineError) {
      console.error(
        "[parser export] lines query failed:",
        JSON.stringify({ accountId, code: "query_failed" }),
      );
      return { ok: false, code: "query_failed" };
    }
    lines = (lineData ?? []) as ParserDocumentLineRow[];
  }

  if (effectiveLineCount(documents, lines) > EXPORT_MAX_LINES) {
    return { ok: false, code: "export_too_large" };
  }

  return {
    ok: true,
    documents,
    discarded: deduped.discarded,
    lines,
  };
}

export function buildExportTables(
  documents: ParserDocumentRow[],
  discarded: ParserDocumentRow[],
  lines: ParserDocumentLineRow[],
): ExportTables {
  return {
    documents: buildDocumentsRows(documents),
    lines: buildLinesRows(documents, lines),
    taxes: buildTaxesRows(documents, lines),
    notices: buildNoticesRows(documents, discarded),
  };
}

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const SPREADSHEET_NS =
  "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const RELATIONSHIPS_NS =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE_RELATIONSHIPS_NS =
  "http://schemas.openxmlformats.org/package/2006/relationships";
const CONTENT_TYPES_NS =
  "http://schemas.openxmlformats.org/package/2006/content-types";

const XLSX_SHEETS: ReadonlyArray<{ name: string; key: keyof ExportTables }> = [
  { name: "Documentos", key: "documents" },
  { name: "Líneas", key: "lines" },
  { name: "Impuestos", key: "taxes" },
  { name: "Avisos", key: "notices" },
];

function xmlEscape(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function columnName(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function buildSheetXml(sheet: ExportSheet): string {
  const cols = sheet.headers
    .map((header, index) => {
      const width = Math.max(12, Math.min(40, header.length + 4));
      return `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`;
    })
    .join("");
  const rows = [sheet.headers, ...sheet.rows]
    .map((row, rowIndex) => {
      const rowNumber = rowIndex + 1;
      const style = rowIndex === 0 ? ' s="1"' : "";
      const cells = row
        .map((cell, cellIndex) => {
          const value = cell ?? "";
          if (value === "") return "";
          const ref = `${columnName(cellIndex)}${rowNumber}`;
          return `<c r="${ref}" t="inlineStr"${style}><is><t xml:space="preserve">${xmlEscape(value)}</t></is></c>`;
        })
        .join("");
      return `<row r="${rowNumber}">${cells}</row>`;
    })
    .join("");
  const colsXml = cols ? `<cols>${cols}</cols>` : "";
  return `${XML_HEADER}<worksheet xmlns="${SPREADSHEET_NS}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>${colsXml}<sheetData>${rows}</sheetData></worksheet>`;
}

function buildContentTypesXml(): string {
  const sheetOverrides = XLSX_SHEETS.map(
    (_, index) =>
      `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
  ).join("");
  return `${XML_HEADER}<Types xmlns="${CONTENT_TYPES_NS}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheetOverrides}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`;
}

function buildRootRelsXml(): string {
  return `${XML_HEADER}<Relationships xmlns="${PACKAGE_RELATIONSHIPS_NS}"><Relationship Id="rId1" Type="${RELATIONSHIPS_NS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
}

function buildWorkbookXml(): string {
  const sheets = XLSX_SHEETS.map(
    ({ name }, index) =>
      `<sheet name="${xmlEscape(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`,
  ).join("");
  return `${XML_HEADER}<workbook xmlns="${SPREADSHEET_NS}" xmlns:r="${RELATIONSHIPS_NS}"><bookViews><workbookView activeTab="0"/></bookViews><sheets>${sheets}</sheets></workbook>`;
}

function buildWorkbookRelsXml(): string {
  const sheetRels = XLSX_SHEETS.map(
    (_, index) =>
      `<Relationship Id="rId${index + 1}" Type="${RELATIONSHIPS_NS}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`,
  ).join("");
  const stylesRel = `<Relationship Id="rId${XLSX_SHEETS.length + 1}" Type="${RELATIONSHIPS_NS}/styles" Target="styles.xml"/>`;
  return `${XML_HEADER}<Relationships xmlns="${PACKAGE_RELATIONSHIPS_NS}">${sheetRels}${stylesRel}</Relationships>`;
}

function buildStylesXml(): string {
  return `${XML_HEADER}<styleSheet xmlns="${SPREADSHEET_NS}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>`;
}

export async function buildXlsxWorkbook(tables: ExportTables): Promise<Uint8Array> {
  const entries: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(buildContentTypesXml()),
    "_rels/.rels": strToU8(buildRootRelsXml()),
    "xl/workbook.xml": strToU8(buildWorkbookXml()),
    "xl/_rels/workbook.xml.rels": strToU8(buildWorkbookRelsXml()),
    "xl/styles.xml": strToU8(buildStylesXml()),
  };
  XLSX_SHEETS.forEach(({ key }, index) => {
    entries[`xl/worksheets/sheet${index + 1}.xml`] = strToU8(
      buildSheetXml(tables[key]),
    );
  });
  return zipSync(entries, { mtime: new Date("2000-01-01T00:00:00Z") });
}

function csvCell(cell: ExportCell): string {
  const value = cell === null ? "" : cell;
  if (/[;"\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function buildCsv(sheet: ExportSheet): Uint8Array {
  const lines = [sheet.headers, ...sheet.rows].map((row) =>
    row.map(csvCell).join(";"),
  );
  const content = `\uFEFF${lines.join("\r\n")}\r\n`;
  return new TextEncoder().encode(content);
}

export function parseExportRequest(
  body: Record<string, unknown>,
): ParseResult<{ format: ExportFormat; filters: ParserExportFilters }> | {
  ok: false;
  code: string;
} {
  const format = body.format;
  if (format !== "xlsx" && format !== "csv") {
    return { ok: false, code: "invalid_format" };
  }

  const rawFilters = body.filters;
  if (
    rawFilters !== undefined &&
    rawFilters !== null &&
    !isPlainObject(rawFilters)
  ) {
    return { ok: false, code: "invalid_filters" };
  }
  const filtersInput = isPlainObject(rawFilters) ? rawFilters : {};
  const filters: ParserExportFilters = {};

  if (filtersInput.document_ids !== undefined) {
    if (!Array.isArray(filtersInput.document_ids)) {
      return { ok: false, code: "invalid_filters" };
    }
    if (
      filtersInput.document_ids.some(
        (id) => typeof id !== "string" || !isUuid(id),
      )
    ) {
      return { ok: false, code: "invalid_filters" };
    }
    if (filtersInput.document_ids.length > EXPORT_MAX_DOCUMENTS) {
      return { ok: false, code: "export_too_large" };
    }
    filters.document_ids = [
      ...new Set(filtersInput.document_ids as string[]),
    ];
  }

  if (filtersInput.status !== undefined) {
    if (!Array.isArray(filtersInput.status)) {
      return { ok: false, code: "invalid_filters" };
    }
    const values = filtersInput.status;
    if (
      values.some(
        (value) =>
          typeof value !== "string" ||
          !(PARSER_STATUSES as readonly string[]).includes(value),
      )
    ) {
      return { ok: false, code: "invalid_filters" };
    }
    filters.status = [...new Set(values)] as ParserStatus[];
  }

  if (filtersInput.doc_type !== undefined) {
    if (!Array.isArray(filtersInput.doc_type)) {
      return { ok: false, code: "invalid_filters" };
    }
    const values = filtersInput.doc_type;
    if (
      values.some(
        (value) =>
          typeof value !== "string" ||
          !(PARSER_DOC_TYPES as readonly string[]).includes(value),
      )
    ) {
      return { ok: false, code: "invalid_filters" };
    }
    filters.doc_type = [...new Set(values)] as ParserDocType[];
  }

  if (filtersInput.from !== undefined) {
    if (!isValidDateOnly(filtersInput.from)) {
      return { ok: false, code: "invalid_filters" };
    }
    filters.from = filtersInput.from.trim();
  }
  if (filtersInput.to !== undefined) {
    if (!isValidDateOnly(filtersInput.to)) {
      return { ok: false, code: "invalid_filters" };
    }
    filters.to = filtersInput.to.trim();
  }
  if (filters.from && filters.to && filters.from > filters.to) {
    return { ok: false, code: "invalid_filters" };
  }

  return { ok: true, value: { format, filters } };
}

export interface CreateExportInput {
  format: ExportFormat;
  filters?: ParserExportFilters;
  now?: () => Date;
}

export async function createExport(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  input: CreateExportInput,
): Promise<ExportResult<{ export: ParserExportDto }>> {
  if (input.format !== "xlsx" && input.format !== "csv") {
    return { ok: false, code: "invalid_format" };
  }
  const filters = input.filters ?? {};
  const now = input.now ?? (() => new Date());

  const queried = await queryExportData(db, accountId, filters);
  if (!queried.ok) return queried;

  const tables = buildExportTables(
    queried.documents,
    queried.discarded,
    queried.lines,
  );
  let bytes: Uint8Array;
  try {
    bytes =
      input.format === "xlsx"
        ? await buildXlsxWorkbook(tables)
        : buildCsv(tables.documents);
  } catch (err) {
    console.error(
      "[parser export] build failed:",
      JSON.stringify({
        accountId,
        code: "export_failed",
        error: err instanceof Error ? err.name : "unknown",
      }),
    );
    return { ok: false, code: "export_failed" };
  }
  if (bytes.byteLength > STORAGE_MAX_BYTES) {
    return { ok: false, code: "export_too_large" };
  }

  const nowDate = now();
  const exportId = randomUUID();
  const ext = input.format;
  const storagePath = buildExportPath(accountId, exportId, ext);
  const fileName = `documentos-${nowDate.toISOString().slice(0, 10)}-${exportId.slice(0, 8)}.${ext}`;
  const contentType =
    input.format === "xlsx"
      ? EXPORT_FORMAT_XLSX_MIME
      : EXPORT_FORMAT_CSV_MIME;

  try {
    await uploadObject(
      db as unknown as ParserStorageClient,
      PARSER_BUCKET,
      storagePath,
      bytes,
      contentType,
    );
  } catch (err) {
    const code =
      err && typeof err === "object" && (err as { code?: unknown }).code === "too_large"
        ? "export_too_large"
        : "export_failed";
    console.error(
      "[parser export] upload failed:",
      JSON.stringify({ accountId, exportId, code }),
    );
    return { ok: false, code };
  }

  const rowCount =
    tables.documents.rows.length +
    tables.lines.rows.length +
    tables.taxes.rows.length +
    tables.notices.rows.length;
  const documentCount = queried.documents.length;

  const inserted = await db
    .from("parser_exports")
    .insert({
      id: exportId,
      account_id: accountId,
      created_by: userId,
      format: input.format,
      filters,
      status: "completed",
      file_name: fileName,
      storage_path: storagePath,
      size_bytes: bytes.byteLength,
      row_count: rowCount,
      document_count: documentCount,
      expires_at: null,
      created_at: nowDate.toISOString(),
    })
    .select("*")
    .single();
  if (inserted.error || !inserted.data) {
    try {
      await db.storage.from(PARSER_BUCKET).remove([storagePath]);
    } catch {
      // best-effort cleanup of the uploaded export
    }
    console.error(
      "[parser export] insert failed:",
      JSON.stringify({ accountId, exportId, code: "export_failed" }),
    );
    return { ok: false, code: "export_failed" };
  }

  const idsToMark = queried.documents
    .filter((doc) => doc.status === "parsed" || doc.status === "approved")
    .map((doc) => doc.id);
  if (idsToMark.length > 0) {
    const update = await db
      .from("parser_documents")
      .update({
        status: "exported",
        updated_at: nowDate.toISOString(),
      })
      .eq("account_id", accountId)
      .eq("purpose", "parser")
      .in("id", idsToMark)
      .in("status", ["parsed", "approved"]);
    if ((update as { error?: unknown } | null)?.error) {
      try {
        await db.storage.from(PARSER_BUCKET).remove([storagePath]);
        await db
          .from("parser_exports")
          .delete()
          .eq("id", exportId)
          .eq("account_id", accountId);
      } catch {
        // best-effort rollback
      }
      console.error(
        "[parser export] mark exported failed:",
        JSON.stringify({ accountId, exportId, code: "export_failed" }),
      );
      return { ok: false, code: "export_failed" };
    }
  }

  const createdRow = inserted.data as Partial<{
    created_at: string;
  }>;
  return {
    ok: true,
    export: {
      id: exportId,
      format: input.format,
      file_name: fileName,
      row_count: rowCount,
      document_count: documentCount,
      created_at:
        typeof createdRow.created_at === "string"
          ? createdRow.created_at
          : nowDate.toISOString(),
      download_url: `/api/parser/exports/${exportId}/download`,
    },
  };
}

export async function getParserExport(
  db: SupabaseClient,
  accountId: string,
  id: string,
): Promise<
  ExportResult<{
    export: {
      id: string;
      account_id: string;
      format: ExportFormat;
      status: string;
      file_name: string;
      storage_path: string;
    };
  }>
> {
  const { data, error } = await db
    .from("parser_exports")
    .select("id, account_id, format, status, file_name, storage_path")
    .eq("id", id)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) {
    console.error(
      "[parser export] lookup failed:",
      JSON.stringify({ accountId, id, code: "query_failed" }),
    );
    return { ok: false, code: "query_failed" };
  }
  if (!data) return { ok: false, code: "export_not_found" };
  return {
    ok: true,
    export: data as {
      id: string;
      account_id: string;
      format: ExportFormat;
      status: string;
      file_name: string;
      storage_path: string;
    },
  };
}
