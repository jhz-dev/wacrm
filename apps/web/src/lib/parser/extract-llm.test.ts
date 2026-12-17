import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AiError } from "@/lib/ai/types";

import {
  PARSER_SYSTEM_PROMPT,
  extractFromImage,
  extractFromPdfText,
  loadParserAiConfig,
  normalizeCanonical,
  parseJsonObject,
} from "./extract-llm";
import { ParserError } from "./types";

const ENV_KEYS = [
  "AI_PLATFORM_ENABLED",
  "AI_PLATFORM_PROVIDER",
  "AI_PLATFORM_BASE_URL",
  "AI_PLATFORM_MODEL",
  "AI_PLATFORM_API_KEY",
  "OPENROUTER_API_KEY",
  "MISTRAL_API_KEY",
  "NAN_API_KEY",
  "AI_VISION_MODEL",
  "PARSER_VISION_MODEL",
  "AI_PLATFORM_ZDR",
  "AI_PLATFORM_PROVIDER_ONLY",
  "PARSER_TEXT_TIMEOUT_MS",
  "PARSER_VISION_TIMEOUT_MS",
];

type GenerateReplyFn = typeof import("@/lib/ai/generate").generateReply;

function cleanEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
}

function enablePlatform(): void {
  process.env.AI_PLATFORM_ENABLED = "true";
  process.env.AI_PLATFORM_API_KEY = "or-key";
}

const RAW_DOCUMENT = {
  document_type: "invoice",
  prefix: "FV",
  number: "1001",
  issue_date: "2026-12-01",
  currency: "cop",
  cufe: "A".repeat(96),
  supplier: {
    name: "Proveedor Demo",
    id_type: "31",
    id_number: "900123456",
    check_digit: "7",
  },
  customer: { name: "Cliente Demo", id_number: "1020304050" },
  totals: {
    line_extension: "1000",
    tax_exclusive: "1000.00",
    tax_inclusive: "1190",
    payable_amount: "1190.0",
  },
  taxes: [
    { code: "01", name: "IVA", rate: "19", base: "1000", amount: "190" },
  ],
  lines: [
    {
      description: "Servicio",
      quantity: 1,
      unit_price: "1000",
      tax_base: "1000",
      tax_rate: "19",
      tax_amount: "190",
      line_total: "1000",
    },
  ],
  referenced_invoice: null,
};

function mockGenerate(payload: {
  text?: string;
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number } | null;
  modelUsed?: string;
  providerNameUsed?: string;
  sourceUsed?: "platform" | "byok";
}) {
  return vi.fn(async () => ({
    text: payload.text ?? JSON.stringify(RAW_DOCUMENT),
    handoff: false,
    usage:
      payload.usage === undefined
        ? { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 }
        : payload.usage,
    modelUsed: payload.modelUsed ?? "deepseek/deepseek-v4-flash",
    providerNameUsed: payload.providerNameUsed ?? "openrouter",
    sourceUsed: payload.sourceUsed ?? "platform",
  })) as unknown as GenerateReplyFn & {
    mock: { calls: unknown[][] };
  };
}

beforeEach(() => {
  cleanEnv();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  cleanEnv();
  vi.restoreAllMocks();
});

describe("parser/extract-llm — config", () => {
  it("requires platform AI enabled and configured", () => {
    expect(loadParserAiConfig("text")).toBeNull();
    process.env.AI_PLATFORM_ENABLED = "true";
    expect(loadParserAiConfig("text")).toBeNull();
    process.env.AI_PLATFORM_API_KEY = "or-key";
    const config = loadParserAiConfig("text");
    expect(config?.model).toBe("deepseek/deepseek-v4-flash");
    expect(config?.providerName).toBe("openrouter");
    expect(config?.providerRouting).toEqual({ zdr: true, data_collection: "deny" });
  });

  it("resolves the vision model via PARSER_VISION_MODEL / resolveVisionModel", () => {
    enablePlatform();
    const vision = loadParserAiConfig("vision");
    expect(vision?.model).toBe("google/gemini-3.8-flash");
    expect(vision?.providerRouting).toEqual({ zdr: true, data_collection: "deny" });

    process.env.PARSER_VISION_MODEL = "qwen/qwen3.8-flash";
    expect(loadParserAiConfig("vision")?.model).toBe("qwen/qwen3.8-flash");

    delete process.env.PARSER_VISION_MODEL;
    process.env.AI_VISION_MODEL = "openai/gpt-4o-mini";
    expect(loadParserAiConfig("vision")?.model).toBe("openai/gpt-4o-mini");
  });

  it("returns null for vision when host has no vision model available", () => {
    process.env.AI_PLATFORM_ENABLED = "true";
    process.env.AI_PLATFORM_BASE_URL = "https://api.mistral.ai/v1";
    process.env.AI_PLATFORM_API_KEY = "mistral-key";
    process.env.AI_PLATFORM_MODEL = "mistral-small-latest";
    expect(loadParserAiConfig("text")?.model).toBe("mistral-small-latest");
    expect(loadParserAiConfig("vision")).toBeNull();
  });
});

