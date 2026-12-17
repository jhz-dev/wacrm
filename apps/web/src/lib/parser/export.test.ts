import { XMLParser, XMLValidator } from "fast-xml-parser";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";

import {
  creditNoteXml,
  debitNoteXml,
  invoiceXml,
  xmlBytes,
} from "./__fixtures__/ubl";
import {
  EXPORT_FORMAT_CSV_MIME,
  EXPORT_FORMAT_XLSX_MIME,
  buildCsv,
  buildDocumentsRows,
  buildNoticesRows,
  buildTaxesRows,
  buildXlsxWorkbook,
  buildExportTables,
  buildLinesRows,
  createExport,
  dedupeByCufe,
  getParserExport,
  parseExportRequest,
  queryExportData,
} from "./export";
import {
  createFakeParserDb,
  makeDocumentRow,
  makeLineRow,
} from "./fake-db.test-helper";
import { EXPORT_MAX_DOCUMENTS, EXPORT_MAX_LINES } from "./limits";
import type { CanonicalDocument, ParserDocumentRow } from "./types";
import { validateCanonical } from "./validation";
import { parseUbl } from "./xml";

const ACCOUNT = "acc-1";
const USER = "user-1";

function docFromXml(
  xml: string,
  overrides: Partial<ParserDocumentRow> = {},
): ParserDocumentRow {
  const canonical = parseUbl(xmlBytes(xml)).document;
  const id = overrides.id ?? "11111111-1111-4111-8111-111111111111";
  return makeDocumentRow({
    id,
    account_id: ACCOUNT,
    doc_type: canonical.document_type,
    cufe: canonical.cufe,
    extracted: canonical,
    validation: validateCanonical(canonical),
    status: "parsed",
    storage_path: `account-${ACCOUNT}/documents/${id}.xml`,
    ...overrides,
  });
}

type XmlNode = Record<string, unknown>;

const xlsxParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  trimValues: false,
});

function asNode(value: unknown): XmlNode | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as XmlNode)
    : null;
}

