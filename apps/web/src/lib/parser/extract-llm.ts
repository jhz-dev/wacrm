// ============================================================
// parser/extract-llm.ts — AI extraction for PDF text and images.
//
// Uses ONLY the deployment's platform AI config (OpenRouter ZDR by
// default via loadPlatformAiConfig). Never reads account BYOK keys,
// never includes CRM/contact data in the prompt, and never logs
// document text or raw model output.
// ============================================================

import { generateReply } from "@/lib/ai/generate";
import { loadPlatformAiConfig } from "@/lib/ai/platform";
import type {
  AiConfig,
  AiMode,
  AiUsage,
  ChatMessage,
  GenerateResult,
} from "@/lib/ai/types";
import { imageDataUrl, resolveVisionModel } from "@/lib/ai/vision";

import {
  MAX_LINES,
  PDF_MAX_TEXT_CHARS,
  parserTextTimeoutMs,
  parserVisionTimeoutMs,
} from "./limits";
import {
  normalizeMoneyString,
  normalizeQuantityString,
  normalizeRateString,
} from "./money";
import {
  ParserError,
  type CanonicalDocument,
  type CanonicalLine,
  type CanonicalParty,
  type CanonicalReceipt,
  type CanonicalTax,
  type ParserDocType,
} from "./types";

export const PARSER_SYSTEM_PROMPT = `Eres un extractor de facturas electrónicas colombianas. Devuelve SOLO JSON válido, sin markdown ni texto adicional, con este esquema exacto:
{
  "document_type": "invoice" | "credit_note" | "debit_note" | "other",
  "prefix": string | null,
  "number": string | null,
  "issue_date": "YYYY-MM-DD" | null,
  "issue_time": string | null,
  "currency": string | null,
  "cufe": string | null,
  "supplier": { "name": string | null, "id_type": string | null, "id_number": string | null, "check_digit": string | null, "address": string | null, "city": string | null, "department": string | null, "country": string | null, "tax_level_code": string | null, "tax_scheme": string | null } | null,
  "customer": { "name": string | null, "id_type": string | null, "id_number": string | null, "check_digit": string | null, "address": string | null, "city": string | null, "department": string | null, "country": string | null, "tax_level_code": string | null, "tax_scheme": string | null } | null,
  "totals": { "line_extension": string | null, "tax_exclusive": string | null, "tax_inclusive": string | null, "allowance_total": string | null, "charge_total": string | null, "prepaid_amount": string | null, "payable_amount": string | null },
  "taxes": [{ "code": string | null, "name": string | null, "rate": string | null, "base": string | null, "amount": string }],
  "withholdings": [{ "code": string | null, "name": string | null, "rate": string | null, "base": string | null, "amount": string }],
  "lines": [{ "description": string, "item_code": string | null, "unit_code": string | null, "quantity": string, "unit_price": string, "discount_amount": string, "charge_amount": string, "tax_base": string, "tax_rate": string, "tax_amount": string, "withholding_amount": string, "line_total": string, "tax_code": string | null, "taxes": [] }],
  "referenced_invoice": string | null,
  "referenced_cufe": string | null
}
Los montos deben ser strings decimales con punto (ej. "1234.56"); las tarifas son porcentaje (ej. "19"). No inventes datos: usa null si no aparece. No incluyas datos personales no visibles.`;

export const RECEIPT_SYSTEM_PROMPT = `Eres un extractor de comprobantes de pago bancario (transferencias, Bre-B, consignaciones). Devuelve SOLO JSON válido, sin markdown ni texto adicional, con este esquema exacto:
{
  "amount": string | null,
  "currency": string | null,
  "paid_at": string | null,
  "reference": string | null,
  "sender_name": string | null,
  "recipient_name": string | null,
  "recipient_account_last4": string | null,
  "bank_name": string | null
}
El monto debe ser un string decimal con punto (ej. "90000.00") sin símbolos ni separadores de miles. La fecha/hora de pago debe ser un string ISO o tal como aparece en el comprobante. recipient_account_last4 son solo los últimos 4 dígitos de la cuenta destino. No inventes datos: usa null si no aparece. No incluyas datos personales no visibles.`;