describe("parser/extract-llm — parse/normalize", () => {
  it("tolerates code fences and surrounding prose", () => {
    expect(parseJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonObject('Aquí está: {"a":{"b":2}} listo')).toEqual({
      a: { b: 2 },
    });
  });

  it("rejects invalid JSON or non-objects as transient llm_invalid_json", () => {
    for (const raw of ["", "not json", "[1,2]", "{broken", "x".repeat(500_001)]) {
      try {
        parseJsonObject(raw);
        throw new Error("expected throw");
      } catch (err) {
        expect(err).toBeInstanceOf(ParserError);
        expect((err as ParserError).code).toBe("llm_invalid_json");
        expect((err as ParserError).transient).toBe(true);
      }
    }
  });

  it("normalizes decimal/number fields and lowercases cufe/uppercases currency", () => {
    const doc = normalizeCanonical({
      document_type: "invoice",
      number: "1001",
      currency: "cop",
      cufe: "A".repeat(96),
      totals: { payable_amount: 1190 },
      lines: [
        {
          description: "A",
          quantity: 2,
          unit_price: 10.5,
          line_total: 21,
        },
      ],
    });
    expect(doc.currency).toBe("COP");
    expect(doc.cufe).toBe("a".repeat(96));
    expect(doc.totals.payable_amount).toBe("1190.00");
    expect(doc.lines[0]).toMatchObject({
      line_number: 1,
      quantity: "2",
      unit_price: "10.5",
      line_total: "21.00",
      tax_amount: "0.00",
    });
  });

  it("rejects malformed decimals, wrong shapes and giant arrays", () => {
    const expectInvalid = (raw: unknown) => {
      try {
        normalizeCanonical(raw);
        throw new Error("expected throw");
      } catch (err) {
        expect((err as ParserError).code).toBe("llm_invalid_json");
      }
    };
    expectInvalid({ lines: [{ line_total: "abc" }] });
    expectInvalid({ totals: "not-object" });
    expectInvalid({ lines: "nope" });
    expectInvalid({
      lines: Array.from({ length: 5001 }, () => ({ description: "x" })),
    });
    expectInvalid({ taxes: Array.from({ length: 101 }, () => ({ amount: "1" })) });
    expectInvalid([]);
  });

  it("keeps missing fields as null/empty instead of failing (validation decides)", () => {
    const doc = normalizeCanonical({ document_type: "invoice" });
    expect(doc.supplier).toBeNull();
    expect(doc.customer).toBeNull();
    expect(doc.taxes).toEqual([]);
    expect(doc.lines).toEqual([]);
    expect(doc.totals.payable_amount).toBeNull();
  });
});

