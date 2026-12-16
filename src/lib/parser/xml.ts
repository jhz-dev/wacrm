// ============================================================
// parser/xml.ts — deterministic UBL 2.1 DIAN parser.
//
// Uses fast-xml-parser with entities disabled and resolves elements
// by local-name (namespace prefixes are irrelevant). Supports
// Invoice, CreditNote, DebitNote and AttachedDocument (embedded XML
// as base64 or CDATA, max depth 1). Money values stay as normalized
// decimal strings — never floats.
// ============================================================

import { XMLParser } from "fast-xml-parser";

import {
  formatDecimal,
  normalizeMoneyString,
  normalizeQuantityString,
  normalizeRateString,
  parseDecimalToMinorUnits,
} from "./money";
import { XML_MAX_BYTES } from "./limits";
import { containsUnsafeXmlDeclaration } from "./sniff";
import {
  ParserError,
  type CanonicalDiscrepancyResponse,
  type CanonicalDocument,
  type CanonicalLine,
  type CanonicalParty,
  type CanonicalPaymentMeans,
  type CanonicalPaymentTerms,
  type CanonicalTax,
  type CanonicalTotals,
  type ParserDocType,
} from "./types";

type XmlRecord = Record<string, unknown>;

export interface ParsedUbl {
  format: ParserDocType;
  document: CanonicalDocument;
  embedded?: CanonicalDocument;
}

function isRecord(value: unknown): value is XmlRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function localName(key: string): string {
  const bare = key.startsWith("@_") ? key.slice(2) : key;
  const idx = bare.lastIndexOf(":");
  return idx >= 0 ? bare.slice(idx + 1) : bare;
}

function pushValue(out: unknown[], value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) pushValue(out, item);
  } else if (value !== null && value !== undefined) {
    out.push(value);
  }
}

/** Direct children whose local name matches (attributes/text ignored). */
function childrenByLocalName(node: unknown, name: string): unknown[] {
  const out: unknown[] = [];
  if (Array.isArray(node)) {
    for (const item of node) out.push(...childrenByLocalName(item, name));
    return out;
  }
  if (!isRecord(node)) return out;
  for (const [key, value] of Object.entries(node)) {
    if (key === "#text" || key.startsWith("@_")) continue;
    if (localName(key) === name) pushValue(out, value);
  }
  return out;
}

function child(node: unknown, name: string): unknown {
  return childrenByLocalName(node, name)[0] ?? null;
}

function descendants(node: unknown, name: string): unknown[] {
  const out: unknown[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isRecord(value)) return;
    for (const [key, childValue] of Object.entries(value)) {
      if (key === "#text" || key.startsWith("@_")) continue;
      if (localName(key) === name) pushValue(out, childValue);
      visit(childValue);
    }
  };
  visit(node);
  return out;
}

function firstDescendant(node: unknown, name: string): unknown {
  return descendants(node, name)[0] ?? null;
}

function textOf(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return textOf(value[0]);
  }
  if (isRecord(value)) {
    if ("#text" in value) return textOf(value["#text"]);
  }
  return null;
}

function nonEmpty(value: unknown): string | null {
  const text = textOf(value);
  if (!text) return null;
  return text;
}

function attrOf(value: unknown, attrName: string): string | null {
  if (!isRecord(value)) return null;
  for (const [key, attrValue] of Object.entries(value)) {
    if (!key.startsWith("@_")) continue;
    if (localName(key) === attrName) {
      return typeof attrValue === "string" ? attrValue.trim() : null;
    }
  }
  return null;
}

function moneyOf(value: unknown): string | null {
  return normalizeMoneyString(textOf(value));
}

function moneyOrZero(value: unknown): string {
  return normalizeMoneyString(textOf(value)) ?? "0.00";
}

function sumMoney(values: string[]): string {
  let total = 0;
  for (const value of values) {
    const minor = parseDecimalToMinorUnits(value, 2);
    if (minor !== null) total += minor;
  }
  return formatDecimal(total, 2);
}