export type ParserAiMode = "text" | "vision";

export function loadParserAiConfig(
  mode: ParserAiMode = "text",
  env: NodeJS.ProcessEnv = process.env,
): AiConfig | null {
  const base = loadPlatformAiConfig();
  if (!base) return null;
  if (mode === "text") return base;
  const override = env.PARSER_VISION_MODEL?.trim();
  const model =
    base.visionModel?.trim() || override || resolveVisionModel(base);
  if (!model) return null;
  return { ...base, model, visionModel: model };
}

function invalidJson(message = "Invalid JSON from AI extraction"): ParserError {
  return new ParserError("llm_invalid_json", message, { transient: true });
}

export function parseJsonObject(raw: string): Record<string, unknown> {
  if (typeof raw !== "string" || raw.length > 500_000) {
    throw invalidJson();
  }
  let text = raw.trim();
  if (!text) throw invalidJson();

  // Tolerate markdown code fences around the JSON object.
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fence) text = fence[1].trim();

  const parseObject = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed)
      ) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through
    }
    return null;
  };

  const direct = parseObject(text);
  if (direct) return direct;

  // Extract the first balanced top-level object from surrounding prose.
  const start = text.indexOf("{");
  if (start >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const char = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') {
        inString = true;
      } else if (char === "{") {
        depth += 1;
      } else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          const candidate = parseObject(text.slice(start, i + 1));
          if (candidate) return candidate;
          break;
        }
      }
    }
  }

  throw invalidJson();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textField(value: unknown, maxLength: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, maxLength) : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value).slice(0, maxLength);
  }
  throw invalidJson();
}

function moneyField(
  value: unknown,
  options: { nullable?: boolean; fallback?: string } = {},
): string | null {
  if (value === null || value === undefined || value === "") {
    return options.fallback ?? (options.nullable ? null : "0.00");
  }
  const raw =
    typeof value === "string"
      ? value
      : typeof value === "number" && Number.isFinite(value)
        ? String(value)
        : null;
  if (raw === null) throw invalidJson();
  const normalized = normalizeMoneyString(raw);
  if (normalized === null) throw invalidJson();
  return normalized;
}

function quantityField(value: unknown, fallback: string): string {
  if (value === null || value === undefined || value === "") return fallback;
  const raw =
    typeof value === "string"
      ? value
      : typeof value === "number" && Number.isFinite(value)
        ? String(value)
        : null;
  if (raw === null) throw invalidJson();
  const normalized = normalizeQuantityString(raw);
  if (normalized === null) throw invalidJson();
  return normalized;
}

function rateField(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const raw =
    typeof value === "string"
      ? value
      : typeof value === "number" && Number.isFinite(value)
        ? String(value)
        : null;
  if (raw === null) throw invalidJson();
  const normalized = normalizeRateString(raw);
  if (normalized === null) throw invalidJson();
  return normalized;
}

function arrayField(
  value: unknown,
  max: number,
  label: string,
): unknown[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw invalidJson(`${label} must be an array`);
  if (value.length > max) throw invalidJson(`${label} has too many items`);
  return value;
}

function normalizeParty(value: unknown): CanonicalParty | null {
  if (value === null || value === undefined) return null;
  if (!isPlainObject(value)) throw invalidJson("party must be an object");
  return {
    name: textField(value.name, 300),
    id_type: textField(value.id_type, 32),
    id_number: textField(value.id_number, 40),
    check_digit: textField(value.check_digit, 4),
    address: textField(value.address, 300),
    city: textField(value.city, 120),
    department: textField(value.department, 120),
    country: textField(value.country, 8),
    tax_level_code: textField(value.tax_level_code, 32),
    tax_scheme: textField(value.tax_scheme, 120),
  };
}

function normalizeTax(value: unknown): CanonicalTax {
  if (!isPlainObject(value)) throw invalidJson("tax must be an object");
  return {
    code: textField(value.code, 10),
    name: textField(value.name, 120),
    rate: rateField(value.rate),
    base: moneyField(value.base, { nullable: true }),
    amount: moneyField(value.amount) ?? "0.00",
  };
}

