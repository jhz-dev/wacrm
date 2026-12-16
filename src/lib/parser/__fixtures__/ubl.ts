// Synthetic UBL 2.1 DIAN fixtures (no real invoices or PII).

const CUFE_INVOICE = "a".repeat(96);
const CUFE_CREDIT = "b".repeat(96);
const CUFE_DEBIT = "c".repeat(96);

function supplierParty(): string {
  return `
    <cac:AccountingSupplierParty>
      <cac:Party>
        <cac:PartyIdentification>
          <cbc:ID schemeID="31">900123456-7</cbc:ID>
        </cac:PartyIdentification>
        <cac:PartyName>
          <cbc:Name>Proveedor Sintetico SAS</cbc:Name>
        </cac:PartyName>
        <cac:PostalAddress>
          <cbc:StreetName>Calle 1 #2-3</cbc:StreetName>
          <cbc:CityName>Bogota</cbc:CityName>
          <cbc:CountrySubentity>Cundinamarca</cbc:CountrySubentity>
          <cac:Country>
            <cbc:IdentificationCode>CO</cbc:IdentificationCode>
          </cac:Country>
        </cac:PostalAddress>
        <cac:PartyTaxScheme>
          <cbc:RegistrationName>Proveedor Sintetico SAS</cbc:RegistrationName>
          <cbc:CompanyID>900123456</cbc:CompanyID>
          <cbc:TaxLevelCode>O-13</cbc:TaxLevelCode>
          <cac:TaxScheme>
            <cbc:ID>01</cbc:ID>
            <cbc:Name>IVA</cbc:Name>
          </cac:TaxScheme>
        </cac:PartyTaxScheme>
        <cac:PartyLegalEntity>
          <cbc:RegistrationName>Proveedor Sintetico SAS</cbc:RegistrationName>
        </cac:PartyLegalEntity>
      </cac:Party>
    </cac:AccountingSupplierParty>`;
}

function customerParty(): string {
  return `
    <cac:AccountingCustomerParty>
      <cac:Party>
        <cac:PartyIdentification>
          <cbc:ID schemeName="13">1020304050</cbc:ID>
        </cac:PartyIdentification>
        <cac:PartyLegalEntity>
          <cbc:RegistrationName>Cliente Sintetico</cbc:RegistrationName>
        </cac:PartyLegalEntity>
      </cac:Party>
    </cac:AccountingCustomerParty>`;
}

export interface InvoiceOptions {
  cufe?: string;
  payable?: string;
  taxInclusive?: string;
  taxExclusive?: string;
  lineExtension?: string;
  currency?: string;
  issueDate?: string;
  withPrefixElement?: boolean;
}

function invoiceLine(
  lineTag: string,
  quantityTag: string,
  index: number,
  description: string,
  price: string,
  total: string,
  taxBase: string,
  taxRate: string,
  taxAmount: string,
  taxCode = "01",
): string {
  return `
    <cac:${lineTag}>
      <cbc:ID>${index}</cbc:ID>
      <cbc:${quantityTag} unitCode="EA">1</cbc:${quantityTag}>
      <cbc:LineExtensionAmount currencyID="COP">${total}</cbc:LineExtensionAmount>
      <cac:TaxTotal>
        <cbc:TaxAmount currencyID="COP">${taxAmount}</cbc:TaxAmount>
        <cac:TaxSubtotal>
          <cbc:TaxableAmount currencyID="COP">${taxBase}</cbc:TaxableAmount>
          <cbc:TaxAmount currencyID="COP">${taxAmount}</cbc:TaxAmount>
          <cac:TaxCategory>
            <cbc:Percent>${taxRate}</cbc:Percent>
            <cac:TaxScheme>
              <cbc:ID>${taxCode}</cbc:ID>
              <cbc:Name>IVA</cbc:Name>
            </cac:TaxScheme>
          </cac:TaxCategory>
        </cac:TaxSubtotal>
      </cac:TaxTotal>
      <cac:Item>
        <cbc:Description>${description}</cbc:Description>
        <cac:SellersItemIdentification>
          <cbc:ID>ITEM-${index}</cbc:ID>
        </cac:SellersItemIdentification>
      </cac:Item>
      <cac:Price>
        <cbc:PriceAmount currencyID="COP">${price}</cbc:PriceAmount>
      </cac:Price>
    </cac:${lineTag}>`;
}