function decodeXmlBytes(input: Uint8Array | string): string {
  if (typeof input === "string") {
    return input.replace(/^\uFEFF/, "");
  }
  if (input.length > XML_MAX_BYTES) {
    throw new ParserError("too_large", "XML document exceeds size limit");
  }
  if (input.length === 0) {
    throw new ParserError("empty", "Empty XML document");
  }

  let encoding = "utf-8";
  if (input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) {
    encoding = "utf-8";
  } else if (input[0] === 0xff && input[1] === 0xfe) {
    encoding = "utf-16le";
  } else if (input[0] === 0xfe && input[1] === 0xff) {
    encoding = "utf-16be";
  } else {
    let preview = "";
    const max = Math.min(input.length, 200);
    for (let i = 0; i < max; i += 1) preview += String.fromCharCode(input[i]);
    const decl = /<\?xml[^>]*encoding\s*=\s*["']([^"']+)["']/i.exec(preview);
    if (decl) {
      const declared = decl[1].trim().toLowerCase();
      if (
        declared === "windows-1252" ||
        declared === "cp1252" ||
        declared === "iso-8859-1" ||
        declared === "latin1" ||
        declared === "latin-1"
      ) {
        encoding = "windows-1252";
      }
    }
  }

  try {
    const decoded = new TextDecoder(encoding, { fatal: false }).decode(input);
    return decoded.replace(/^\uFEFF/, "");
  } catch {
    return new TextDecoder("utf-8", { fatal: false })
      .decode(input)
      .replace(/^\uFEFF/, "");
  }
}

const XML_PARSER_OPTIONS = {
  preserveOrder: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  ignoreAttributes: false,
  removeNSPrefix: false,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: false,
  htmlEntities: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
  maxNestedTags: 100,
} as const;

const parser = new XMLParser(XML_PARSER_OPTIONS);

const ROOT_TYPES: Record<string, ParserDocType> = {
  invoice: "invoice",
  creditnote: "credit_note",
  debitnote: "debit_note",
  attacheddocument: "attached_document",
};

function findRoot(parsed: unknown): { name: ParserDocType; node: unknown } | null {
  if (!isRecord(parsed)) return null;
  for (const [key, value] of Object.entries(parsed)) {
    if (key.startsWith("@_") || key === "#text") continue;
    const type = ROOT_TYPES[localName(key).toLowerCase()];
    if (type) return { name: type, node: value };
  }
  return null;
}

function splitIdType(
  idValue: string | null,
  idNode: unknown,
): { id_type: string | null; id_number: string | null; check_digit: string | null } {
  const idType = attrOf(idNode, "schemeName") ?? attrOf(idNode, "schemeID");
  if (!idValue) return { id_type: idType, id_number: null, check_digit: null };
  const withDv = /^(.*)-(\d)$/.exec(idValue);
  if (withDv) {
    return {
      id_type: idType,
      id_number: withDv[1].trim(),
      check_digit: withDv[2],
    };
  }
  return { id_type: idType, id_number: idValue.trim(), check_digit: null };
}