function normalizeLine(value: unknown, index: number): CanonicalLine {
  if (!isPlainObject(value)) throw invalidJson("line must be an object");
  const taxes = arrayField(value.taxes, 20, "line.taxes").map(normalizeTax);
  return {
    line_number: index + 1,
    description: textField(value.description, 1000) ?? "",
    item_code: textField(value.item_code, 100),
    unit_code: textField(value.unit_code, 20),
    quantity: quantityField(value.quantity, "1"),
    unit_price: quantityField(value.unit_price, "0"),
    discount_amount: moneyField(value.discount_amount) ?? "0.00",
    charge_amount: moneyField(value.charge_amount) ?? "0.00",
    tax_base: moneyField(value.tax_base) ?? "0.00",
    tax_rate: rateField(value.tax_rate) ?? "0",
    tax_amount: moneyField(value.tax_amount) ?? "0.00",
    withholding_amount: moneyField(value.withholding_amount) ?? "0.00",
    line_total: moneyField(value.line_total) ?? "0.00",
    tax_code: textField(value.tax_code, 10),
    taxes,
  };
}

function normalizeDocType(value: unknown): ParserDocType {
  if (value === null || value === undefined) return "other";
  if (typeof value !== "string") throw invalidJson();
  const normalized = value.trim().toLowerCase();
  if (
    normalized === "invoice" ||
    normalized === "credit_note" ||
    normalized === "debit_note" ||
    normalized === "attached_document" ||
    normalized === "other"
  ) {
    return normalized;
  }
  return "other";
}

export function normalizeCanonical(raw: unknown): CanonicalDocument {
  if (!isPlainObject(raw)) throw invalidJson("extraction must be an object");

  const totalsRaw = raw.totals;
  if (totalsRaw !== null && totalsRaw !== undefined && !isPlainObject(totalsRaw)) {
    throw invalidJson("totals must be an object");
  }
  const totalsObj = isPlainObject(totalsRaw) ? totalsRaw : {};

  const taxes = arrayField(raw.taxes, 100, "taxes").map(normalizeTax);
  const withholdings = arrayField(raw.withholdings, 100, "withholdings").map(
    normalizeTax,
  );
  const lines = arrayField(raw.lines, MAX_LINES, "lines").map((line, i) =>
    normalizeLine(line, i),
  );
  const notes = arrayField(raw.notes, 50, "notes")
    .map((note) => textField(note, 500))
    .filter((note): note is string => Boolean(note));

  const cufe = textField(raw.cufe, 128);
  const referencedCufe = textField(raw.referenced_cufe, 128);
  const currency = textField(raw.currency, 8);

  const discrepancyRaw = raw.discrepancy_response;
  const discrepancy =
    isPlainObject(discrepancyRaw)
      ? {
          code: textField(discrepancyRaw.code, 32),
          description: textField(discrepancyRaw.description, 500),
        }
      : null;

  return {
    document_type: normalizeDocType(raw.document_type),
    ubl_version: textField(raw.ubl_version, 32),
    customization_id: textField(raw.customization_id, 120),
    invoice_type_code: textField(raw.invoice_type_code, 16),
    prefix: textField(raw.prefix, 32),
    number: textField(raw.number, 120),
    issue_date: textField(raw.issue_date, 32),
    issue_time: textField(raw.issue_time, 32),
    cufe: cufe ? cufe.toLowerCase() : null,
    currency: currency ? currency.toUpperCase() : null,
    supplier: normalizeParty(raw.supplier),
    customer: normalizeParty(raw.customer),
    totals: {
      line_extension: moneyField(totalsObj.line_extension, { nullable: true }),
      tax_exclusive: moneyField(totalsObj.tax_exclusive, { nullable: true }),
      tax_inclusive: moneyField(totalsObj.tax_inclusive, { nullable: true }),
      allowance_total: moneyField(totalsObj.allowance_total) ?? "0.00",
      charge_total: moneyField(totalsObj.charge_total) ?? "0.00",
      prepaid_amount: moneyField(totalsObj.prepaid_amount) ?? "0.00",
      payable_amount: moneyField(totalsObj.payable_amount, { nullable: true }),
    },
    taxes,
    withholdings,
    lines,
    payment_means: [],
    payment_terms: null,
    referenced_invoice: textField(raw.referenced_invoice, 120),
    referenced_cufe: referencedCufe ? referencedCufe.toLowerCase() : null,
    discrepancy_response: discrepancy,
    notes,
  };
}