export function invoiceXml(options: InvoiceOptions = {}): string {
  const cufe = options.cufe ?? CUFE_INVOICE;
  const lineExtension = options.lineExtension ?? "1000.00";
  const taxExclusive = options.taxExclusive ?? lineExtension;
  const taxInclusive = options.taxInclusive ?? "1190.00";
  const payable = options.payable ?? taxInclusive;
  const currency = options.currency ?? "COP";
  const issueDate = options.issueDate ?? "2026-12-01";
  const prefixElement = options.withPrefixElement === false
    ? ""
    : `<sts:Prefix>FV</sts:Prefix>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"
  xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
  xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"
  xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2"
  xmlns:sts="dian:gov:co:facturaelectronica:Structures-2-1">
  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cbc:CustomizationID>https://www.dian.gov.co/contratos/facturaelectronica/v1</cbc:CustomizationID>
  <cbc:ID>1001</cbc:ID>
  <cbc:IssueDate>${issueDate}</cbc:IssueDate>
  <cbc:IssueTime>10:30:00-05:00</cbc:IssueTime>
  <cbc:InvoiceTypeCode>01</cbc:InvoiceTypeCode>
  <cbc:Note>Factura sintetica de prueba</cbc:Note>
  <cbc:DocumentCurrencyCode>${currency}</cbc:DocumentCurrencyCode>
  ${prefixElement}
  <cbc:UUID>${cufe}</cbc:UUID>
  ${supplierParty()}
  ${customerParty()}
  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="COP">190.00</cbc:TaxAmount>
    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="COP">${lineExtension}</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="COP">190.00</cbc:TaxAmount>
      <cac:TaxCategory>
        <cbc:Percent>19.00</cbc:Percent>
        <cac:TaxScheme>
          <cbc:ID>01</cbc:ID>
          <cbc:Name>IVA</cbc:Name>
        </cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>
  </cac:TaxTotal>
  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="COP">${lineExtension}</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="COP">${taxExclusive}</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="COP">${taxInclusive}</cbc:TaxInclusiveAmount>
    <cbc:AllowanceTotalAmount currencyID="COP">0.00</cbc:AllowanceTotalAmount>
    <cbc:ChargeTotalAmount currencyID="COP">0.00</cbc:ChargeTotalAmount>
    <cbc:PrepaidAmount currencyID="COP">0.00</cbc:PrepaidAmount>
    <cbc:PayableAmount currencyID="COP">${payable}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
  <cac:PaymentMeans>
    <cbc:PaymentMeansCode name="Contado">10</cbc:PaymentMeansCode>
  </cac:PaymentMeans>
  <cac:PaymentTerms>
    <cbc:ID>1</cbc:ID>
    <cbc:PaymentDueDate>2026-12-15</cbc:PaymentDueDate>
  </cac:PaymentTerms>
  ${invoiceLine("InvoiceLine", "InvoicedQuantity", 1, "Servicio A", "600.00", "600.00", "600.00", "19.00", "114.00")}
  ${invoiceLine("InvoiceLine", "InvoicedQuantity", 2, "Servicio B", "400.00", "400.00", "400.00", "19.00", "76.00")}
</Invoice>`;
}

/** Invoice with a 5% line and an exempt (0%) line. */
export function invoiceMixedTaxXml(): string {
  return invoiceXml({
    cufe: "d".repeat(96),
    lineExtension: "1500.00",
    taxExclusive: "1500.00",
    taxInclusive: "1550.00",
    payable: "1550.00",
  })
    .replace(
      /<cac:TaxTotal>[\s\S]*?<\/cac:TaxTotal>/,
      `<cac:TaxTotal>
    <cbc:TaxAmount currencyID="COP">50.00</cbc:TaxAmount>
    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="COP">1000.00</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="COP">50.00</cbc:TaxAmount>
      <cac:TaxCategory>
        <cbc:Percent>5.00</cbc:Percent>
        <cac:TaxScheme><cbc:ID>01</cbc:ID><cbc:Name>IVA</cbc:Name></cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>
    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="COP">500.00</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="COP">0.00</cbc:TaxAmount>
      <cac:TaxCategory>
        <cbc:Percent>0.00</cbc:Percent>
        <cac:TaxScheme><cbc:ID>01</cbc:ID><cbc:Name>IVA</cbc:Name></cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>
  </cac:TaxTotal>`,
    )
    .replace(
      /<cac:InvoiceLine>[\s\S]*?<\/cac:InvoiceLine>\s*<cac:InvoiceLine>[\s\S]*?<\/cac:InvoiceLine>/,
      `${invoiceLine("InvoiceLine", "InvoicedQuantity", 1, "Servicio 5%", "1000.00", "1000.00", "1000.00", "5.00", "50.00")}
  ${invoiceLine("InvoiceLine", "InvoicedQuantity", 2, "Servicio exento", "500.00", "500.00", "500.00", "0.00", "0.00")}`,
    );
}