function parseParty(container: unknown): CanonicalParty | null {
  if (!container) return null;
  const party = child(container, "Party") ?? container;
  const partyIdentification = child(party, "PartyIdentification");
  const identificationNode = child(partyIdentification, "ID");
  const partyTaxScheme = child(party, "PartyTaxScheme");
  const partyLegalEntity = child(party, "PartyLegalEntity");
  const companyIdNode =
    child(partyTaxScheme, "CompanyID") ?? child(partyLegalEntity, "CompanyID");
  const idNode = identificationNode ?? companyIdNode;
  const rawId =
    nonEmpty(identificationNode) ?? nonEmpty(companyIdNode) ?? null;
  const { id_type, id_number, check_digit } = splitIdType(rawId, idNode);
  const dvText = nonEmpty(firstDescendant(party, "DV"));

  const registrationName =
    nonEmpty(child(partyTaxScheme, "RegistrationName")) ??
    nonEmpty(child(partyLegalEntity, "RegistrationName")) ??
    nonEmpty(child(child(party, "PartyName"), "Name")) ??
    nonEmpty(child(partyLegalEntity, "Name"));

  const postalAddress = child(party, "PostalAddress");
  const street =
    nonEmpty(child(postalAddress, "StreetName")) ??
    nonEmpty(child(postalAddress, "AddressLine")) ??
    nonEmpty(firstDescendant(postalAddress, "Line"));
  const building = nonEmpty(child(postalAddress, "BuildingNumber"));
  const address = street
    ? building
      ? `${street} ${building}`
      : street
    : null;
  const city = nonEmpty(child(postalAddress, "CityName"));
  const department = nonEmpty(child(postalAddress, "CountrySubentity"));
  const country = nonEmpty(
    child(child(postalAddress, "Country"), "IdentificationCode"),
  );
  const taxLevelCode = nonEmpty(child(partyTaxScheme, "TaxLevelCode"));
  const taxScheme = child(partyTaxScheme, "TaxScheme");
  const taxSchemeName =
    nonEmpty(child(taxScheme, "Name")) ?? nonEmpty(child(taxScheme, "ID"));

  if (
    !registrationName &&
    !id_number &&
    !address &&
    !taxLevelCode &&
    !taxSchemeName
  ) {
    return null;
  }

  return {
    name: registrationName,
    id_type,
    id_number,
    check_digit: check_digit ?? (dvText && /^\d$/.test(dvText) ? dvText : null),
    address,
    city,
    department,
    country,
    tax_level_code: taxLevelCode,
    tax_scheme: taxSchemeName,
  };
}

function parseTaxSubtotal(subtotal: unknown): CanonicalTax {
  const category = child(subtotal, "TaxCategory") ?? subtotal;
  const scheme = child(category, "TaxScheme") ?? child(subtotal, "TaxScheme");
  const rateRaw =
    nonEmpty(child(category, "Percent")) ??
    nonEmpty(child(subtotal, "Percent"));
  return {
    code: nonEmpty(child(scheme, "ID")) ?? nonEmpty(child(subtotal, "TaxSchemeID")),
    name: nonEmpty(child(scheme, "Name")) ?? nonEmpty(child(subtotal, "TaxSchemeName")),
    rate: normalizeRateString(rateRaw),
    base: moneyOf(child(subtotal, "TaxableAmount")),
    amount: moneyOrZero(child(subtotal, "TaxAmount")),
  };
}

function parseTaxNodes(nodes: unknown[]): CanonicalTax[] {
  const out: CanonicalTax[] = [];
  for (const node of nodes) {
    const subtotals = childrenByLocalName(node, "TaxSubtotal");
    if (subtotals.length > 0) {
      for (const sub of subtotals) out.push(parseTaxSubtotal(sub));
      continue;
    }
    const scheme = child(node, "TaxScheme");
    out.push({
      code: nonEmpty(child(scheme, "ID")),
      name: nonEmpty(child(scheme, "Name")),
      rate: normalizeRateString(
        nonEmpty(child(node, "Percent")) ?? nonEmpty(child(node, "Rate")),
      ),
      base: moneyOf(child(node, "TaxableAmount")),
      amount: moneyOrZero(child(node, "TaxAmount")),
    });
  }
  return out;
}

function parseAllowanceCharges(line: unknown): {
  discount: string;
  charge: string;
} {
  const discounts: string[] = [];
  const charges: string[] = [];
  for (const ac of childrenByLocalName(line, "AllowanceCharge")) {
    const indicator = (nonEmpty(child(ac, "ChargeIndicator")) ?? "").toLowerCase();
    const amount = moneyOrZero(child(ac, "Amount"));
    if (indicator === "true" || indicator === "1") charges.push(amount);
    else discounts.push(amount);
  }
  return {
    discount: sumMoney(discounts),
    charge: sumMoney(charges),
  };
}