/**
 * Normalizes the receipt JSON returned by the LLM. Throws a transient
 * ParserError on malformed shapes/decimals, mirroring the invoice
 * extractor. Amount stays a decimal string; cents conversion happens
 * through parser/money helpers.
 */
export function normalizeReceipt(raw: unknown): CanonicalReceipt {
  if (!isPlainObject(raw)) {
    throw invalidJson("receipt extraction must be an object");
  }
  const amountRaw = raw.amount;
  let amount: string | null = null;
  if (amountRaw !== null && amountRaw !== undefined && amountRaw !== "") {
    const rawString =
      typeof amountRaw === "string"
        ? amountRaw
        : typeof amountRaw === "number" && Number.isFinite(amountRaw)
          ? String(amountRaw)
          : null;
    if (rawString === null) throw invalidJson("receipt amount must be a decimal");
    const normalized = normalizeMoneyString(rawString);
    if (normalized === null) {
      throw invalidJson("receipt amount must be a decimal");
    }
    amount = normalized;
  }
  const currency = textField(raw.currency, 8);
  const last4Raw = textField(raw.recipient_account_last4, 32);
  const digits = last4Raw ? last4Raw.replace(/\D/g, "") : "";
  const recipientAccountLast4 =
    digits.length >= 4 ? digits.slice(-4) : null;
  return {
    amount,
    currency: currency ? currency.toUpperCase() : null,
    paid_at: textField(raw.paid_at, 64),
    reference: textField(raw.reference, 120),
    sender_name: textField(raw.sender_name, 200),
    recipient_name: textField(raw.recipient_name, 200),
    recipient_account_last4: recipientAccountLast4,
    bank_name: textField(raw.bank_name, 120),
  };
}

export interface LlmExtractionResult {
  document: CanonicalDocument;
  usage: AiUsage | null;
  modelUsed: string;
  providerUsed: string;
  sourceUsed: AiMode;
}

export interface LlmReceiptExtractionResult {
  receipt: CanonicalReceipt;
  usage: AiUsage | null;
  modelUsed: string;
  providerUsed: string;
  sourceUsed: AiMode;
}

export interface LlmExtractionDeps {
  generateReply?: typeof generateReply;
  env?: NodeJS.ProcessEnv;
}

function buildResult(
  result: GenerateResult,
  config: AiConfig,
  rawJson: Record<string, unknown>,
): LlmExtractionResult {
  return {
    document: normalizeCanonical(rawJson),
    usage: result.usage ?? null,
    modelUsed: result.modelUsed || config.model,
    providerUsed:
      result.providerNameUsed ??
      config.providerName ??
      result.providerUsed ??
      config.provider,
    sourceUsed: result.sourceUsed ?? config.source ?? "platform",
  };
}

function buildReceiptResult(
  result: GenerateResult,
  config: AiConfig,
  rawJson: Record<string, unknown>,
): LlmReceiptExtractionResult {
  return {
    receipt: normalizeReceipt(rawJson),
    usage: result.usage ?? null,
    modelUsed: result.modelUsed || config.model,
    providerUsed:
      result.providerNameUsed ??
      config.providerName ??
      result.providerUsed ??
      config.provider,
    sourceUsed: result.sourceUsed ?? config.source ?? "platform",
  };
}

