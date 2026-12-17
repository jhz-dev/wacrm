import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  BUSINESS_ANSWER_MAX,
  BUSINESS_DESCRIPTION_MAX,
  BUSINESS_FAQ_MAX_ITEMS,
  BUSINESS_WEBSITE_URL_MAX,
  KNOWLEDGE_UPLOAD_MAX_BYTES,
  buildBusinessDocuments,
  buildKnowledgeUploadPath,
  containsPriceSignals,
  contentTypeForUpload,
  detectKnowledgeUploadKind,
  ingestBusinessKnowledge,
  isValidBusinessWebsiteUrl,
  normalizeBusinessProfileValue,
  normalizeBusinessWebsiteUrl,
  sanitizeKnowledgeText,
  sanitizeUploadFilename,
  validateBusinessPayload,
  validateKnowledgeUpload,
} from "./business";

describe("validateBusinessPayload", () => {
  it("acepta descripción + Q&A y trimea/omite vacíos", () => {
    const res = validateBusinessPayload({
      businessDescription: "  Vendemos empanadas  ",
      businessProfile: {
        whatYouSell: "  Empanadas  ",
        prices: "  ",
        hours: "8 a 6",
        faq: ["¿Abren festivos?", "  "],
      },
      basura: 123,
    });
    expect(res).toEqual({
      ok: true,
      value: {
        businessDescription: "Vendemos empanadas",
        businessProfile: {
          whatYouSell: "Empanadas",
          hours: "8 a 6",
          faq: ["¿Abren festivos?"],
        },
      },
    });
  });

  it("rechaza descripción > 4000", () => {
    expect(
      validateBusinessPayload({
        businessDescription: "x".repeat(BUSINESS_DESCRIPTION_MAX + 1),
      }),
    ).toEqual({
      ok: false,
      code: "description_too_long",
      max: BUSINESS_DESCRIPTION_MAX,
    });
  });

  it("permite exactamente 4000 chars y respuestas de 500", () => {
    const res = validateBusinessPayload({
      businessDescription: "x".repeat(BUSINESS_DESCRIPTION_MAX),
      businessProfile: { whatYouSell: "y".repeat(BUSINESS_ANSWER_MAX) },
    });
    expect(res.ok).toBe(true);
  });

  it("rechaza respuesta > 500", () => {
    expect(
      validateBusinessPayload({
        businessProfile: { hours: "x".repeat(BUSINESS_ANSWER_MAX + 1) },
      }),
    ).toEqual({ ok: false, code: "answer_too_long", max: BUSINESS_ANSWER_MAX });
  });

  it("rechaza más de 6 FAQs", () => {
    expect(
      validateBusinessPayload({
        businessProfile: {
          faq: Array.from(
            { length: BUSINESS_FAQ_MAX_ITEMS + 1 },
            (_, i) => `FAQ ${i}`,
          ),
        },
      }),
    ).toEqual({
      ok: false,
      code: "faq_too_many",
      max: BUSINESS_FAQ_MAX_ITEMS,
    });
  });

  it("rechaza body vacío o con tipos equivocados", () => {
    expect(validateBusinessPayload({})).toEqual({ ok: false, code: "empty" });
    expect(
      validateBusinessPayload({ businessDescription: "   " }),
    ).toEqual({ ok: false, code: "empty" });
    expect(validateBusinessPayload({ businessDescription: 7 })).toEqual({
      ok: false,
      code: "invalid_body",
    });
    expect(
      validateBusinessPayload({ businessProfile: { whatYouSell: [] } }),
    ).toEqual({ ok: false, code: "invalid_body" });
    expect(
      validateBusinessPayload({ businessProfile: { faq: "no" } }),
    ).toEqual({ ok: false, code: "invalid_body" });
    expect(validateBusinessPayload(null)).toEqual({
      ok: false,
      code: "invalid_body",
    });
  });

  it("acepta websiteUrl http/https trimeada y satisface empty por sí sola", () => {
    const res = validateBusinessPayload({
      websiteUrl: "  https://katycabakery.co  ",
    });
    expect(res).toEqual({
      ok: true,
      value: { websiteUrl: "https://katycabakery.co" },
    });
    expect(
      validateBusinessPayload({ websiteUrl: "http://example.com/menu" }),
    ).toEqual({
      ok: true,
      value: { websiteUrl: "http://example.com/menu" },
    });
    // Vacía se omite y no satisface empty.
    expect(validateBusinessPayload({ websiteUrl: "   " })).toEqual({
      ok: false,
      code: "empty",
    });
  });

  it("rechaza websiteUrl inválida, de otro esquema, >2048 o no-string", () => {
    for (const bad of [
      "katycabakery.co",
      "ftp://example.com",
      "javascript:alert(1)",
      "mailto:hola@example.com",
      "https://",
      `https://example.com/${"x".repeat(BUSINESS_WEBSITE_URL_MAX)}`,
    ]) {
      expect(validateBusinessPayload({ websiteUrl: bad }), bad).toEqual({
        ok: false,
        code: "invalid_website_url",
      });
    }
    expect(validateBusinessPayload({ websiteUrl: 123 })).toEqual({
      ok: false,
      code: "invalid_body",
    });
  });

  it("acepta knowledgeDocIds válidos y deduplica", () => {
    const res = validateBusinessPayload({
      knowledgeDocIds: ["doc-1", " doc-1 ", "doc-2", ""],
    });
    expect(res).toEqual({
      ok: true,
      value: { knowledgeDocIds: ["doc-1", "doc-2"] },
    });
  });

  it("acepta aiMaxPerConversation entero 1..50 y lo incluye en el payload", () => {
    for (const value of [1, 10, 50]) {
      const res = validateBusinessPayload({
        businessDescription: "Peluquería",
        aiMaxPerConversation: value,
      });
      expect(res).toEqual({
        ok: true,
        value: {
          businessDescription: "Peluquería",
          aiMaxPerConversation: value,
        },
      });
    }
    expect(
      validateBusinessPayload({
        businessDescription: "Peluquería",
        aiMaxPerConversation: 20,
      }),
    ).toEqual({
      ok: true,
      value: {
        businessDescription: "Peluquería",
        aiMaxPerConversation: 20,
      },
    });
  });

  it("rechaza aiMaxPerConversation fuera de rango o no entero", () => {
    for (const bad of [0, 51, -1, 2.5, "10", null, true]) {
      expect(
        validateBusinessPayload({
          businessDescription: "Peluquería",
          aiMaxPerConversation: bad,
        }),
        String(bad),
      ).toEqual({
        ok: false,
        code: "invalid_ai_max_per_conversation",
      });
    }
    // Solo el override no satisface el contenido del paso.
    expect(
      validateBusinessPayload({ aiMaxPerConversation: 20 }),
    ).toEqual({ ok: false, code: "empty" });
  });
});