function parseLine(
  line: unknown,
  index: number,
  docType: ParserDocType,
): CanonicalLine {
  const quantityTag =
    docType === "credit_note"
      ? "CreditedQuantity"
      : docType === "debit_note"
        ? "DebitedQuantity"
        : "InvoicedQuantity";
  const quantityNode =
    child(line, quantityTag) ??
    child(line, "InvoicedQuantity") ??
    child(line, "Quantity");
  const quantity = normalizeQuantityString(textOf(quantityNode)) ?? "0";
  const unitCode = attrOf(quantityNode, "unitCode");

  const item = child(line, "Item");
  const description =
    nonEmpty(child(item, "Description")) ?? nonEmpty(child(item, "Name")) ?? "";
  const itemCode =
    nonEmpty(child(child(item, "SellersItemIdentification"), "ID")) ??
    nonEmpty(child(child(item, "StandardItemIdentification"), "ID")) ??
    nonEmpty(child(item, "ID"));

  const priceNode = child(line, "Price");
  const unitPrice = normalizeQuantityString(textOf(child(priceNode, "PriceAmount"))) ?? "0";

  const { discount, charge } = parseAllowanceCharges(line);
  const lineTotal = moneyOrZero(child(line, "LineExtensionAmount"));

  const taxes = parseTaxNodes(childrenByLocalName(line, "TaxTotal"));
  const withholdingTaxes = parseTaxNodes(
    childrenByLocalName(line, "WithholdingTaxTotal"),
  );
  const withholdingAmount = sumMoney(withholdingTaxes.map((t) => t.amount));
  const primaryTax =
    taxes.find((t) => {
      const amount = parseDecimalToMinorUnits(t.amount, 2);
      return amount !== null && amount !== 0;
    }) ??
    taxes[0] ??
    null;

  return {
    line_number: index + 1,
    description,
    item_code: itemCode,
    unit_code: unitCode,
    quantity,
    unit_price: unitPrice,
    discount_amount: discount,
    charge_amount: charge,
    tax_base: primaryTax?.base ?? "0.00",
    tax_rate: primaryTax?.rate ?? "0",
    tax_amount: primaryTax?.amount ?? "0.00",
    withholding_amount: withholdingAmount,
    line_total: lineTotal,
    tax_code: primaryTax?.code ?? null,
    taxes,
  };
}

function parseTotals(root: unknown): CanonicalTotals {
  const totalsNode =
    child(root, "LegalMonetaryTotal") ??
    child(root, "RequestedMonetaryTotal") ??
    firstDescendant(root, "LegalMonetaryTotal") ??
    firstDescendant(root, "RequestedMonetaryTotal");
  if (!totalsNode) {
    return {
      line_extension: null,
      tax_exclusive: null,
      tax_inclusive: null,
      allowance_total: "0.00",
      charge_total: "0.00",
      prepaid_amount: "0.00",
      payable_amount: null,
    };
  }
  return {
    line_extension: moneyOf(child(totalsNode, "LineExtensionAmount")),
    tax_exclusive: moneyOf(child(totalsNode, "TaxExclusiveAmount")),
    tax_inclusive: moneyOf(child(totalsNode, "TaxInclusiveAmount")),
    allowance_total: moneyOrZero(child(totalsNode, "AllowanceTotalAmount")),
    charge_total: moneyOrZero(child(totalsNode, "ChargeTotalAmount")),
    prepaid_amount: moneyOrZero(child(totalsNode, "PrepaidAmount")),
    payable_amount: moneyOf(child(totalsNode, "PayableAmount")),
  };
}

function parsePaymentMeans(root: unknown): CanonicalPaymentMeans[] {
  return childrenByLocalName(root, "PaymentMeans").map((pm) => {
    const codeNode = child(pm, "PaymentMeansCode");
    return {
      code: nonEmpty(codeNode),
      name: attrOf(codeNode, "name") ?? nonEmpty(child(pm, "PaymentMeansCodeName")),
    };
  });
}