export async function extractReceiptFromPdfText(
  text: string,
  options: { pages?: number } & LlmExtractionDeps = {},
): Promise<LlmReceiptExtractionResult> {
  const env = options.env ?? process.env;
  const config = loadParserAiConfig("text", env);
  if (!config) {
    throw new ParserError("ai_unavailable", "Platform AI is not configured");
  }
  const call = options.generateReply ?? generateReply;
  const truncated = text.slice(0, PDF_MAX_TEXT_CHARS);
  const content = `Extrae los campos del siguiente comprobante de pago. Páginas: ${options.pages ?? "?"}.\n\n${truncated}`;
  const result = await call({
    config,
    systemPrompt: RECEIPT_SYSTEM_PROMPT,
    messages: [{ role: "user", content }],
    maxOutputTokens: 1500,
    timeoutMs: parserTextTimeoutMs(env),
  });
  const rawJson = parseJsonObject(result.text);
  return buildReceiptResult(result, config, rawJson);
}

export async function extractReceiptFromImage(
  bytes: Uint8Array,
  mime: string,
  options: LlmExtractionDeps = {},
): Promise<LlmReceiptExtractionResult> {
  const env = options.env ?? process.env;
  if (!IMAGE_MIME_TYPES.has(mime)) {
    throw new ParserError("unsupported_type", "Unsupported image type");
  }
  const config = loadParserAiConfig("vision", env);
  if (!config) {
    throw new ParserError(
      "ai_vision_unavailable",
      "Vision model is not configured",
    );
  }
  const call = options.generateReply ?? generateReply;
  const messages: ChatMessage[] = [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: "Extrae los campos del comprobante de pago en esta imagen.",
        },
        {
          type: "image_url",
          image_url: { url: imageDataUrl(bytes, mime) },
        },
      ],
    },
  ];
  const result = await call({
    config,
    systemPrompt: RECEIPT_SYSTEM_PROMPT,
    messages,
    maxOutputTokens: 1500,
    timeoutMs: parserVisionTimeoutMs(env),
  });
  const rawJson = parseJsonObject(result.text);
  return buildReceiptResult(result, config, rawJson);
}

export async function extractFromPdfText(
  text: string,
  options: { pages?: number } & LlmExtractionDeps = {},
): Promise<LlmExtractionResult> {
  const env = options.env ?? process.env;
  const config = loadParserAiConfig("text", env);
  if (!config) {
    throw new ParserError("ai_unavailable", "Platform AI is not configured");
  }
  const call = options.generateReply ?? generateReply;
  const truncated = text.slice(0, PDF_MAX_TEXT_CHARS);
  const content = `Extrae los campos de la siguiente factura. Páginas: ${options.pages ?? "?"}.\n\n${truncated}`;
  const result = await call({
    config,
    systemPrompt: PARSER_SYSTEM_PROMPT,
    messages: [{ role: "user", content }],
    maxOutputTokens: 2500,
    timeoutMs: parserTextTimeoutMs(env),
  });
  const rawJson = parseJsonObject(result.text);
  return buildResult(result, config, rawJson);
}

const IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

export async function extractFromImage(
  bytes: Uint8Array,
  mime: string,
  options: LlmExtractionDeps = {},
): Promise<LlmExtractionResult> {
  const env = options.env ?? process.env;
  if (!IMAGE_MIME_TYPES.has(mime)) {
    throw new ParserError("unsupported_type", "Unsupported image type");
  }
  const config = loadParserAiConfig("vision", env);
  if (!config) {
    throw new ParserError(
      "ai_vision_unavailable",
      "Vision model is not configured",
    );
  }
  const call = options.generateReply ?? generateReply;
  const messages: ChatMessage[] = [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: "Extrae los campos de la factura colombiana en esta imagen.",
        },
        {
          type: "image_url",
          image_url: { url: imageDataUrl(bytes, mime) },
        },
      ],
    },
  ];
  const result = await call({
    config,
    systemPrompt: PARSER_SYSTEM_PROMPT,
    messages,
    maxOutputTokens: 2500,
    timeoutMs: parserVisionTimeoutMs(env),
  });
  const rawJson = parseJsonObject(result.text);
  return buildResult(result, config, rawJson);
}