describe("normalizeBusinessProfileValue", () => {
  it("descarta campos inválidos/largos y limita FAQs", () => {
    expect(
      normalizeBusinessProfileValue({
        whatYouSell: " Café ",
        prices: 9,
        hours: "x".repeat(501),
        faq: [
          "ok",
          3,
          "",
          ...Array.from({ length: 10 }, (_, i) => `f${i}`),
        ],
      }),
    ).toEqual({
      whatYouSell: "Café",
      faq: ["ok", "f0", "f1", "f2", "f3", "f4"],
    });
    expect(normalizeBusinessProfileValue("no")).toBeUndefined();
    expect(normalizeBusinessProfileValue({})).toBeUndefined();
  });
});

describe("websiteUrl helpers", () => {
  it("normaliza y valida http/https ≤2048", () => {
    expect(normalizeBusinessWebsiteUrl("  https://example.com/a  ")).toBe(
      "https://example.com/a",
    );
    expect(normalizeBusinessWebsiteUrl("ftp://example.com")).toBeUndefined();
    expect(normalizeBusinessWebsiteUrl("")).toBeUndefined();
    expect(normalizeBusinessWebsiteUrl(42)).toBeUndefined();
    expect(isValidBusinessWebsiteUrl("https://example.com")).toBe(true);
    expect(isValidBusinessWebsiteUrl("not a url")).toBe(false);
  });
});

describe("containsPriceSignals", () => {
  it("detecta moneda, precios y montos", () => {
    for (const text of [
      "Cuesta $25.000",
      "Empanada 3.000",
      "Precio especial",
      "Tarifas desde 50 mil",
      "15 COP",
      "20 USD",
    ]) {
      expect(containsPriceSignals(text), text).toBe(true);
    }
  });

  it("no marca horarios ni texto normal", () => {
    for (const text of [
      "Abrimos de 8:00 a 18:00",
      "Vendemos empanadas de carne y pollo",
      "Atendemos pedidos por WhatsApp",
    ]) {
      expect(containsPriceSignals(text), text).toBe(false);
    }
  });
});