function parsePaymentTerms(root: unknown): CanonicalPaymentTerms | null {
  const terms = child(root, "PaymentTerms");
  if (!terms) return null;
  return {
    id: nonEmpty(child(terms, "ID")),
    due_date:
      nonEmpty(child(terms, "PaymentDueDate")) ??
      nonEmpty(child(terms, "DueDate")),
    note: nonEmpty(child(terms, "Note")),
  };
}

function parseBillingReference(root: unknown): {
  referenced_invoice: string | null;
  referenced_cufe: string | null;
} {
  const ref = child(root, "BillingReference");
  if (!ref) return { referenced_invoice: null, referenced_cufe: null };
  const docRef =
    firstDescendant(ref, "InvoiceDocumentReference") ??
    firstDescendant(ref, "CreditNoteDocumentReference") ??
    firstDescendant(ref, "DebitNoteDocumentReference") ??
    ref;
  return {
    referenced_invoice:
      nonEmpty(child(docRef, "ID")) ?? nonEmpty(child(docRef, "ParentDocumentID")),
    referenced_cufe: nonEmpty(child(docRef, "UUID"))?.toLowerCase() ?? null,
  };
}

function parseDiscrepancy(root: unknown): CanonicalDiscrepancyResponse | null {
  const node = child(root, "DiscrepancyResponse");
  if (!node) return null;
  return {
    code: nonEmpty(child(node, "ResponseCode")) ?? nonEmpty(child(node, "ReferenceID")),
    description: nonEmpty(child(node, "Description")),
  };
}

function parseIdAndPrefix(root: unknown): {
  prefix: string | null;
  number: string | null;
} {
  const idRaw = nonEmpty(child(root, "ID"));
  const prefixFromXml = nonEmpty(firstDescendant(root, "Prefix"));
  if (!idRaw) return { prefix: prefixFromXml, number: null };
  if (prefixFromXml) return { prefix: prefixFromXml, number: idRaw };
  const split = /^([A-Za-z]{1,10})[-\s]?(\d[\d-]*)$/.exec(idRaw);
  if (split) {
    return { prefix: split[1], number: split[2] };
  }
  return { prefix: null, number: idRaw };
}

function fallbackCurrency(root: unknown): string | null {
  const nodes = [
    firstDescendant(root, "PayableAmount"),
    firstDescendant(root, "TaxInclusiveAmount"),
    firstDescendant(root, "LineExtensionAmount"),
    firstDescendant(root, "TaxAmount"),
  ];
  for (const node of nodes) {
    const currency = attrOf(node, "currencyID");
    if (currency) return currency.toUpperCase();
  }
  return null;
}

function mapDocument(root: unknown, docType: ParserDocType): CanonicalDocument {
  const { prefix, number } = parseIdAndPrefix(root);
  const cufeRaw = nonEmpty(child(root, "UUID"));
  const currency =
    nonEmpty(child(root, "DocumentCurrencyCode"))?.toUpperCase() ??
    fallbackCurrency(root);
  const lineTag =
    docType === "credit_note"
      ? "CreditNoteLine"
      : docType === "debit_note"
        ? "DebitNoteLine"
        : "InvoiceLine";
  const lineNodes = childrenByLocalName(root, lineTag);
  const lines = lineNodes.map((line, index) => parseLine(line, index, docType));
  const taxes = parseTaxNodes(childrenByLocalName(root, "TaxTotal"));
  const withholdings = parseTaxNodes(
    childrenByLocalName(root, "WithholdingTaxTotal"),
  );
  const billing = parseBillingReference(root);
  const notes = childrenByLocalName(root, "Note")
    .map((note) => nonEmpty(note))
    .filter((note): note is string => Boolean(note));

  return {
    document_type: docType,
    ubl_version: nonEmpty(child(root, "UBLVersionID")),
    customization_id: nonEmpty(child(root, "CustomizationID")),
    invoice_type_code:
      nonEmpty(child(root, "InvoiceTypeCode")) ??
      nonEmpty(child(root, "CreditNoteTypeCode")) ??
      nonEmpty(child(root, "DebitNoteTypeCode")),
    prefix,
    number,
    issue_date: nonEmpty(child(root, "IssueDate")),
    issue_time: nonEmpty(child(root, "IssueTime")),
    cufe: cufeRaw ? cufeRaw.trim().toLowerCase() : null,
    currency,
    supplier: parseParty(child(root, "AccountingSupplierParty")),
    customer: parseParty(child(root, "AccountingCustomerParty")),
    totals: parseTotals(root),
    taxes,
    withholdings,
    lines,
    payment_means: parsePaymentMeans(root),
    payment_terms: parsePaymentTerms(root),
    referenced_invoice: billing.referenced_invoice,
    referenced_cufe: billing.referenced_cufe,
    discrepancy_response: parseDiscrepancy(root),
    notes,
  };
}