describe("parser/extract-llm — PDF text extraction", () => {
  it("calls platform text model with truncated text and strict JSON prompt", async () => {
    enablePlatform();
    const generate = mockGenerate({
      text: `\`\`\`json\n${JSON.stringify(RAW_DOCUMENT)}\n\`\`\``,
    });
    const result = await extractFromPdfText("x".repeat(70_000), {
      pages: 2,
      generateReply: generate,
    });
    expect(generate).toHaveBeenCalledTimes(1);
    const args = generate.mock.calls[0][0] as {
      config: { model: string; source?: string; providerRouting?: unknown };
      systemPrompt: string;
      messages: Array<{ role: string; content: string }>;
      maxOutputTokens: number;
      timeoutMs: number;
    };
    expect(args.config.model).toBe("deepseek/deepseek-v4-flash");
    expect(args.config.source).toBe("platform");
    expect(args.config.providerRouting).toEqual({ zdr: true, data_collection: "deny" });
    expect(args.systemPrompt).toBe(PARSER_SYSTEM_PROMPT);
    expect(args.systemPrompt).toContain("SOLO JSON");
    expect(args.maxOutputTokens).toBe(2500);
    expect(args.timeoutMs).toBe(30_000);
    const content = args.messages[0].content;
    expect(content).toContain("x".repeat(60_000));
    expect(content).not.toContain("x".repeat(60_001));

    expect(result.document.number).toBe("1001");
    expect(result.document.prefix).toBe("FV");
    expect(result.document.totals.payable_amount).toBe("1190.00");
    expect(result.document.lines).toHaveLength(1);
    expect(result.usage).toEqual({
      promptTokens: 1000,
      completionTokens: 500,
      totalTokens: 1500,
    });
    expect(result.modelUsed).toBe("deepseek/deepseek-v4-flash");
    expect(result.providerUsed).toBe("openrouter");
    expect(result.sourceUsed).toBe("platform");
  });

  it("fails closed with ai_unavailable when platform AI is off", async () => {
    const generate = mockGenerate({});
    await expect(
      extractFromPdfText("factura", { generateReply: generate }),
    ).rejects.toMatchObject({ code: "ai_unavailable" });
    expect(generate).not.toHaveBeenCalled();
  });

  it("propagates provider errors (worker classifies transient/permanent)", async () => {
    enablePlatform();
    const timeout = new AiError("timeout", { code: "timeout", status: 504 });
    const generate = vi.fn(async () => {
      throw timeout;
    }) as unknown as GenerateReplyFn;
    await expect(
      extractFromPdfText("factura", { generateReply: generate }),
    ).rejects.toBe(timeout);
  });

  it("invalid JSON fails transiently without logging the model output", async () => {
    enablePlatform();
    const generate = mockGenerate({
      text: "```json\n{ broken PII-SECRETO-123\n```",
    });
    await expect(
      extractFromPdfText("factura", { generateReply: generate }),
    ).rejects.toMatchObject({ code: "llm_invalid_json", transient: true });
    const logged = [
      ...(console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls,
      ...(console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls,
    ].flat();
    expect(JSON.stringify(logged)).not.toContain("PII-SECRETO-123");
  });
});

describe("parser/extract-llm — image extraction", () => {
  it("uses the vision model with an inline data URL", async () => {
    enablePlatform();
    const generate = mockGenerate({});
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const result = await extractFromImage(bytes, "image/jpeg", {
      generateReply: generate,
    });
    const args = generate.mock.calls[0][0] as {
      config: { model: string };
      messages: Array<{
        role: string;
        content: Array<
          | { type: "text"; text: string }
          | { type: "image_url"; image_url: { url: string } }
        >;
      }>;
      timeoutMs: number;
    };
    expect(args.config.model).toBe("google/gemini-3.8-flash");
    expect(args.timeoutMs).toBe(45_000);
    const content = args.messages[0].content;
    expect(content).toHaveLength(2);
    expect(content[0].type).toBe("text");
    const imagePart = content[1];
    expect(imagePart.type).toBe("image_url");
    if (imagePart.type === "image_url") {
      expect(imagePart.image_url.url).toBe(
        "data:image/jpeg;base64,/9j/4A==",
      );
    }
    expect(result.document.number).toBe("1001");
  });

  it("fails with ai_vision_unavailable and never calls generate when no vision model", async () => {
    process.env.AI_PLATFORM_ENABLED = "true";
    process.env.AI_PLATFORM_BASE_URL = "https://api.mistral.ai/v1";
    process.env.AI_PLATFORM_API_KEY = "mistral-key";
    process.env.AI_PLATFORM_MODEL = "mistral-small-latest";
    const generate = mockGenerate({});
    await expect(
      extractFromImage(new Uint8Array([0xff, 0xd8, 0xff]), "image/jpeg", {
        generateReply: generate,
      }),
    ).rejects.toMatchObject({ code: "ai_vision_unavailable" });
    expect(generate).not.toHaveBeenCalled();
  });

  it("rejects unsupported image MIME types", async () => {
    enablePlatform();
    await expect(
      extractFromImage(new Uint8Array([1]), "image/gif"),
    ).rejects.toMatchObject({ code: "unsupported_type" });
  });
});
