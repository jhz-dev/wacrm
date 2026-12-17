import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  RECEIPT_SYSTEM_PROMPT,
  extractReceiptFromImage,
  extractReceiptFromPdfText,
  normalizeReceipt,
} from "./extract-llm";
import { ParserError } from "./types";

const ENV_KEYS = [
  "AI_PLATFORM_ENABLED",
  "AI_PLATFORM_PROVIDER",
  "AI_PLATFORM_BASE_URL",
  "AI_PLATFORM_MODEL",
  "AI_PLATFORM_API_KEY",
  "AI_VISION_MODEL",
  "PARSER_VISION_MODEL",
  "AI_PLATFORM_ZDR",
  "AI_PLATFORM_PROVIDER_ONLY",
];

function cleanEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
}

function enablePlatform(): void {
  process.env.AI_PLATFORM_ENABLED = "true";
  process.env.AI_PLATFORM_API_KEY = "or-key";
}

const RECEIPT_JSON = {
  amount: "90000",
  currency: "cop",
  paid_at: "2026-12-15T10:00:00-05:00",
  reference: "REF-1",
  sender_name: "Ana Gómez",
  recipient_name: "Comercio SAS",
  recipient_account_last4: "****7890",
  bank_name: "Bancolombia",
};

function mockGenerate(text = JSON.stringify(RECEIPT_JSON)) {
  return vi.fn(async () => ({
    text,
    handoff: false,
    usage: { promptTokens: 120, completionTokens: 80, totalTokens: 200 },
    modelUsed: "deepseek/deepseek-v4-flash",
    providerNameUsed: "openrouter",
    sourceUsed: "platform" as const,
  }));
}

beforeEach(() => {
  cleanEnv();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  cleanEnv();
  vi.restoreAllMocks();
});

describe("parser/extract-llm — receipt prompt contract", () => {
  it("asks for the canonical receipt fields and excludes CRM/contact data", () => {
    for (const field of [
      "amount",
      "currency",
      "paid_at",
      "reference",
      "sender_name",
      "recipient_name",
      "recipient_account_last4",
      "bank_name",
    ]) {
      expect(RECEIPT_SYSTEM_PROMPT).toContain(field);
    }
    expect(RECEIPT_SYSTEM_PROMPT).not.toMatch(/supplier|customer|contact_id/i);
    expect(RECEIPT_SYSTEM_PROMPT).toContain("JSON válido");
  });
});

describe("parser/extract-llm — normalizeReceipt", () => {
  it("normalizes amount/currency/last4 and missing fields", () => {
    expect(normalizeReceipt(RECEIPT_JSON)).toEqual({
      amount: "90000.00",
      currency: "COP",
      paid_at: "2026-12-15T10:00:00-05:00",
      reference: "REF-1",
      sender_name: "Ana Gómez",
      recipient_name: "Comercio SAS",
      recipient_account_last4: "7890",
      bank_name: "Bancolombia",
    });
    expect(
      normalizeReceipt({
        amount: 1234.5,
        currency: null,
        sender_name: "  ",
      }),
    ).toEqual({
      amount: "1234.50",
      currency: null,
      paid_at: null,
      reference: null,
      sender_name: null,
      recipient_name: null,
      recipient_account_last4: null,
      bank_name: null,
    });
    expect(normalizeReceipt({ amount: null }).amount).toBeNull();
    expect(
      normalizeReceipt({ recipient_account_last4: "12" })
        .recipient_account_last4,
    ).toBeNull();
  });

  it("rejects non-objects and malformed amounts as transient llm_invalid_json", () => {
    for (const raw of [null, [], "x", { amount: "12,34" }, { amount: {} }]) {
      try {
        normalizeReceipt(raw);
        throw new Error("expected throw");
      } catch (err) {
        expect(err).toBeInstanceOf(ParserError);
        expect((err as ParserError).code).toBe("llm_invalid_json");
        expect((err as ParserError).transient).toBe(true);
      }
    }
  });
});

describe("parser/extract-llm — receipt extraction text/vision", () => {
  it("extracts through platform config with text and returns usage/model", async () => {
    enablePlatform();
    const call = mockGenerate();
    const res = await extractReceiptFromPdfText("Comprobante de pago 90000", {
      pages: 1,
      generateReply: call as never,
      env: process.env,
    });
    expect(res.receipt.amount).toBe("90000.00");
    expect(res.usage).toEqual({
      promptTokens: 120,
      completionTokens: 80,
      totalTokens: 200,
    });
    expect(res.modelUsed).toBe("deepseek/deepseek-v4-flash");
    expect(res.providerUsed).toBe("openrouter");
    const calls = call.mock.calls as unknown as Array<
      [
        {
          systemPrompt: string;
          messages: Array<{ content: unknown }>;
          config: { providerRouting?: unknown };
        },
      ]
    >;
    const args = calls[0][0];
    expect(args.systemPrompt).toBe(RECEIPT_SYSTEM_PROMPT);
    expect(String(args.messages[0].content)).toContain("90000");
    expect(args.config.providerRouting).toEqual({
      zdr: true,
      data_collection: "deny",
    });
  });

  it("extracts receipts from images with the vision model", async () => {
    enablePlatform();
    const call = mockGenerate();
    const res = await extractReceiptFromImage(
      new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
      "image/jpeg",
      { generateReply: call as never, env: process.env },
    );
    expect(res.receipt.currency).toBe("COP");
    const calls = call.mock.calls as unknown as Array<
      [{ systemPrompt: string; config: { model: string } }]
    >;
    const args = calls[0][0];
    expect(args.systemPrompt).toBe(RECEIPT_SYSTEM_PROMPT);
    expect(args.config.model).toBe("google/gemini-3.8-flash");
  });

  it("fails closed when platform AI is unavailable or MIME unsupported", async () => {
    const call = mockGenerate();
    await expect(
      extractReceiptFromPdfText("text", {
        generateReply: call as never,
        env: process.env,
      }),
    ).rejects.toMatchObject({ code: "ai_unavailable" });

    enablePlatform();
    await expect(
      extractReceiptFromImage(
        new Uint8Array([1, 2, 3]),
        "application/pdf",
        { generateReply: call as never, env: process.env },
      ),
    ).rejects.toMatchObject({ code: "unsupported_type" });
    expect(call).not.toHaveBeenCalled();
  });
});