/** Invoice with INC (04) and a withholding total. */
export function invoiceWithWithholdingXml(): string {
  return invoiceXml({
    cufe: "e".repeat(96),
    payable: "1080.00",
  })
    .replace(
      /<\/cac:TaxTotal>\s*<cac:LegalMonetaryTotal>/,
      `</cac:TaxTotal>
  <cac:WithholdingTaxTotal>
    <cbc:TaxAmount currencyID="COP">25.00</cbc:TaxAmount>
    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="COP">1000.00</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="COP">25.00</cbc:TaxAmount>
      <cac:TaxCategory>
        <cbc:Percent>2.50</cbc:Percent>
        <cac:TaxScheme><cbc:ID>06</cbc:ID><cbc:Name>RetencionFuente</cbc:Name></cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>
  </cac:WithholdingTaxTotal>
  <cac:LegalMonetaryTotal>`,
    )
    .replace(
      /<cbc:TaxAmount currencyID="COP">190\.00<\/cbc:TaxAmount>[\s\S]*?<\/cac:TaxTotal>/,
      `<cbc:TaxAmount currencyID="COP">80.00</cbc:TaxAmount>
    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="COP">1000.00</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="COP">80.00</cbc:TaxAmount>
      <cac:TaxCategory>
        <cbc:Percent>8.00</cbc:Percent>
        <cac:TaxScheme><cbc:ID>04</cbc:ID><cbc:Name>INC</cbc:Name></cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>
  </cac:TaxTotal>`,
    )
    .replace(
      /<cbc:TaxInclusiveAmount currencyID="COP">1190\.00<\/cbc:TaxInclusiveAmount>/,
      `<cbc:TaxInclusiveAmount currencyID="COP">1080.00</cbc:TaxInclusiveAmount>`,
    )
    .replace(
      /<cbc:TaxAmount currencyID="COP">114\.00<\/cbc:TaxAmount>/,
      `<cbc:TaxAmount currencyID="COP">48.00</cbc:TaxAmount>`,
    )
    .replace(
      /<cbc:TaxAmount currencyID="COP">76\.00<\/cbc:TaxAmount>/,
      `<cbc:TaxAmount currencyID="COP">32.00</cbc:TaxAmount>`,
    )
    .replaceAll("<cbc:Percent>19.00</cbc:Percent>", "<cbc:Percent>8.00</cbc:Percent>")
    .replace(
      /<cbc:ID>01<\/cbc:ID>\s*<cbc:Name>IVA<\/cbc:Name>/g,
      "<cbc:ID>04</cbc:ID><cbc:Name>INC</cbc:Name>",
    )
    .replace(/>114\.00</g, ">48.00<")
    .replace(/>76\.00</g, ">32.00<");
}

export function creditNoteXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<CreditNote xmlns="urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2"
  xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
  xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"
  xmlns:sts="dian:gov:co:facturaelectronica:Structures-2-1">
  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cbc:CustomizationID>https://www.dian.gov.co/contratos/facturaelectronica/v1</cbc:CustomizationID>
  <cbc:ID>NC1001</cbc:ID>
  <cbc:IssueDate>2026-12-02</cbc:IssueDate>
  <cbc:CreditNoteTypeCode>91</cbc:CreditNoteTypeCode>
  <cbc:DocumentCurrencyCode>COP</cbc:DocumentCurrencyCode>
  <sts:Prefix>NC</sts:Prefix>
  <cbc:UUID>${CUFE_CREDIT}</cbc:UUID>
  ${supplierParty()}
  ${customerParty()}
  <cac:DiscrepancyResponse>
    <cbc:ReferenceID>FV1001</cbc:ReferenceID>
    <cbc:ResponseCode>1</cbc:ResponseCode>
    <cbc:Description>Nota credito total</cbc:Description>
  </cac:DiscrepancyResponse>
  <cac:BillingReference>
    <cac:InvoiceDocumentReference>
      <cbc:ID>FV1001</cbc:ID>
      <cbc:UUID>${"f".repeat(96)}</cbc:UUID>
    </cac:InvoiceDocumentReference>
  </cac:BillingReference>
  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="COP">190.00</cbc:TaxAmount>
    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="COP">1000.00</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="COP">190.00</cbc:TaxAmount>
      <cac:TaxCategory>
        <cbc:Percent>19.00</cbc:Percent>
        <cac:TaxScheme><cbc:ID>01</cbc:ID><cbc:Name>IVA</cbc:Name></cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>
  </cac:TaxTotal>
  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="COP">1000.00</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="COP">1000.00</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="COP">1190.00</cbc:TaxInclusiveAmount>
    <cbc:AllowanceTotalAmount currencyID="COP">0.00</cbc:AllowanceTotalAmount>
    <cbc:ChargeTotalAmount currencyID="COP">0.00</cbc:ChargeTotalAmount>
    <cbc:PrepaidAmount currencyID="COP">0.00</cbc:PrepaidAmount>
    <cbc:PayableAmount currencyID="COP">1190.00</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
  ${invoiceLine("CreditNoteLine", "CreditedQuantity", 1, "Devolucion servicio", "1000.00", "1000.00", "1000.00", "19.00", "190.00")}
