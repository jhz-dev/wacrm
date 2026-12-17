import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ParserApiError,
  approveParserDocument,
  buildParserDocumentsQuery,
  createParserExport,
  deleteParserDocument,
  getParserDocument,
  hasPendingParserDocuments,
  listParserDocuments,
  parserDocumentNumber,
  parserDocumentSupplier,
  parserDocumentTotal,
  parserErrorMessage,
  parserUploadErrorCode,
  retryParserDocument,
  updateParserDocument,
  uploadParserDocument,
  validateParserUploadFile,
  type ParserDocumentRow,
} from "./client";
import { XML_MAX_BYTES } from "./limits";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function row(overrides: Partial<ParserDocumentRow> = {}): ParserDocumentRow {
  return {
    id: "doc-1",
    account_id: "acc-1",
    source_channel: "web_upload",
    input_kind: "xml",
    doc_type: "invoice",
    status: "parsed",
    purpose: "parser",
    payment_request_id: null,
    contact_id: null,
    conversation_id: null,
    message_id: null,
    uploaded_by: null,
    storage_bucket: "parser-documents",
    storage_path: "account-acc-1/documents/doc-1.xml",
    original_filename: "factura.xml",
    declared_mime: "application/xml",
    detected_mime: "application/xml",
    size_bytes: 100,
    sha256: null,
    extraction_method: "xml",
    provider: null,
    model: null,
    prompt_tokens: null,
    completion_tokens: null,
    cost_usd: null,
    cost_cop: null,
    usd_cop_rate: null,
    cufe: null,
    extracted: {
      document_type: "invoice",
      ubl_version: null,
      customization_id: null,
      invoice_type_code: null,
      prefix: "SET",
      number: "1001",
      issue_date: "2026-12-15",
      issue_time: null,
      cufe: null,
      currency: "COP",
      supplier: {
        name: "Proveedor SAS",
        id_type: null,
        id_number: "900123456",
        check_digit: null,
        address: null,
        city: null,
        department: null,
        country: null,
        tax_level_code: null,
        tax_scheme: null,
      },
      customer: null,
      totals: {
        line_extension: "100.00",
        tax_exclusive: "100.00",
        tax_inclusive: "119.00",
        allowance_total: "0.00",
        charge_total: "0.00",
        prepaid_amount: "0.00",
        payable_amount: "119.00",
      },
      taxes: [],
      withholdings: [],
      lines: [],
      payment_means: [],
      payment_terms: null,
      referenced_invoice: null,
      referenced_cufe: null,
      discrepancy_response: null,
      notes: [],
    },
    validation: null,
    review_note: null,
    reviewed_by: null,
    reviewed_at: null,
    attempts: 0,
    error_code: null,
    error_message: null,
    next_attempt_at: "2026-12-15T12:00:00.000Z",
    locked_at: null,
    locked_by: null,
    lease_until: null,
    retention_until: null,
    created_at: "2026-12-15T12:00:00.000Z",
    updated_at: "2026-12-15T12:00:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("parser client query builders", () => {
  it("serializes filters and omits empty values", () => {
    const qs = buildParserDocumentsQuery({
      status: ["needs_review", "failed"],
      doc_type: ["invoice"],
      source_channel: "whatsapp_media",
      from: "2026-12-01",
      to: "2026-12-31",
      q: "  SET-1001 ",
      limit: 25,
      offset: 50,
    });
    const params = new URLSearchParams(qs);
    expect(params.get("status")).toBe("needs_review,failed");
    expect(params.get("doc_type")).toBe("invoice");
    expect(params.get("source_channel")).toBe("whatsapp_media");
    expect(params.get("from")).toBe("2026-12-01");
    expect(params.get("to")).toBe("2026-12-31");
    expect(params.get("q")).toBe("SET-1001");
    expect(params.get("limit")).toBe("25");
    expect(params.get("offset")).toBe("50");

    expect(buildParserDocumentsQuery({ q: "   " })).toBe("");
  });

  it("builds display helpers without floats", () => {
    expect(parserDocumentNumber(row())).toBe("SET-1001");
    expect(parserDocumentSupplier(row())).toBe("Proveedor SAS");
    expect(parserDocumentTotal(row())).toBe("119.00 COP");
    const empty = row({ extracted: null, doc_type: null });
    expect(parserDocumentNumber(empty)).toBe("—");
    expect(parserDocumentSupplier(empty)).toBe("—");
    expect(parserDocumentTotal(empty)).toBe("—");
  });
});