describe("buildBusinessDocuments — status heuristic", () => {
  it("precios y textos con precios quedan needs_review; el resto active", () => {
    const docs = buildBusinessDocuments({
      businessDescription: "Vendemos empanadas a $3.000",
      businessProfile: {
        whatYouSell: "Empanadas y jugos",
        prices: "Empanada 3.000",
        hours: "8 a 6",
        policies: "No cambios",
        faq: ["¿Abren festivos?", "¿Hacen domicilio?"],
      },
    });
    const byRef = new Map(docs.map((d) => [d.source_ref, d]));
    expect(byRef.get("business-description")?.status).toBe("needs_review");
    expect(byRef.get("qa:whatYouSell")?.status).toBe("active");
    expect(byRef.get("qa:prices")?.status).toBe("needs_review");
    expect(byRef.get("qa:hours")?.status).toBe("active");
    expect(byRef.get("qa:policies")?.status).toBe("active");
    expect(byRef.get("qa:faq")?.status).toBe("active");
    expect(byRef.get("qa:prices")?.source).toBe("onboarding_qa");
    expect(byRef.get("business-description")?.source).toBe(
      "onboarding_description",
    );
  });

  it("FAQ con mención de precio → needs_review", () => {
    const docs = buildBusinessDocuments({
      businessProfile: { faq: ["¿Precio del domicilio?", "Depende"] },
    });
    expect(docs).toHaveLength(1);
    expect(docs[0].status).toBe("needs_review");
  });

  it("descripción sin precios → active", () => {
    const docs = buildBusinessDocuments({
      businessDescription: "Somos una peluquería en Bogotá",
    });
    expect(docs).toEqual([
      {
        title: "Negocio: descripción",
        content: "Descripción del negocio:\nSomos una peluquería en Bogotá",
        source: "onboarding_description",
        source_ref: "business-description",
        status: "active",
      },
    ]);
  });
});

function makeFakeDb(options: { insertError?: boolean } = {}) {
  const inserted: Record<string, unknown>[] = [];
  let seq = 0;
  const db = {
    from: (table: string) => {
      if (table !== "ai_knowledge_documents") {
        throw new Error(`unexpected table ${table}`);
      }
      return {
        insert: (row: Record<string, unknown>) => {
          if (options.insertError) {
            return {
              select: () => ({
                single: async () => ({
                  data: null,
                  error: { message: "insert boom" },
                }),
              }),
            };
          }
          const id = `doc-${++seq}`;
          inserted.push({ ...row, id });
          return {
            select: () => ({
              single: async () => ({ data: { id }, error: null }),
            }),
          };
        },
      };
    },
  };
  return { db: db as unknown as SupabaseClient, inserted };
}