function nodeList(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function xmlText(value: unknown): string {
  if (typeof value === "string") return value;
  const node = asNode(value);
  if (!node) return "";
  const text = node["#text"];
  return typeof text === "string" ? text : "";
}

function readXlsxParts(bytes: Uint8Array): Record<string, string> {
  const zip = unzipSync(bytes);
  const parts: Record<string, string> = {};
  for (const [name, data] of Object.entries(zip)) {
    parts[name] = strFromU8(data);
  }
  return parts;
}

function xlsxSheetNames(parts: Record<string, string>): string[] {
  const workbook = asNode(xlsxParser.parse(parts["xl/workbook.xml"])?.workbook);
  const sheets = asNode(workbook?.sheets);
  return nodeList(sheets?.sheet).map((sheet) => {
    const node = asNode(sheet);
    return String(node?.["@_name"] ?? "");
  });
}

function xlsxSheetCells(
  parts: Record<string, string>,
  sheetIndex: number,
): { cells: Map<string, string>; rowCount: number } {
  const sheet = asNode(
    xlsxParser.parse(parts[`xl/worksheets/sheet${sheetIndex + 1}.xml`])
      ?.worksheet,
  );
  const sheetData = asNode(sheet?.sheetData);
  const rows = nodeList(sheetData?.row);
  const cells = new Map<string, string>();
  for (const row of rows) {
    for (const cell of nodeList(asNode(row)?.c)) {
      const node = asNode(cell);
      const ref = String(node?.["@_r"] ?? "");
      const is = asNode(node?.is);
      if (ref) cells.set(ref, xmlText(is?.t));
    }
  }
  return { cells, rowCount: rows.length };
}

describe("parser/export — row builders", () => {
  it("builds Documentos rows with totals per currency and negative credit notes", () => {
    const invoice = docFromXml(invoiceXml(), {
      id: "11111111-1111-4111-8111-111111111111",
    });
    const credit = docFromXml(creditNoteXml(), {
      id: "22222222-2222-4222-8222-222222222222",
    });
    const sheet = buildDocumentsRows([invoice, credit]);
    expect(sheet.headers[0]).toBe("Tipo");
    expect(sheet.headers).toContain("CUFE");
    expect(sheet.rows).toHaveLength(3);

    const invoiceRow = sheet.rows[0];
    expect(invoiceRow[0]).toBe("invoice");
    expect(invoiceRow[1]).toBe("FV");
    expect(invoiceRow[2]).toBe("1001");
    expect(invoiceRow[4]).toBe("900123456-7");
    expect(invoiceRow[9]).toBe("COP");
    expect(invoiceRow[10]).toBe("1000.00");
    expect(invoiceRow[13]).toBe("190.00");
    expect(invoiceRow[17]).toBe("190.00");
    expect(invoiceRow[18]).toBe("1190.00");
    expect(invoiceRow[19]).toBe("a".repeat(96));

    const creditRow = sheet.rows[1];
    expect(creditRow[0]).toBe("credit_note");
    expect(creditRow[9]).toBe("COP");
    expect(creditRow[10]).toBe("-1000.00");
    expect(creditRow[13]).toBe("-190.00");
    expect(creditRow[17]).toBe("-190.00");
    expect(creditRow[18]).toBe("-1190.00");
    expect(creditRow[20]).toBe("FV1001");

    const totalRow = sheet.rows[2];
    expect(totalRow[0]).toBe("TOTAL COP");
    expect(totalRow[10]).toBe("0.00");
    expect(totalRow[18]).toBe("0.00");
  });

  it("builds Líneas rows from DB lines (with negative credit note amounts) and falls back to extracted lines", () => {
    const invoice = docFromXml(invoiceXml());
    const credit = docFromXml(creditNoteXml(), {
      id: "22222222-2222-4222-8222-222222222222",
    });
    const dbLine = makeLineRow({
      account_id: ACCOUNT,
      document_id: invoice.id,
      line_number: 1,
      description: "DB line",
      quantity: 2,
      unit_price: 500,
      tax_base: 1000,
      tax_rate: 19,
      tax_amount: 190,
      line_total: 1000,
    });
    const sheet = buildLinesRows([invoice, credit], [dbLine]);
    expect(sheet.rows).toHaveLength(2);
    expect(sheet.rows[0]).toMatchObject([
      "FV-1001",
      "a".repeat(96),
      "invoice",
      "1",
      "ITEM-1",
      "DB line",
      "EA",
      "2",
      "500",
      "0.00",
      "0.00",
      "1000.00",
      "19",
      "190.00",
      "0.00",
      "1000.00",
    ]);
    const creditLine = sheet.rows[1];
    expect(creditLine[0]).toBe("NC1001");
    expect(creditLine[11]).toBe("-1000.00");
    expect(creditLine[13]).toBe("-190.00");
    expect(creditLine[15]).toBe("-1000.00");
    expect(creditLine[2]).toBe("credit_note");
  });

  it("builds Impuestos rows for document taxes/withholdings and line taxes", () => {
    const invoice = docFromXml(invoiceXml());
    const credit = docFromXml(creditNoteXml(), {
      id: "22222222-2222-4222-8222-222222222222",
    });
    const sheet = buildTaxesRows([invoice, credit]);
    expect(sheet.headers).toEqual([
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
    ]);
    const docTax = sheet.rows[0];
    expect(docTax[0]).toBe("FV-1001");
    expect(docTax[2]).toBe("documento");
    expect(docTax[5]).toBe("IVA");
    expect(docTax[7]).toBe("1000.00");
    expect(docTax[9]).toBe("190.00");
    // line-level taxes are present too
    expect(sheet.rows.some((row) => row[2] === "linea")).toBe(true);
    const creditRow = sheet.rows.find((row) => row[0] === "NC1001");
    expect(creditRow?.[9]).toBe("-190.00");
  });

  it("builds Avisos rows from validation issues, review notes, credit notes and dedupe discards", () => {
    const base = docFromXml(invoiceXml());
    const withIssues = {
      ...base,
      review_note: "Revisar con contador",
      validation: {
        ok: false,
        checks: [],
        issues: [
          {
            code: "arithmetic_payable",
            severity: "error" as const,
            field: "totals.payable_amount",
            messageKey: "arithmetic_payable",
          },
        ],
        summary: { errors: 1, warnings: 0, info: 0 },
      },
    };
    const credit = docFromXml(creditNoteXml(), {
      id: "22222222-2222-4222-8222-222222222222",
    });
    const discarded = docFromXml(invoiceXml(), {
      id: "33333333-3333-4333-8333-333333333333",
    });
    const sheet = buildNoticesRows([withIssues, credit], [discarded]);
    expect(
      sheet.rows.some(
        (row) => row[3] === "arithmetic_payable" && row[2] === "error",
      ),
    ).toBe(true);
    expect(sheet.rows.some((row) => row[3] === "review_note")).toBe(true);
    expect(
      sheet.rows.some(
        (row) => row[3] === "credit_note_negative" && row[2] === "info",
      ),
    ).toBe(true);
    expect(
      sheet.rows.some(
        (row) => row[3] === "duplicate_cufe" && row[2] === "warning",
      ),
    ).toBe(true);
  });
});

describe("parser/export — dedupe and eligibility", () => {
  it("dedupes by CUFE preferring approved > parsed > exported then most recent", () => {
    const base = (overrides: Partial<ParserDocumentRow>) =>
      makeDocumentRow({
        account_id: ACCOUNT,
        cufe: "a".repeat(96),
        status: "parsed",
        created_at: "2026-12-10T00:00:00.000Z",
        ...overrides,
      });
    const approvedOlder = base({
      id: "11111111-1111-4111-8111-111111111111",
      status: "approved",
      created_at: "2026-12-01T00:00:00.000Z",
    });
    const parsedNewer = base({
      id: "22222222-2222-4222-8222-222222222222",
      status: "parsed",
      created_at: "2026-12-12T00:00:00.000Z",
    });
    const exported = base({
      id: "33333333-3333-4333-8333-333333333333",
      status: "exported",
    });
    const result = dedupeByCufe([parsedNewer, exported, approvedOlder]);
    expect(result.documents.map((doc) => doc.id)).toEqual([approvedOlder.id]);
    expect(result.discarded.map((doc) => doc.id).sort()).toEqual(
      [parsedNewer.id, exported.id].sort(),
    );

    const newerParsed = base({
      id: "44444444-4444-4444-8444-444444444444",
      status: "parsed",
      created_at: "2026-12-14T00:00:00.000Z",
    });
    const olderParsed = base({
      id: "55555555-5555-4555-8555-555555555555",
      status: "parsed",
      created_at: "2026-12-02T00:00:00.000Z",
    });
    expect(
      dedupeByCufe([olderParsed, newerParsed]).documents[0].id,
    ).toBe(newerParsed.id);

    const noCufeA = base({ id: "66666666-6666-4666-8666-666666666666", cufe: null });
    const noCufeB = base({ id: "77777777-7777-4777-8777-777777777777", cufe: null });
    const kept = dedupeByCufe([noCufeA, noCufeB]);
    expect(kept.documents).toHaveLength(2);
    expect(kept.discarded).toHaveLength(0);
  });

  it("queries only eligible account documents, applies filters and ignores foreign ids", async () => {
    const parsed = docFromXml(invoiceXml(), {
      id: "11111111-1111-4111-8111-111111111111",
      status: "parsed",
      created_at: "2026-12-10T00:00:00.000Z",
    });
    const approved = docFromXml(debitNoteXml(), {
      id: "22222222-2222-4222-8222-222222222222",
      status: "approved",
      created_at: "2026-12-11T00:00:00.000Z",
    });
    const exported = docFromXml(creditNoteXml(), {
      id: "33333333-3333-4333-8333-333333333333",
      status: "exported",
      created_at: "2026-12-12T00:00:00.000Z",
    });
    const needsReview = docFromXml(invoiceXml(), {
      id: "44444444-4444-4444-8444-444444444444",
      cufe: "8".repeat(96),
      status: "needs_review",
    });
    const failed = docFromXml(invoiceXml(), {
      id: "55555555-5555-4555-8555-555555555555",
      cufe: "9".repeat(96),
      status: "failed",
    });
    const foreign = docFromXml(invoiceXml(), {
      id: "66666666-6666-4666-8666-666666666666",
      account_id: "acc-other",
      cufe: "7".repeat(96),
      status: "approved",
    });
    const receipt = makeDocumentRow({
      id: "77777777-7777-4777-8777-777777777777",
      account_id: ACCOUNT,
      purpose: "payment_receipt",
      input_kind: "pdf",
      status: "needs_review",
      doc_type: null,
    });
    const fake = createFakeParserDb({
      documents: [
        parsed,
        approved,
        exported,
        needsReview,
        failed,
        foreign,
        receipt,
      ],
    });

    const all = await queryExportData(fake.db, ACCOUNT, {});
    expect(all.ok).toBe(true);
    if (!all.ok) return;
    expect(all.documents.map((doc) => doc.id)).toEqual([
      parsed.id,
      exported.id,
      approved.id,
    ]);
    expect(all.documents.some((doc) => doc.account_id !== ACCOUNT)).toBe(false);
    expect(all.documents.some((doc) => doc.id === receipt.id)).toBe(false);

    const filtered = await queryExportData(fake.db, ACCOUNT, {
      status: ["exported", "needs_review"],
      doc_type: ["credit_note"],
    });
    expect(filtered.ok).toBe(true);
    if (filtered.ok) {
      expect(filtered.documents.map((doc) => doc.id)).toEqual([exported.id]);
    }

    const foreignIds = await queryExportData(fake.db, ACCOUNT, {
      document_ids: [foreign.id, parsed.id],
    });
    expect(foreignIds.ok).toBe(true);
    if (foreignIds.ok) {
      expect(foreignIds.documents.map((doc) => doc.id)).toEqual([parsed.id]);
    }

    const dateRange = await queryExportData(fake.db, ACCOUNT, {
      from: "2026-12-11",
      to: "2026-12-11",
    });
    expect(dateRange.ok).toBe(true);
    if (dateRange.ok) {
      expect(dateRange.documents.map((doc) => doc.id)).toEqual([approved.id]);
    }
  });

  it("enforces the 2000 documents and 10000 lines limits without side effects", async () => {
    const docs = Array.from({ length: EXPORT_MAX_DOCUMENTS + 1 }, (_, i) =>
      makeDocumentRow({
        id: `11111111-1111-4111-8111-${i.toString(16).padStart(12, "0")}`,
        account_id: ACCOUNT,
        cufe: null,
        status: "parsed",
      }),
    );
    const fake = createFakeParserDb({ documents: docs });
    expect(await queryExportData(fake.db, ACCOUNT, {})).toEqual({
      ok: false,
      code: "export_too_large",
    });

    const hugeLines = Array.from({ length: EXPORT_MAX_LINES + 1 }, () => ({
      line_number: 1,
      description: "x",
    }));
    const extracted = {
      ...parseUbl(xmlBytes(invoiceXml())).document,
      lines: hugeLines,
    } as unknown as CanonicalDocument;
    const lineFake = createFakeParserDb({
      documents: [
        makeDocumentRow({
          account_id: ACCOUNT,
          status: "parsed",
          extracted,
        }),
      ],
    });
    expect(await queryExportData(lineFake.db, ACCOUNT, {})).toEqual({
      ok: false,
      code: "export_too_large",
    });
  });
});

describe("parser/export — file formats", () => {
  it("builds an XLSX workbook with exactly the 4 required sheets and readable values", async () => {
    const invoice = docFromXml(invoiceXml());
    const credit = docFromXml(creditNoteXml(), {
      id: "22222222-2222-4222-8222-222222222222",
    });
    const tables = buildExportTables([invoice, credit], [], []);
    const bytes = await buildXlsxWorkbook(tables);
    expect(bytes.byteLength).toBeGreaterThan(100);

    const parts = readXlsxParts(bytes);
    expect(Object.keys(parts).sort()).toEqual([
      "[Content_Types].xml",
      "_rels/.rels",
      "xl/_rels/workbook.xml.rels",
      "xl/styles.xml",
      "xl/workbook.xml",
      "xl/worksheets/sheet1.xml",
      "xl/worksheets/sheet2.xml",
      "xl/worksheets/sheet3.xml",
      "xl/worksheets/sheet4.xml",
    ]);
    for (const xml of Object.values(parts)) {
      expect(XMLValidator.validate(xml)).toBe(true);
    }
    expect(xlsxSheetNames(parts)).toEqual([
      "Documentos",
      "Líneas",
      "Impuestos",
      "Avisos",
    ]);
    const docsSheet = xlsxSheetCells(parts, 0);
    expect(docsSheet.cells.get("A1")).toBe("Tipo");
    expect(docsSheet.cells.get("C2")).toBe("1001");
    expect(docsSheet.cells.get("K3")).toBe("-1000.00");
    expect(docsSheet.cells.get("A4")).toBe("TOTAL COP");
    expect(docsSheet.rowCount).toBe(4);
    const noticesSheet = xlsxSheetCells(parts, 3);
    expect(noticesSheet.rowCount).toBe(2);
    expect(noticesSheet.cells.get("D2")).toBe("credit_note_negative");
  });

  it("keeps decimal strings as text and escapes XML-sensitive characters", async () => {
    const tricky = `a&b<c>"d"'e'`;
    const bytes = await buildXlsxWorkbook({
      documents: {
        headers: ["Tipo", "Monto"],
        rows: [[tricky, "-1000.00"]],
      },
      lines: { headers: ["Documento"], rows: [] },
      taxes: { headers: ["Documento"], rows: [] },
      notices: { headers: ["Documento"], rows: [] },
    });
    const parts = readXlsxParts(bytes);
    for (const xml of Object.values(parts)) {
      expect(XMLValidator.validate(xml)).toBe(true);
    }
    const docsSheet = xlsxSheetCells(parts, 0);
    expect(docsSheet.cells.get("A2")).toBe(tricky);
    expect(docsSheet.cells.get("B2")).toBe("-1000.00");
    expect(parts["xl/worksheets/sheet1.xml"]).toContain(
      't="inlineStr"',
    );
    expect(parts["xl/worksheets/sheet1.xml"]).not.toContain('t="n"');
  });

  it("builds CSV with UTF-8 BOM, semicolon separators and escaping", () => {
    const bytes = buildCsv({
      headers: ["A", "B"],
      rows: [
        ["x;y", 'say "hi"'],
        ["line\nbreak", null],
      ],
    });
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const decoded = new TextDecoder("utf-8").decode(bytes);
    expect(decoded.startsWith("A;B\r\n")).toBe(true);
    expect(decoded).toContain('"x;y";"say ""hi"""');
    expect(decoded).toContain('"line\nbreak";');

    const invoice = docFromXml(invoiceXml());
    const docCsv = buildCsv(buildDocumentsRows([invoice]));
    const docText = new TextDecoder("utf-8").decode(docCsv);
    expect(docText).toContain("Tipo;Prefijo;Número");
    expect(docText).toContain("FV;1001");
    expect(docText).toContain("TOTAL COP");
  });
});

describe("parser/export — request parsing and createExport", () => {
  it("validates format/filters", () => {
    const ok = parseExportRequest({
      format: "xlsx",
      filters: {
        status: ["approved", "parsed"],
        doc_type: ["invoice"],
        from: "2026-12-01",
        to: "2026-12-31",
        document_ids: ["11111111-1111-4111-8111-111111111111"],
      },
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.format).toBe("xlsx");
      expect(ok.value.filters.document_ids).toHaveLength(1);
    }
    expect(parseExportRequest({ format: "pdf" })).toEqual({
      ok: false,
      code: "invalid_format",
    });
    expect(parseExportRequest({ format: "csv", filters: { from: "nope" } })).toEqual({
      ok: false,
      code: "invalid_filters",
    });
    expect(
      parseExportRequest({
        format: "csv",
        filters: { document_ids: ["not-a-uuid"] },
      }),
    ).toEqual({ ok: false, code: "invalid_filters" });
    expect(
      parseExportRequest({
        format: "csv",
        filters: { status: ["nope"] },
      }),
    ).toEqual({ ok: false, code: "invalid_filters" });
    const tooManyIds = Array.from(
      { length: EXPORT_MAX_DOCUMENTS + 1 },
      (_, i) =>
        `11111111-1111-4111-8111-${i.toString(16).padStart(12, "0")}`,
    );
    expect(
      parseExportRequest({
        format: "csv",
        filters: { document_ids: tooManyIds },
      }),
    ).toEqual({ ok: false, code: "export_too_large" });
  });

  it("creates an XLSX export, stores it privately, inserts parser_exports and marks parsed/approved as exported", async () => {
    const parsed = docFromXml(invoiceXml(), {
      id: "11111111-1111-4111-8111-111111111111",
      status: "parsed",
    });
    const approved = docFromXml(debitNoteXml(), {
      id: "22222222-2222-4222-8222-222222222222",
      status: "approved",
      created_at: "2026-12-16T00:00:00.000Z",
    });
    const alreadyExported = docFromXml(creditNoteXml(), {
      id: "33333333-3333-4333-8333-333333333333",
      status: "exported",
    });
    const fake = createFakeParserDb({
      documents: [parsed, approved, alreadyExported],
    });

    const result = await createExport(fake.db, ACCOUNT, USER, {
      format: "xlsx",
      filters: { status: ["parsed", "approved", "exported"] },
      now: () => new Date("2026-12-15T12:00:00.000Z"),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.export).toMatchObject({
      format: "xlsx",
      document_count: 3,
      download_url: `/api/parser/exports/${result.export.id}/download`,
      created_at: "2026-12-15T12:00:00.000Z",
    });
    expect(result.export.file_name).toMatch(/^documentos-2026-12-15-.*\.xlsx$/);
    expect(result.export.row_count).toBeGreaterThan(0);

    expect(fake.uploads).toHaveLength(1);
    expect(fake.uploads[0]).toMatchObject({
      bucket: "parser-documents",
      path: `account-${ACCOUNT}/exports/${result.export.id}.xlsx`,
      contentType: EXPORT_FORMAT_XLSX_MIME,
    });
    expect(fake.exports()).toHaveLength(1);
    expect(fake.exports()[0]).toMatchObject({
      id: result.export.id,
      account_id: ACCOUNT,
      created_by: USER,
      format: "xlsx",
      filters: { status: ["parsed", "approved", "exported"] },
      status: "completed",
      storage_path: `account-${ACCOUNT}/exports/${result.export.id}.xlsx`,
      size_bytes: fake.uploads[0].bytes.byteLength,
      document_count: 3,
      expires_at: null,
    });

    const byId = new Map(fake.documents().map((doc) => [doc.id, doc.status]));
    expect(byId.get(parsed.id)).toBe("exported");
    expect(byId.get(approved.id)).toBe("exported");
    expect(byId.get(alreadyExported.id)).toBe("exported");

    const parts = readXlsxParts(fake.uploads[0].bytes);
    expect(xlsxSheetNames(parts)).toEqual([
      "Documentos",
      "Líneas",
      "Impuestos",
      "Avisos",
    ]);
  });

  it("creates a flat CSV export with BOM and semicolons", async () => {
    const parsed = docFromXml(invoiceXml(), { status: "parsed" });
    const fake = createFakeParserDb({ documents: [parsed] });
    const result = await createExport(fake.db, ACCOUNT, USER, {
      format: "csv",
      filters: {},
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(fake.uploads[0].contentType).toBe(EXPORT_FORMAT_CSV_MIME);
    const bytes = fake.uploads[0].bytes;
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder("utf-8").decode(bytes);
    expect(text).toContain("Tipo;Prefijo;Número");
    expect(fake.documents()[0].status).toBe("exported");
  });

  it("allows an empty selection to produce a headers-only export", async () => {
    const fake = createFakeParserDb();
    const result = await createExport(fake.db, ACCOUNT, USER, {
      format: "csv",
      filters: {},
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.export.document_count).toBe(0);
    expect(fake.uploads).toHaveLength(1);
    const text = new TextDecoder("utf-8").decode(fake.uploads[0].bytes);
    expect(text).toContain("Tipo;Prefijo;Número");
  });

  it("cleans up and fails when storage/insert/mark fail", async () => {
    const parsed = docFromXml(invoiceXml(), { status: "parsed" });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const uploadFail = createFakeParserDb({
      documents: [parsed],
      uploadError: { message: "down" },
    });
    expect(
      await createExport(uploadFail.db, ACCOUNT, USER, { format: "csv" }),
    ).toEqual({ ok: false, code: "export_failed" });
    expect(uploadFail.exports()).toHaveLength(0);
    expect(uploadFail.documents()[0].status).toBe("parsed");

    const insertFail = createFakeParserDb({
      documents: [parsed],
      insertError: { message: "down" },
    });
    expect(
      await createExport(insertFail.db, ACCOUNT, USER, { format: "csv" }),
    ).toEqual({ ok: false, code: "export_failed" });
    expect(insertFail.uploads).toHaveLength(1);
    expect(insertFail.removes).toEqual([[insertFail.uploads[0].path]]);
    expect(insertFail.exports()).toHaveLength(0);

    const markFail = createFakeParserDb({
      documents: [parsed],
      updateError: { message: "down" },
    });
    expect(
      await createExport(markFail.db, ACCOUNT, USER, { format: "csv" }),
    ).toEqual({ ok: false, code: "export_failed" });
    expect(markFail.exports()).toHaveLength(0);
    expect(markFail.removes).toEqual([[markFail.uploads[0].path]]);
  });

  it("looks up exports scoped to the session account", async () => {
    const fake = createFakeParserDb({
      exports: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          account_id: ACCOUNT,
          created_by: USER,
          format: "csv",
          filters: {},
          status: "completed",
          file_name: "export.csv",
          storage_path: `account-${ACCOUNT}/exports/11111111-1111-4111-8111-111111111111.csv`,
          size_bytes: 10,
          row_count: 1,
          document_count: 1,
          expires_at: null,
          created_at: "2026-12-15T00:00:00.000Z",
        },
      ],
    });
    expect(
      await getParserExport(fake.db, ACCOUNT, "11111111-1111-4111-8111-111111111111"),
    ).toMatchObject({ ok: true });
    expect(
      await getParserExport(fake.db, "acc-other", "11111111-1111-4111-8111-111111111111"),
    ).toEqual({ ok: false, code: "export_not_found" });
  });
});
