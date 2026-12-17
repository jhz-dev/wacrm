import { describe, expect, it, vi } from "vitest";

import {
  businessFormFromState,
  buildBusinessPayload,
  emptyBusinessForm,
  submitBusinessKnowledge,
} from "./business-form";

function jsonResponse(body: unknown, ok = true, status = 200) {
  return Promise.resolve({
    ok,
    status,
    json: async () => body,
  } as Response);
}

describe("buildBusinessPayload", () => {
  it("vacío sin docs → error empty", () => {
    expect(buildBusinessPayload(emptyBusinessForm())).toEqual({
      ok: false,
      code: "empty",
    });
  });

  it("trimea descripción/Q&A/FAQs y omite vacíos", () => {
    const form = {
      ...emptyBusinessForm(),
      description: "  Vendemos café de especialidad  ",
      whatYouSell: "  Café  ",
      hours: "   ",
      faq: ["  ¿Abren festivos?  ", "", "   "],
    };
    const result = buildBusinessPayload(form);
    expect(result).toEqual({
      ok: true,
      payload: {
        businessDescription: "Vendemos café de especialidad",
        businessProfile: {
          whatYouSell: "Café",
          faq: ["¿Abren festivos?"],
        },
      },
    });
  });

  it("incluye websiteUrl trimeada y satisface empty por sí sola", () => {
    const result = buildBusinessPayload({
      ...emptyBusinessForm(),
      websiteUrl: "  https://katycabakery.co  ",
    });
    expect(result).toEqual({
      ok: true,
      payload: { websiteUrl: "https://katycabakery.co" },
    });
  });

  it("websiteUrl inválida → invalid_website_url", () => {
    for (const bad of [
      "katycabakery.co",
      "ftp://example.com",
      "javascript:alert(1)",
      `https://example.com/${"x".repeat(2048)}`,
    ]) {
      expect(
        buildBusinessPayload({
          ...emptyBusinessForm(),
          websiteUrl: bad,
        }),
        bad,
      ).toEqual({ ok: false, code: "invalid_website_url" });
    }
  });

  it("incluye knowledgeDocIds deduplicados aunque no haya texto", () => {
    const result = buildBusinessPayload(emptyBusinessForm(), [
      "doc-1",
      "doc-2",
      "doc-1",
      " ",
    ]);
    expect(result).toEqual({
      ok: true,
      payload: { knowledgeDocIds: ["doc-1", "doc-2"] },
    });
  });

  it("descripción >4000 → description_too_long", () => {
    const result = buildBusinessPayload({
      ...emptyBusinessForm(),
      description: "x".repeat(4001),
    });
    expect(result).toEqual({
      ok: false,
      code: "description_too_long",
      max: 4000,
    });
  });

  it("respuesta o FAQ >500 → answer_too_long", () => {
    expect(
      buildBusinessPayload({
        ...emptyBusinessForm(),
        prices: "y".repeat(501),
      }),
    ).toEqual({ ok: false, code: "answer_too_long", max: 500 });
    expect(
      buildBusinessPayload({
        ...emptyBusinessForm(),
        faq: ["z".repeat(501)],
      }),
    ).toEqual({ ok: false, code: "answer_too_long", max: 500 });
  });

  it("más de 6 FAQs → faq_too_many", () => {
    const result = buildBusinessPayload({
      ...emptyBusinessForm(),
      faq: ["1", "2", "3", "4", "5", "6", "7"],
    });
    expect(result).toEqual({ ok: false, code: "faq_too_many", max: 6 });
  });

  it("incluye aiMaxPerConversation válido (1..50) y lo omite vacío", () => {
    const withMax = buildBusinessPayload({
      ...emptyBusinessForm(),
      description: "Vendemos café",
      aiMaxPerConversation: "25",
    });
    expect(withMax).toEqual({
      ok: true,
      payload: {
        businessDescription: "Vendemos café",
        aiMaxPerConversation: 25,
      },
    });
    const omitted = buildBusinessPayload({
      ...emptyBusinessForm(),
      description: "Vendemos café",
      aiMaxPerConversation: "   ",
    });
    expect(omitted).toEqual({
      ok: true,
      payload: { businessDescription: "Vendemos café" },
    });
  });

  it("valida aiMaxPerConversation (0, 51, decimal, texto) → invalid_ai_max_per_conversation", () => {
    for (const bad of ["0", "51", "2.5", "abc", "-1"]) {
      expect(
        buildBusinessPayload({
          ...emptyBusinessForm(),
          description: "Vendemos café",
          aiMaxPerConversation: bad,
        }),
        bad,
      ).toEqual({ ok: false, code: "invalid_ai_max_per_conversation" });
    }
  });

  it("businessFormFromState prellena descripción, perfil y sitio web", () => {
    expect(
      businessFormFromState("Vendemos empanadas", {
        whatYouSell: "Empanadas",
        prices: "3.000",
        faq: ["¿Abren festivos?"],
      }),
    ).toEqual({
      description: "Vendemos empanadas",
      websiteUrl: "",
      whatYouSell: "Empanadas",
      prices: "3.000",
      hours: "",
      shipping: "",
      policies: "",
      faq: ["¿Abren festivos?"],
      aiMaxPerConversation: "",
    });
    expect(
      businessFormFromState(undefined, undefined, "https://katycabakery.co")
        .websiteUrl,
    ).toBe("https://katycabakery.co");
  });
});

describe("submitBusinessKnowledge", () => {
  it("POST /api/onboarding/business y parsea docs/errors/state", async () => {
    const fetchImpl = vi.fn(() =>
      jsonResponse({
        state: {
          vertical: "shop",
          kbCapturedAt: "2027-01-01T00:00:00Z",
          businessDescription: "Café",
        },
        documents: [
          { id: "doc-1", title: "Negocio: descripción", source: "onboarding_description", status: "active" },
        ],
        attached_document_ids: ["upload-1"],
        keyword_only: true,
        errors: ["qa:prices: embed boom"],
      }),
    );
    const result = await submitBusinessKnowledge(
      { businessDescription: "Café" },
      fetchImpl as unknown as typeof fetch,
    );
    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/onboarding/business",
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessDescription: "Café" }),
      }),
    );
    expect(result).toEqual({
      ok: true,
      state: {
        vertical: "shop",
        kbCapturedAt: "2027-01-01T00:00:00Z",
        businessDescription: "Café",
      },
      documents: [
        { id: "doc-1", title: "Negocio: descripción", source: "onboarding_description", status: "active" },
      ],
      attachedDocumentIds: ["upload-1"],
      keywordOnly: true,
      errors: ["qa:prices: embed boom"],
    });
  });

  it("no-ok devuelve el error del server sin lanzar", async () => {
    const fetchImpl = vi.fn(() =>
      jsonResponse({ error: "Descripción demasiado larga", errors: [] }, false, 400),
    );
    const result = await submitBusinessKnowledge(
      { businessDescription: "x" },
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toEqual({
      ok: false,
      error: "Descripción demasiado larga",
      errors: [],
    });
  });

  it("fallo de red devuelve ok:false sin lanzar", async () => {
    const fetchImpl = vi.fn(() => Promise.reject(new Error("offline")));
    const result = await submitBusinessKnowledge(
      { businessDescription: "x" },
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toEqual({ ok: false, errors: [] });
  });
});