function decodeBase64Xml(value: string): string {
  const cleaned = value.replace(/\s+/g, "");
  if (!cleaned || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new ParserError("xml_invalid", "Invalid embedded base64 XML");
  }
  const bytes = Buffer.from(cleaned, "base64");
  if (bytes.length > XML_MAX_BYTES) {
    throw new ParserError("too_large", "Embedded XML exceeds size limit");
  }
  return decodeXmlBytes(new Uint8Array(bytes));
}

function extractEmbeddedXml(root: unknown): string | null {
  const embeddedNode = firstDescendant(root, "EmbeddedDocumentBinaryObject");
  const embeddedText = nonEmpty(embeddedNode);
  if (embeddedText) {
    if (embeddedText.trimStart().startsWith("<")) return embeddedText;
    return decodeBase64Xml(embeddedText);
  }
  // Some providers put the XML in a CDATA Description node.
  for (const desc of descendants(root, "Description")) {
    const text = nonEmpty(desc);
    if (text && text.trimStart().startsWith("<")) return text;
  }
  return null;
}

function parseXmlInternal(
  input: Uint8Array | string,
  depth: number,
): ParsedUbl {
  const xml = decodeXmlBytes(input);
  if (containsUnsafeXmlDeclaration(xml)) {
    throw new ParserError("xml_unsafe", "XML declarations are not allowed");
  }
  let parsed: unknown;
  try {
    parsed = parser.parse(xml) as unknown;
  } catch {
    throw new ParserError("xml_invalid", "Could not parse XML");
  }
  const rootInfo = findRoot(parsed);
  if (!rootInfo) {
    throw new ParserError("xml_unsupported_root", "Unsupported XML root");
  }

  if (rootInfo.name === "attached_document") {
    if (depth >= 1) {
      throw new ParserError(
        "xml_unsupported_root",
        "Nested AttachedDocument is not supported",
      );
    }
    const embeddedXml = extractEmbeddedXml(rootInfo.node);
    if (embeddedXml) {
      const embedded = parseXmlInternal(embeddedXml, depth + 1);
      return {
        format: "attached_document",
        document: embedded.document,
        embedded: embedded.document,
      };
    }

    // AttachedDocument without an embedded XML: expose the container
    // header fields; validation will flag missing lines/parties.
    const node = rootInfo.node;
    const base = mapDocument(node, "attached_document");
    return {
      format: "attached_document",
      document: {
        ...base,
        number:
          nonEmpty(child(node, "ParentDocumentID")) ??
          nonEmpty(child(node, "ID")) ??
          base.number,
      },
    };
  }

  const document = mapDocument(rootInfo.node, rootInfo.name);
  return { format: rootInfo.name, document };
}

export function parseUbl(input: Uint8Array | string): ParsedUbl {
  return parseXmlInternal(input, 0);
}