</CreditNote>`;
}

export function debitNoteXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<DebitNote xmlns="urn:oasis:names:specification:ubl:schema:xsd:DebitNote-2"
  xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
  xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"
  xmlns:sts="dian:gov:co:facturaelectronica:Structures-2-1">
  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cbc:ID>ND2001</cbc:ID>
  <cbc:IssueDate>2026-12-03</cbc:IssueDate>
  <cbc:DebitNoteTypeCode>92</cbc:DebitNoteTypeCode>
  <cbc:DocumentCurrencyCode>COP</cbc:DocumentCurrencyCode>
  <sts:Prefix>ND</sts:Prefix>
  <cbc:UUID>${CUFE_DEBIT}</cbc:UUID>
  ${supplierParty()}
  ${customerParty()}
  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="COP">95.00</cbc:TaxAmount>
    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="COP">500.00</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="COP">95.00</cbc:TaxAmount>
      <cac:TaxCategory>
        <cbc:Percent>19.00</cbc:Percent>
        <cac:TaxScheme><cbc:ID>01</cbc:ID><cbc:Name>IVA</cbc:Name></cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>
  </cac:TaxTotal>
  <cac:RequestedMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="COP">500.00</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="COP">500.00</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="COP">595.00</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount currencyID="COP">595.00</cbc:PayableAmount>
  </cac:RequestedMonetaryTotal>
  ${invoiceLine("DebitNoteLine", "DebitedQuantity", 1, "Cargo adicional", "500.00", "500.00", "500.00", "19.00", "95.00")}
</DebitNote>`;
}

export function attachedDocumentBase64Xml(innerXml = invoiceXml()): string {
  const encoded = Buffer.from(innerXml, "utf8").toString("base64");
  return `<?xml version="1.0" encoding="UTF-8"?>
<AttachedDocument xmlns="urn:oasis:names:specification:ubl:schema:xsd:AttachedDocument-2"
  xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
  xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cbc:ID>AD-1</cbc:ID>
  <cbc:IssueDate>2026-12-01</cbc:IssueDate>
  <cac:ParentDocumentLineReference>
    <cac:Attachment>
      <cac:ExternalReference>
        <cbc:MimeCode>application/xml</cbc:MimeCode>
        <cbc:EncodingCode>base64</cbc:EncodingCode>
        <cbc:EmbeddedDocumentBinaryObject mimeCode="application/xml" encoding="base64">${encoded}</cbc:EmbeddedDocumentBinaryObject>
      </cac:ExternalReference>
    </cac:Attachment>
  </cac:ParentDocumentLineReference>
</AttachedDocument>`;
}

export function attachedDocumentCdataXml(innerXml = invoiceXml()): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<AttachedDocument xmlns="urn:oasis:names:specification:ubl:schema:xsd:AttachedDocument-2"
  xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
  xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cac:ParentDocumentLineReference>
    <cac:Attachment>
      <cac:ExternalReference>
        <cbc:Description><![CDATA[${innerXml}]]></cbc:Description>
        <cbc:EmbeddedDocumentBinaryObject><![CDATA[${innerXml}]]></cbc:EmbeddedDocumentBinaryObject>
      </cac:ExternalReference>
    </cac:Attachment>
  </cac:ParentDocumentLineReference>
</AttachedDocument>`;
}

export function arbitraryPrefixInvoiceXml(): string {
  return invoiceXml()
    .replaceAll("cac:", "ns1:")
    .replaceAll("cbc:", "ns2:")
    .replaceAll("sts:", "x:")
    .replaceAll("xmlns:cac", "xmlns:ns1")
    .replaceAll("xmlns:cbc", "xmlns:ns2")
    .replaceAll("xmlns:sts", "xmlns:x");
}

export function windows1252InvoiceBytes(): Uint8Array {
  const xml = invoiceXml()
    .replace('encoding="UTF-8"', 'encoding="windows-1252"')
    .replaceAll("Proveedor Sintetico SAS", "Proveedor Facturación SAS");
  const bytes = new Uint8Array(xml.length);
  for (let i = 0; i < xml.length; i += 1) {
    bytes[i] = xml.charCodeAt(i) & 0xff;
  }
  return bytes;
}

export function xmlBytes(xml: string): Uint8Array {
  return new TextEncoder().encode(xml);
}

export { CUFE_CREDIT, CUFE_DEBIT, CUFE_INVOICE };
