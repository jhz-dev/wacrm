import { describe, expect, it } from "vitest";

import {
  CUFE_INVOICE,
  arbitraryPrefixInvoiceXml,
  attachedDocumentBase64Xml,
  attachedDocumentCdataXml,
  creditNoteXml,
  debitNoteXml,
  invoiceMixedTaxXml,
  invoiceWithWithholdingXml,
  invoiceXml,
  windows1252InvoiceBytes,
  xmlBytes,
} from "./__fixtures__/ubl";
import { ParserError } from "./types";
import { parseUbl } from "./xml";

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
    throw new Error("expected ParserError");
  } catch (err) {
    expect(err).toBeInstanceOf(ParserError);
    expect((err as ParserError).code).toBe(code);
  }
}

describe("parser/xml — UBL 2.1 DIAN", () => {
  it("parses Invoice fields, parties, totals, taxes and lines", () => {
    const parsed = parseUbl(xmlBytes(invoiceXml()));
    expect(parsed.format).toBe("invoice");
    const doc = parsed.document;
    expect(doc.document_type).toBe("invoice");
    expect(doc.ubl_version).toBe("2.1");
    expect(doc.customization_id).toContain("dian.gov.co");
    expect(doc.invoice_type_code).toBe("01");
    expect(doc.prefix).toBe("FV");
    expect(doc.number).toBe("1001");
    expect(doc.issue_date).toBe("2026-12-01");
    expect(doc.issue_time).toBe("10:30:00-05:00");
    expect(doc.cufe).toBe(CUFE_INVOICE);
    expect(doc.currency).toBe("COP");

    expect(doc.supplier).toMatchObject({
      name: "Proveedor Sintetico SAS",
      id_type: "31",
      id_number: "900123456",
      check_digit: "7",
      address: "Calle 1 #2-3",
      city: "Bogota",
      department: "Cundinamarca",
      country: "CO",
      tax_level_code: "O-13",
      tax_scheme: "IVA",
    });
    expect(doc.customer).toMatchObject({
      name: "Cliente Sintetico",
      id_type: "13",
      id_number: "1020304050",
    });

    expect(doc.totals).toEqual({
      line_extension: "1000.00",
      tax_exclusive: "1000.00",
      tax_inclusive: "1190.00",
      allowance_total: "0.00",
      charge_total: "0.00",
      prepaid_amount: "0.00",
      payable_amount: "1190.00",
    });
    expect(doc.taxes).toEqual([
      {
        code: "01",
        name: "IVA",
        rate: "19",
        base: "1000.00",
        amount: "190.00",
      },
    ]);
    expect(doc.lines).toHaveLength(2);
    expect(doc.lines[0]).toMatchObject({
      line_number: 1,
      description: "Servicio A",
      item_code: "ITEM-1",
      unit_code: "EA",
      quantity: "1",
      unit_price: "600",
      discount_amount: "0.00",
      charge_amount: "0.00",
      tax_base: "600.00",
      tax_rate: "19",
      tax_amount: "114.00",
      line_total: "600.00",
      tax_code: "01",
    });
    expect(doc.payment_means).toEqual([{ code: "10", name: "Contado" }]);
    expect(doc.payment_terms).toEqual({
      id: "1",
      due_date: "2026-12-15",
      note: null,
    });
    expect(doc.notes).toEqual(["Factura sintetica de prueba"]);
  });

  it("parses 5% and exempt IVA lines", () => {
    const doc = parseUbl(xmlBytes(invoiceMixedTaxXml())).document;
    expect(doc.taxes).toHaveLength(2);
    expect(doc.taxes.map((t) => t.rate)).toEqual(["5", "0"]);
    expect(doc.lines.map((l) => l.tax_amount)).toEqual(["50.00", "0.00"]);
    expect(doc.lines[1].tax_rate).toBe("0");
  });

  it("parses INC tax and WithholdingTaxTotal", () => {
    const doc = parseUbl(xmlBytes(invoiceWithWithholdingXml())).document;
    expect(doc.taxes).toEqual([
      { code: "04", name: "INC", rate: "8", base: "1000.00", amount: "80.00" },
    ]);
    expect(doc.withholdings).toEqual([
      {
        code: "06",
        name: "RetencionFuente",
        rate: "2.5",
        base: "1000.00",
        amount: "25.00",
      },
    ]);
    expect(doc.lines[0].tax_code).toBe("04");
    expect(doc.lines[0].tax_rate).toBe("8");
    expect(doc.lines[0].tax_amount).toBe("48.00");
    expect(doc.totals.tax_inclusive).toBe("1080.00");
  });

  it("parses CreditNote including BillingReference and DiscrepancyResponse", () => {
    const parsed = parseUbl(xmlBytes(creditNoteXml()));
    expect(parsed.format).toBe("credit_note");
    const doc = parsed.document;
    expect(doc.document_type).toBe("credit_note");
    expect(doc.prefix).toBe("NC");
    expect(doc.number).toBe("NC1001");
    expect(doc.invoice_type_code).toBe("91");
    expect(doc.referenced_invoice).toBe("FV1001");
    expect(doc.referenced_cufe).toBe("f".repeat(96));
    expect(doc.discrepancy_response).toEqual({
      code: "1",
      description: "Nota credito total",
    });
    expect(doc.lines).toHaveLength(1);
    expect(doc.lines[0].quantity).toBe("1");
    expect(doc.lines[0].tax_amount).toBe("190.00");
  });

  it("parses DebitNote with RequestedMonetaryTotal", () => {
    const parsed = parseUbl(xmlBytes(debitNoteXml()));
    expect(parsed.format).toBe("debit_note");
    const doc = parsed.document;
    expect(doc.document_type).toBe("debit_note");
    expect(doc.prefix).toBe("ND");
    expect(doc.totals.line_extension).toBe("500.00");
    expect(doc.totals.tax_inclusive).toBe("595.00");
    expect(doc.totals.payable_amount).toBe("595.00");
    expect(doc.lines[0].line_total).toBe("500.00");
    expect(doc.lines[0].tax_amount).toBe("95.00");
  });

  it("extracts AttachedDocument embedded XML from base64 and CDATA", () => {
    const base64 = parseUbl(xmlBytes(attachedDocumentBase64Xml()));
    expect(base64.format).toBe("attached_document");
    expect(base64.document.document_type).toBe("invoice");
    expect(base64.document.number).toBe("1001");
    expect(base64.embedded?.number).toBe("1001");

    const cdata = parseUbl(xmlBytes(attachedDocumentCdataXml()));
    expect(cdata.format).toBe("attached_document");
    expect(cdata.document.document_type).toBe("invoice");
    expect(cdata.document.cufe).toBe(CUFE_INVOICE);
  });

  it("resolves arbitrary prefixes/namespaces by local-name", () => {
    const base = parseUbl(xmlBytes(invoiceXml()));
    const prefixed = parseUbl(xmlBytes(arbitraryPrefixInvoiceXml()));
    expect(prefixed.format).toBe("invoice");
    expect(prefixed.document).toEqual(base.document);
  });

  it("decodes windows-1252 declared XML", () => {
    const doc = parseUbl(windows1252InvoiceBytes()).document;
    expect(doc.document_type).toBe("invoice");
    expect(doc.supplier?.name).toContain("Facturación");
  });

  it("rejects DOCTYPE/ENTITY before parsing (XXE/billion laughs)", () => {
    expectCode(
      () =>
        parseUbl(
          xmlBytes(
            '<?xml version="1.0"?><!DOCTYPE Invoice [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><Invoice><cbc:ID>&xxe;</cbc:ID></Invoice>',
          ),
        ),
      "xml_unsafe",
    );
  });

  it("does not expand unknown entities (processEntities disabled)", () => {
    const doc = parseUbl(
      xmlBytes(invoiceXml().replace("Servicio A", "Pago &foo;")),
    ).document;
    expect(doc.lines[0].description).toBe("Pago &foo;");
  });

  it("rejects unsupported roots and garbage", () => {
    expectCode(
      () => parseUbl(xmlBytes("<?xml version=\"1.0\"?><Other><x>1</x></Other>")),
      "xml_unsupported_root",
    );
    expectCode(() => parseUbl(xmlBytes("not xml")), "xml_unsupported_root");
  });
});
