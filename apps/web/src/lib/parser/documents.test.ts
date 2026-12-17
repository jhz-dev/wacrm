import { describe, expect, it, vi } from "vitest";

import {
  invoiceXml,
  xmlBytes,
} from "./__fixtures__/ubl";
import {
  approveDocument,
  countMonthlyUsage,
  createDocumentFromUpload,
  deleteDocument,
  getDocument,
  listDocuments,
  parseDocumentPatch,
  parseListDocumentsQuery,
  retryDocument,
  updateDocumentExtracted,
} from "./documents";
import {
  createFakeParserDb,
  makeDocumentRow,
  makeLineRow,
} from "./fake-db.test-helper";
import { XML_MAX_BYTES } from "./limits";
import { sha256Hex } from "./sniff";
import type { CanonicalDocument } from "./types";
import { parseUbl } from "./xml";

const ACCOUNT = "acc-1";
const OTHER_ACCOUNT = "acc-2";
const USER = "user-1";
const DOC_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_DOC_ID = "99999999-9999-4999-8999-999999999999";

function canonicalInvoice(): CanonicalDocument {
  return parseUbl(xmlBytes(invoiceXml())).document;
}

describe("parser/documents — upload", () => {
  it("sniffs, hashes, uploads to the private bucket and inserts queued", async () => {
    const fake = createFakeParserDb();
    const bytes = xmlBytes(invoiceXml());
    const result = await createDocumentFromUpload(fake.db, {
      accountId: ACCOUNT,
      userId: USER,
      filename: "../Factura 1.xml",
      declaredMime: "application/octet-stream",
      bytes,
      now: () => new Date("2026-12-15T12:00:00.000Z"),
      env: {} as NodeJS.ProcessEnv,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.duplicate).toBe(false);
    expect(result.document).toMatchObject({
      account_id: ACCOUNT,
      source_channel: "web_upload",
      input_kind: "xml",
      status: "queued",
      uploaded_by: USER,
      storage_bucket: "parser-documents",
      detected_mime: "application/xml",
      size_bytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      original_filename: "Factura 1.xml",
      next_attempt_at: "2026-12-15T12:00:00.000Z",
    });
    expect(result.document.storage_path).toMatch(
      /^account-acc-1\/documents\/[0-9a-f-]{36}\.xml$/,
    );
    expect(fake.uploads).toHaveLength(1);
    expect(fake.uploads[0]).toMatchObject({
      bucket: "parser-documents",
      path: result.document.storage_path,
      contentType: "application/xml",
    });
    expect(fake.documents()).toHaveLength(1);
  });

  it("dedupes by account + sha256 for non-failed docs without storage/quota", async () => {
    const bytes = xmlBytes(invoiceXml());
    const existing = makeDocumentRow({
      id: DOC_ID,
      account_id: ACCOUNT,
      sha256: sha256Hex(bytes),
      status: "parsed",
    });
    const fake = createFakeParserDb({ documents: [existing] });
    const result = await createDocumentFromUpload(fake.db, {
      accountId: ACCOUNT,
      userId: USER,
      filename: "same.xml",
      declaredMime: "application/xml",
      bytes,
      env: {} as NodeJS.ProcessEnv,
    });
    expect(result).toMatchObject({
      ok: true,
      duplicate: true,
      document: { id: DOC_ID },
    });
    expect(fake.uploads).toHaveLength(0);
    expect(fake.documents()).toHaveLength(1);
  });

  it("rejects empty, unsupported, unsafe XML and over-limit files", async () => {
    const fake = createFakeParserDb();

    expect(
      await createDocumentFromUpload(fake.db, {
        accountId: ACCOUNT,
        userId: USER,
        filename: "empty.xml",
        declaredMime: null,
        bytes: new Uint8Array(),
      }),
    ).toEqual({ ok: false, code: "empty_file" });

    expect(
      await createDocumentFromUpload(fake.db, {
        accountId: ACCOUNT,
        userId: USER,
        filename: "blob.bin",
        declaredMime: "application/octet-stream",
        bytes: new Uint8Array([1, 2, 3, 4]),
      }),
    ).toEqual({ ok: false, code: "unsupported_type" });

    const unsafe = new TextEncoder().encode(
      `<?xml version="1.0"?><!DOCTYPE Invoice [<!ENTITY x "y">]><Invoice/>`,
    );
    expect(
      await createDocumentFromUpload(fake.db, {
        accountId: ACCOUNT,
        userId: USER,
        filename: "unsafe.xml",
        declaredMime: "application/xml",
        bytes: unsafe,
      }),
    ).toEqual({ ok: false, code: "xml_unsafe" });

    const big = new TextEncoder().encode(
      `<Invoice>${"a".repeat(XML_MAX_BYTES)}</Invoice>`,
    );
    expect(big.byteLength).toBeGreaterThan(XML_MAX_BYTES);
    expect(
      await createDocumentFromUpload(fake.db, {
        accountId: ACCOUNT,
        userId: USER,
        filename: "big.xml",
        declaredMime: "application/xml",
        bytes: big,
      }),
    ).toEqual({ ok: false, code: "too_large" });

    expect(fake.uploads).toHaveLength(0);
    expect(fake.documents()).toHaveLength(0);
  });

  it("enforces monthly quotas per account and quota bucket before storage", async () => {
    const fake = createFakeParserDb({
      documents: [
        makeDocumentRow({
          id: DOC_ID,
          account_id: ACCOUNT,
          input_kind: "xml",
          sha256: "b".repeat(64),
        }),
        // Another account's documents must not consume this account's quota.
        makeDocumentRow({
          id: OTHER_DOC_ID,
          account_id: OTHER_ACCOUNT,
          input_kind: "xml",
          sha256: "c".repeat(64),
        }),
      ],
    });
    const result = await createDocumentFromUpload(fake.db, {
      accountId: ACCOUNT,
      userId: USER,
      filename: "new.xml",
      declaredMime: "application/xml",
      bytes: xmlBytes(invoiceXml()),
      env: { PARSER_XML_MONTHLY_CAP: "1" } as unknown as NodeJS.ProcessEnv,
      now: () => new Date("2026-12-15T12:00:00.000Z"),
    });
    expect(result).toEqual({ ok: false, code: "parser_cap_reached" });
    expect(fake.uploads).toHaveLength(0);
    expect(fake.documents()).toHaveLength(2);
  });

  it("rolls back the uploaded object when the insert fails", async () => {
    const fake = createFakeParserDb({ insertError: { message: "db down" } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await createDocumentFromUpload(fake.db, {
      accountId: ACCOUNT,
      userId: USER,
      filename: "factura.xml",
      declaredMime: "application/xml",
      bytes: xmlBytes(invoiceXml()),
      env: {} as NodeJS.ProcessEnv,
    });
    expect(result).toEqual({ ok: false, code: "save_failed" });
    expect(fake.uploads).toHaveLength(1);
    expect(fake.removes).toEqual([[fake.uploads[0].path]]);
    expect(fake.documents()).toHaveLength(0);
  });

  it("maps storage failures without inserting a row", async () => {
    const fake = createFakeParserDb({ uploadError: { message: "storage down" } });
    const result = await createDocumentFromUpload(fake.db, {
      accountId: ACCOUNT,
      userId: USER,
      filename: "factura.xml",
      declaredMime: "application/xml",
      bytes: xmlBytes(invoiceXml()),
      env: {} as NodeJS.ProcessEnv,
    });
    expect(result).toEqual({ ok: false, code: "storage_error" });
    expect(fake.documents()).toHaveLength(0);
  });
});

describe("parser/documents — list/get/query parsing", () => {
  it("filters and scopes list results to the session account", async () => {
    const fake = createFakeParserDb({
      documents: [
        makeDocumentRow({
          id: DOC_ID,
          account_id: ACCOUNT,
          status: "needs_review",
          original_filename: "factura-uno.xml",
          created_at: "2026-12-10T10:00:00.000Z",
        }),
        makeDocumentRow({
          id: OTHER_DOC_ID,
          account_id: OTHER_ACCOUNT,
          status: "needs_review",
          original_filename: "ajena.xml",
          created_at: "2026-12-10T10:00:00.000Z",
        }),
        makeDocumentRow({
          id: "88888888-8888-4888-8888-888888888888",
          account_id: ACCOUNT,
          status: "parsed",
          original_filename: "factura-dos.xml",
          created_at: "2026-12-11T10:00:00.000Z",
        }),
      ],
    });

    const result = await listDocuments(fake.db, ACCOUNT, {
      status: ["needs_review"],
      q: "factura",
      limit: 10,
      offset: 0,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.documents.map((doc) => doc.id)).toEqual([DOC_ID]);
    expect(result.documents.every((doc) => doc.account_id === ACCOUNT)).toBe(true);
    expect(result.next_offset).toBeNull();
  });

  it("parses list query params and rejects invalid filters", () => {
    const ok = parseListDocumentsQuery(
      new URLSearchParams(
        "status=parsed,approved&doc_type=invoice&source_channel=web_upload&from=2026-12-01&to=2026-12-31&q=abc&limit=500&offset=20",
      ),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value).toMatchObject({
        status: ["parsed", "approved"],
        doc_type: ["invoice"],
        source_channel: "web_upload",
        from: "2026-12-01",
        to: "2026-12-31",
        q: "abc",
        limit: 100,
        offset: 20,
      });
    }
    for (const query of [
      "status=unknown",
      "doc_type=nope",
      "source_channel=fax",
      "from=2026-02-30",
      "from=2026-12-31&to=2026-12-01",
      "limit=0",
      "offset=-1",
      `q=${"a".repeat(101)}`,
    ]) {
      expect(parseListDocumentsQuery(new URLSearchParams(query)).ok).toBe(false);
    }
  });

  it("gets detail with lines and returns not_found cross-tenant", async () => {
    const fake = createFakeParserDb({
      documents: [
        makeDocumentRow({ id: DOC_ID, account_id: ACCOUNT }),
        makeDocumentRow({ id: OTHER_DOC_ID, account_id: OTHER_ACCOUNT }),
      ],
      lines: [makeLineRow({ document_id: DOC_ID, account_id: ACCOUNT })],
    });
    const found = await getDocument(fake.db, ACCOUNT, DOC_ID);
    expect(found.ok).toBe(true);
    if (found.ok) expect(found.lines).toHaveLength(1);
    expect(await getDocument(fake.db, ACCOUNT, OTHER_DOC_ID)).toEqual({
      ok: false,
      code: "not_found",
    });
  });

  it("counts monthly usage per UTC month and kind bucket", async () => {
    const fake = createFakeParserDb({
      documents: [
        makeDocumentRow({
          id: DOC_ID,
          account_id: ACCOUNT,
          input_kind: "pdf",
          created_at: "2026-12-01T00:00:00.000Z",
        }),
        makeDocumentRow({
          id: OTHER_DOC_ID,
          account_id: ACCOUNT,
          input_kind: "xml",
          created_at: "2026-12-05T00:00:00.000Z",
        }),
      ],
    });
    const ai = await countMonthlyUsage(
      fake.db,
      ACCOUNT,
      "image",
      new Date("2026-12-15T12:00:00.000Z"),
    );
    expect(ai).toEqual({ ok: true, count: 1 });
    const xml = await countMonthlyUsage(
      fake.db,
      ACCOUNT,
      "zip",
      new Date("2026-12-15T12:00:00.000Z"),
    );
    expect(xml).toEqual({ ok: true, count: 1 });
  });
});

describe("parser/documents — patch/approve/retry/delete", () => {
  it("parses PATCH bodies and rejects state-ownership fields", () => {
    expect(parseDocumentPatch({ status: "approved" }).ok).toBe(false);
    expect(parseDocumentPatch({ account_id: "other" }).ok).toBe(false);
    expect(parseDocumentPatch({ cufe: "a".repeat(96) }).ok).toBe(false);
    expect(parseDocumentPatch({}).ok).toBe(false);
    expect(parseDocumentPatch({ lines: "nope" }).ok).toBe(false);
    expect(parseDocumentPatch({ review_note: "x".repeat(1001) }).ok).toBe(false);
    const ok = parseDocumentPatch({
      extracted: { document_type: "invoice" },
      lines: [],
      review_note: "ok",
    });
    expect(ok.ok).toBe(true);
  });

  it("edits extracted/lines only in needs_review|parsed and recalculates validation", async () => {
    const canonical = canonicalInvoice();
    const fake = createFakeParserDb({
      documents: [
        makeDocumentRow({
          id: DOC_ID,
          account_id: ACCOUNT,
          status: "needs_review",
          extracted: canonical,
          cufe: canonical.cufe,
        }),
      ],
      lines: [
        makeLineRow({
          document_id: DOC_ID,
          account_id: ACCOUNT,
          line_number: 1,
        }),
      ],
    });

    const edited: CanonicalDocument = {
      ...canonical,
      number: "9999",
      totals: { ...canonical.totals, payable_amount: "1200.00" },
    };
    const result = await updateDocumentExtracted(fake.db, {
      accountId: ACCOUNT,
      id: DOC_ID,
      patch: {
        extracted: edited as unknown as Record<string, unknown>,
        review_note: "Revisado",
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.document.extracted as CanonicalDocument).number).toBe("9999");
    expect(result.document.review_note).toBe("Revisado");
    expect(result.document.validation?.ok).toBe(false);
    expect(
      result.document.validation?.issues.map((issue) => issue.code),
    ).toContain("arithmetic_payable");
    expect(fake.lines()).toHaveLength(canonical.lines.length);
    expect(
      fake.lines().every(
        (line) =>
          line.document_id === DOC_ID && line.account_id === ACCOUNT,
      ),
    ).toBe(true);

    const invalidState = createFakeParserDb({
      documents: [
        makeDocumentRow({
          id: DOC_ID,
          account_id: ACCOUNT,
          status: "approved",
          extracted: canonical,
        }),
      ],
    });
    expect(
      await updateDocumentExtracted(invalidState.db, {
        accountId: ACCOUNT,
        id: DOC_ID,
        patch: { review_note: "x" },
      }),
    ).toEqual({ ok: false, code: "invalid_status" });

    const duplicate = createFakeParserDb({
      documents: [
        makeDocumentRow({
          id: DOC_ID,
          account_id: ACCOUNT,
          status: "needs_review",
          extracted: canonical,
        }),
      ],
      updateError: { code: "23505", message: "uq_parser_documents_account_cufe" },
    });
    expect(
      await updateDocumentExtracted(duplicate.db, {
        accountId: ACCOUNT,
        id: DOC_ID,
        patch: {
          extracted: edited as unknown as Record<string, unknown>,
        },
      }),
    ).toEqual({ ok: false, code: "duplicate_cufe" });
  });

  it("rejects malformed line edits with validation_failed", async () => {
    const fake = createFakeParserDb({
      documents: [
        makeDocumentRow({
          id: DOC_ID,
          account_id: ACCOUNT,
          status: "needs_review",
          extracted: canonicalInvoice(),
        }),
      ],
    });
    const result = await updateDocumentExtracted(fake.db, {
      accountId: ACCOUNT,
      id: DOC_ID,
      patch: { lines: ["not-a-line"] },
    });
    expect(result).toEqual({ ok: false, code: "validation_failed" });
  });

  it("approves needs_review|parsed documents and conflicts on other states", async () => {
    const fake = createFakeParserDb({
      documents: [
        makeDocumentRow({ id: DOC_ID, account_id: ACCOUNT, status: "parsed" }),
        makeDocumentRow({
          id: OTHER_DOC_ID,
          account_id: ACCOUNT,
          status: "queued",
        }),
      ],
    });
    const approved = await approveDocument(fake.db, {
      accountId: ACCOUNT,
      id: DOC_ID,
      userId: USER,
      note: "Aprobado",
      now: () => new Date("2026-12-15T12:00:00.000Z"),
    });
    expect(approved.ok).toBe(true);
    if (approved.ok) {
      expect(approved.document.status).toBe("approved");
      expect(approved.document.reviewed_by).toBe(USER);
      expect(approved.document.reviewed_at).toBe("2026-12-15T12:00:00.000Z");
      expect(approved.document.review_note).toBe("Aprobado");
    }
    expect(
      await approveDocument(fake.db, {
        accountId: ACCOUNT,
        id: OTHER_DOC_ID,
        userId: USER,
      }),
    ).toEqual({ ok: false, code: "invalid_status" });
    expect(
      await approveDocument(fake.db, {
        accountId: OTHER_ACCOUNT,
        id: DOC_ID,
        userId: USER,
      }),
    ).toEqual({ ok: false, code: "not_found" });
  });

  it("retries only failed docs and resets queue fields", async () => {
    const fake = createFakeParserDb({
      documents: [
        makeDocumentRow({
          id: DOC_ID,
          account_id: ACCOUNT,
          status: "failed",
          attempts: 3,
          error_code: "xml_invalid",
          error_message: "bad",
          locked_at: "2026-12-15T00:00:00.000Z",
          locked_by: "worker",
          lease_until: "2026-12-15T00:03:00.000Z",
        }),
        makeDocumentRow({
          id: OTHER_DOC_ID,
          account_id: ACCOUNT,
          status: "parsed",
        }),
      ],
    });
    const retried = await retryDocument(fake.db, {
      accountId: ACCOUNT,
      id: DOC_ID,
      now: () => new Date("2026-12-15T12:00:00.000Z"),
    });
    expect(retried.ok).toBe(true);
    if (retried.ok) {
      expect(retried.document).toMatchObject({
        status: "queued",
        attempts: 0,
        next_attempt_at: "2026-12-15T12:00:00.000Z",
        error_code: null,
        error_message: null,
        locked_at: null,
        locked_by: null,
        lease_until: null,
      });
    }
    expect(
      await retryDocument(fake.db, {
        accountId: ACCOUNT,
        id: OTHER_DOC_ID,
      }),
    ).toEqual({ ok: false, code: "invalid_status" });
  });

  it("deletes rows scoped to the account and only removes parser-documents objects", async () => {
    const fake = createFakeParserDb({
      documents: [
        makeDocumentRow({
          id: DOC_ID,
          account_id: ACCOUNT,
          storage_path: `account-${ACCOUNT}/documents/${DOC_ID}.xml`,
        }),
        makeDocumentRow({
          id: OTHER_DOC_ID,
          account_id: ACCOUNT,
          source_channel: "whatsapp_media",
          storage_bucket: "chat-media",
          storage_path: `account-${ACCOUNT}/inbound/file.pdf`,
        }),
      ],
    });
    expect(await deleteDocument(fake.db, { accountId: ACCOUNT, id: DOC_ID })).toEqual({
      ok: true,
    });
    expect(fake.removes).toEqual([
      [
        `account-${ACCOUNT}/documents/${DOC_ID}.xml`,
      ],
    ]);
    expect(await deleteDocument(fake.db, { accountId: ACCOUNT, id: OTHER_DOC_ID })).toEqual({
      ok: true,
    });
    expect(fake.removes).toHaveLength(1);
    expect(fake.documents()).toHaveLength(0);

    const crossTenant = createFakeParserDb({
      documents: [makeDocumentRow({ id: DOC_ID, account_id: ACCOUNT })],
    });
    expect(
      await deleteDocument(crossTenant.db, { accountId: OTHER_ACCOUNT, id: DOC_ID }),
    ).toEqual({ ok: false, code: "not_found" });
    expect(crossTenant.documents()).toHaveLength(1);
  });
});

describe("parser/documents — payment_receipt purpose isolation", () => {
  const RECEIPT_DOC_ID = "77777777-7777-4777-8777-777777777777";

  function setup() {
    return createFakeParserDb({
      documents: [
        makeDocumentRow({
          id: DOC_ID,
          account_id: ACCOUNT,
          purpose: "payment_receipt",
          status: "needs_review",
          input_kind: "pdf",
          doc_type: null,
          storage_path: `account-${ACCOUNT}/documents/${DOC_ID}.pdf`,
        }),
        makeDocumentRow({
          id: RECEIPT_DOC_ID,
          account_id: ACCOUNT,
          purpose: "payment_receipt",
          status: "failed",
          input_kind: "pdf",
          doc_type: null,
          storage_path: `account-${ACCOUNT}/documents/${RECEIPT_DOC_ID}.pdf`,
        }),
        makeDocumentRow({
          id: OTHER_DOC_ID,
          account_id: ACCOUNT,
          status: "needs_review",
          input_kind: "pdf",
        }),
      ],
    });
  }

  it("list/count only operate on purpose='parser'", async () => {
    const fake = setup();
    const list = await listDocuments(fake.db, ACCOUNT, { limit: 10, offset: 0 });
    expect(list.ok).toBe(true);
    if (list.ok) {
      expect(list.documents.map((doc) => doc.id)).toEqual([OTHER_DOC_ID]);
    }
    const usage = await countMonthlyUsage(
      fake.db,
      ACCOUNT,
      "image",
      new Date("2026-12-15T12:00:00.000Z"),
    );
    expect(usage).toEqual({ ok: true, count: 1 });
  });

  it("detail/PATCH/approve/retry/delete reject payment_receipt docs as 404", async () => {
    const fake = setup();
    expect(await getDocument(fake.db, ACCOUNT, DOC_ID)).toEqual({
      ok: false,
      code: "not_found",
    });
    expect(
      await updateDocumentExtracted(fake.db, {
        accountId: ACCOUNT,
        id: DOC_ID,
        patch: { extracted: { amount: null } },
      }),
    ).toEqual({ ok: false, code: "not_found" });
    expect(
      await approveDocument(fake.db, {
        accountId: ACCOUNT,
        id: DOC_ID,
        userId: USER,
      }),
    ).toEqual({ ok: false, code: "not_found" });
    expect(
      await retryDocument(fake.db, {
        accountId: ACCOUNT,
        id: RECEIPT_DOC_ID,
      }),
    ).toEqual({ ok: false, code: "not_found" });
    expect(
      await deleteDocument(fake.db, { accountId: ACCOUNT, id: DOC_ID }),
    ).toEqual({ ok: false, code: "not_found" });
    expect(fake.removes).toHaveLength(0);
    expect(fake.documents()).toHaveLength(3);
  });
});