describe("parser client document APIs", () => {
  it("lists documents and normalizes the page shape", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        jsonResponse({ documents: [row()], limit: 50, offset: 0, next_offset: 50 }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const page = await listParserDocuments({ status: ["parsed"], limit: 50 });
    expect(page.documents).toHaveLength(1);
    expect(page.next_offset).toBe(50);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/parser/documents?status=parsed&limit=50");
    expect(init.cache).toBe("no-store");
  });

  it("maps server errors to ParserApiError with code and localized message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({ error: "Documento no encontrado.", code: "not_found" }, 404),
      ),
    );
    await expect(listParserDocuments()).rejects.toMatchObject({
      name: "ParserApiError",
      status: 404,
      code: "not_found",
      message: "Documento no encontrado.",
    });
    const err = new ParserApiError(404, "not_found", "Documento no encontrado.");
    expect(parserErrorMessage(err, "fallback")).toBe("Documento no encontrado.");
    expect(parserErrorMessage(new Error("boom"), "fallback")).toBe("fallback");
  });

  it("uploads a file as multipart form-data and reports duplicates", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ document: row(), duplicate: true }, 200),
    );
    vi.stubGlobal("fetch", fetchMock);
    const file = new File(["<xml/>"], "factura.xml", {
      type: "application/xml",
    });

    const result = await uploadParserDocument(file);
    expect(result.duplicate).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/parser/documents");
    expect(init.method).toBe("POST");
    expect(init.body).toBeInstanceOf(FormData);
    const headers = init.headers as Headers;
    expect(headers.get("Content-Type")).toBeNull();
  });

  it("gets detail with a fallback file URL", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ document: row(), lines: [] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const detail = await getParserDocument("doc-1");
    expect(detail.file_url).toBe("/api/parser/documents/doc-1/file");
    expect(detail.lines).toEqual([]);
  });

  it("updates, approves, retries and deletes a document", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ document: row({ status: "parsed" }) }))
      .mockResolvedValueOnce(jsonResponse({ document: row({ status: "approved" }) }))
      .mockResolvedValueOnce(jsonResponse({ document: row({ status: "queued" }) }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    const updated = await updateParserDocument("doc-1", {
      extracted: { document_type: "invoice" },
      lines: [],
      review_note: "ok",
    });
    expect(updated.status).toBe("parsed");
    expect(JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body))).toEqual({
      extracted: { document_type: "invoice" },
      lines: [],
      review_note: "ok",
    });
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[1].method).toBe("PATCH");

    const approved = await approveParserDocument("doc-1", "revisado");
    expect(approved.status).toBe("approved");
    expect((fetchMock.mock.calls[1] as [string, RequestInit])[0]).toBe(
      "/api/parser/documents/doc-1/approve",
    );
    expect(JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body))).toEqual({
      review_note: "revisado",
    });

    const retried = await retryParserDocument("doc-1");
    expect(retried.status).toBe("queued");
    expect((fetchMock.mock.calls[2] as [string, RequestInit])[0]).toBe(
      "/api/parser/documents/doc-1/retry",
    );

    await deleteParserDocument("doc-1");
    expect((fetchMock.mock.calls[3] as [string, RequestInit])[1].method).toBe(
      "DELETE",
    );
  });

  it("creates exports with only non-empty filters and fills download_url", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(
        {
          export: {
            id: "exp-1",
            format: "xlsx",
            file_name: "documentos.xlsx",
            row_count: 1,
            document_count: 1,
            created_at: "2026-12-15T12:00:00.000Z",
            download_url: "",
          },
        },
        201,
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await createParserExport({
      format: "xlsx",
      filters: { from: "2026-12-01", status: ["approved"] },
    });
    expect(result.download_url).toBe("/api/parser/exports/exp-1/download");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/parser/export");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      format: "xlsx",
      filters: { from: "2026-12-01", status: ["approved"] },
    });
  });
});

describe("parser client upload validation and polling helpers", () => {
  it("validates empty, unsupported and oversized files with kind limits", () => {
    expect(
      validateParserUploadFile({ name: "a.xml", type: "", size: 0 }),
    ).toEqual({ ok: false, code: "empty" });
    expect(
      validateParserUploadFile({ name: "a.docx", type: "", size: 10 }),
    ).toEqual({ ok: false, code: "invalidType" });
    expect(
      validateParserUploadFile({
        name: "a.xml",
        type: "application/xml",
        size: XML_MAX_BYTES + 1,
      }),
    ).toEqual({ ok: false, code: "tooLarge" });
    expect(
      validateParserUploadFile({
        name: "a.xml",
        type: "application/xml",
        size: XML_MAX_BYTES,
      }),
    ).toEqual({ ok: true, kind: "xml" });
    expect(
      validateParserUploadFile({
        name: "foto",
        type: "image/png",
        size: 1024,
      }),
    ).toEqual({ ok: true, kind: "image" });
  });

  it("maps upload errors to localized upload error keys", () => {
    expect(parserUploadErrorCode(new ParserApiError(429, "parser_cap_reached", ""))).toBe(
      "capReached",
    );
    expect(parserUploadErrorCode(new ParserApiError(413, "too_large", ""))).toBe(
      "tooLarge",
    );
    expect(parserUploadErrorCode(new ParserApiError(400, "empty_file", ""))).toBe(
      "empty",
    );
    expect(parserUploadErrorCode(new ParserApiError(415, "unsupported_type", ""))).toBe(
      "invalidType",
    );
    expect(parserUploadErrorCode(new ParserApiError(500, "save_failed", ""))).toBe(
      "generic",
    );
    expect(parserUploadErrorCode(new Error("network"))).toBe("generic");
  });

  it("detects queued/processing documents for polling", () => {
    expect(hasPendingParserDocuments([{ status: "parsed" }])).toBe(false);
    expect(hasPendingParserDocuments([{ status: "queued" }])).toBe(true);
    expect(
      hasPendingParserDocuments([
        { status: "approved" },
        { status: "processing" },
      ]),
    ).toBe(true);
  });
});