describe("ingestBusinessKnowledge", () => {
  it("inserta cada documento con source/source_ref/status y llama ingestDocument", async () => {
    const { db, inserted } = makeFakeDb();
    const ingestDocument = vi.fn(async () => ({
      keywordOnly: false,
      embedError: null,
    }));
    const embeddings = {
      baseUrl: "https://emb.example/v1",
      apiKey: "k",
      model: "m",
      dimensions: 2,
    };
    const result = await ingestBusinessKnowledge({
      db,
      accountId: "acc-1",
      userId: "user-1",
      embeddings,
      payload: {
        businessDescription: "Peluquería en Bogotá",
        businessProfile: { prices: "Corte $25.000", hours: "8 a 6" },
      },
      ingestDocument,
    });
    expect(result.errors).toEqual([]);
    expect(result.keywordOnly).toBe(false);
    expect(result.documents.map((d) => d.status)).toEqual([
      "active",
      "needs_review",
      "active",
    ]);
    expect(inserted).toHaveLength(3);
    expect(inserted[0]).toMatchObject({
      account_id: "acc-1",
      created_by: "user-1",
      source: "onboarding_description",
      source_ref: "business-description",
      status: "active",
    });
    expect(ingestDocument).toHaveBeenCalledTimes(3);
    expect(ingestDocument).toHaveBeenCalledWith(
      db,
      "acc-1",
      { embeddings },
      "doc-1",
      "Descripción del negocio:\nPeluquería en Bogotá",
    );
  });

  it("sin embeddings marca keywordOnly", async () => {
    const { db } = makeFakeDb();
    const result = await ingestBusinessKnowledge({
      db,
      accountId: "acc-1",
      userId: null,
      embeddings: null,
      payload: { businessDescription: "Peluquería" },
      ingestDocument: vi.fn(async () => ({ keywordOnly: true, embedError: null })),
    });
    expect(result.keywordOnly).toBe(true);
    expect(result.documents).toHaveLength(1);
  });

  it("best-effort: error de insert se reporta sin lanzar", async () => {
    const { db } = makeFakeDb({ insertError: true });
    const ingestDocument = vi.fn();
    const result = await ingestBusinessKnowledge({
      db,
      accountId: "acc-1",
      userId: null,
      embeddings: null,
      payload: { businessDescription: "Peluquería" },
      ingestDocument,
    });
    expect(result.documents).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("business-description");
    expect(ingestDocument).not.toHaveBeenCalled();
  });

  it("best-effort: error de ingest no borra el documento creado", async () => {
    const { db } = makeFakeDb();
    const result = await ingestBusinessKnowledge({
      db,
      accountId: "acc-1",
      userId: null,
      embeddings: null,
      payload: { businessDescription: "Peluquería" },
      ingestDocument: vi.fn(async () => {
        throw new Error("chunk insert failed");
      }),
    });
    expect(result.documents).toHaveLength(1);
    expect(result.errors[0]).toContain("chunk insert failed");
  });
});

describe("upload validation helpers", () => {
  it("acepta PDF/texto/Markdown y rechaza mime/extensión no soportados", () => {
    expect(detectKnowledgeUploadKind("menu.pdf", "application/pdf")).toBe("pdf");
    expect(detectKnowledgeUploadKind("info.txt", "text/plain")).toBe("text");
    expect(detectKnowledgeUploadKind("faq.md", "text/markdown")).toBe(
      "markdown",
    );
    expect(detectKnowledgeUploadKind("faq.markdown", "text/plain")).toBe(
      "markdown",
    );
    expect(detectKnowledgeUploadKind("foto.png", "image/png")).toBeNull();
    expect(detectKnowledgeUploadKind("x.pdf", "text/plain")).toBeNull();
    expect(detectKnowledgeUploadKind("archivo.docx", "")).toBeNull();
  });

  it("rechaza >2MB, vacío y tipo inválido", () => {
    expect(
      validateKnowledgeUpload({
        filename: "a.pdf",
        mime: "application/pdf",
        size: KNOWLEDGE_UPLOAD_MAX_BYTES + 1,
      }),
    ).toEqual({
      ok: false,
      code: "too_large",
      maxBytes: KNOWLEDGE_UPLOAD_MAX_BYTES,
    });
    expect(
      validateKnowledgeUpload({
        filename: "a.txt",
        mime: "text/plain",
        size: 0,
      }),
    ).toEqual({ ok: false, code: "empty_file" });
    expect(
      validateKnowledgeUpload({
        filename: "a.exe",
        mime: "application/octet-stream",
        size: 10,
      }),
    ).toEqual({ ok: false, code: "unsupported_type" });
    expect(
      validateKnowledgeUpload({
        filename: "a.txt",
        mime: "text/plain",
        size: KNOWLEDGE_UPLOAD_MAX_BYTES,
      }),
    ).toEqual({ ok: true, kind: "text" });
  });

  it("arma path account-scoped seguro y content-type", () => {
    expect(buildKnowledgeUploadPath("acc-1", "../../Menú *.pdf", 123)).toBe(
      "account-acc-1/123-Men_.pdf",
    );
    expect(sanitizeUploadFilename("C:\\tmp\\faq.md")).toBe("faq.md");
    expect(contentTypeForUpload("pdf", "a.pdf")).toBe("application/pdf");
    expect(contentTypeForUpload("markdown", "a.md")).toBe("text/markdown");
    expect(contentTypeForUpload("text", "a.txt")).toBe("text/plain");
  });

  it("sanitiza texto extraído", () => {
    expect(
      sanitizeKnowledgeText(
        "\uFEFFHola\r\n\r\n\r\nmundo  \r\n\tcontrol\u0007",
      ),
    ).toBe("Hola\n\nmundo\n\tcontrol");
  });
});
