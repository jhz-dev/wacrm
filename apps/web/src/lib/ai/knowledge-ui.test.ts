import { describe, expect, it, vi } from "vitest";

import {
  buildReviewPatch,
  formatReviewedAt,
  mapKnowledgeUploadError,
  updateKnowledgeDoc,
  uploadKnowledgeFile,
} from "./knowledge-ui";

function jsonResponse(body: unknown, ok = true, status = 200) {
  return Promise.resolve({
    ok,
    status,
    json: async () => body,
  } as Response);
}

describe("mapKnowledgeUploadError", () => {
  it("mapea 415, 413, 422, 400 y default a códigos estables", () => {
    expect(mapKnowledgeUploadError(415)).toEqual({
      ok: false,
      code: "unsupported_type",
    });
    expect(mapKnowledgeUploadError(413)).toEqual({
      ok: false,
      code: "too_large",
      maxBytes: 2 * 1024 * 1024,
    });
    expect(mapKnowledgeUploadError(422)).toEqual({
      ok: false,
      code: "unreadable",
    });
    expect(mapKnowledgeUploadError(400, { error: "El archivo está vacío" })).toEqual({
      ok: false,
      code: "invalid_file",
    });
    expect(
      mapKnowledgeUploadError(400, { error: "Puedes subir hasta 6 archivos" }),
    ).toEqual({ ok: false, code: "limit_reached" });
    expect(mapKnowledgeUploadError(500)).toEqual({ ok: false, code: "failed" });
  });
});

describe("uploadKnowledgeFile", () => {
  it("sube multipart `file` y devuelve doc needs_review", async () => {
    const fetchImpl = vi.fn(() =>
      jsonResponse({
        success: true,
        id: "doc-1",
        title: "guia.txt",
        status: "needs_review",
        keyword_only: true,
        warning: "Guardado sin índice semántico",
      }),
    );
    const file = new File(["hola mundo"], "guia.txt", { type: "text/plain" });
    const result = await uploadKnowledgeFile(
      file,
      fetchImpl as unknown as typeof fetch,
    );
    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/ai/knowledge/upload",
      expect.objectContaining({ method: "POST" }),
    );
    const firstCall = (
      fetchImpl.mock.calls as unknown as [string, RequestInit][]
    )[0];
    const init = firstCall[1];
    expect(init.body).toBeInstanceOf(FormData);
    expect((init.body as FormData).get("file")).toBe(file);
    expect(result).toEqual({
      ok: true,
      id: "doc-1",
      title: "guia.txt",
      status: "needs_review",
      keywordOnly: true,
      warning: "Guardado sin índice semántico",
    });
  });

  it("rechaza localmente tipo inválido sin llamar al fetch", async () => {
    const fetchImpl = vi.fn();
    const file = new File(["x"], "foto.png", { type: "image/png" });
    const result = await uploadKnowledgeFile(
      file,
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toEqual({ ok: false, code: "unsupported_type" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rechaza localmente archivo >2 MB sin llamar al fetch", async () => {
    const fetchImpl = vi.fn();
    const file = new File(
      [new Uint8Array(2 * 1024 * 1024 + 1)],
      "grande.pdf",
      { type: "application/pdf" },
    );
    const result = await uploadKnowledgeFile(
      file,
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toEqual({
      ok: false,
      code: "too_large",
      maxBytes: 2 * 1024 * 1024,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rechaza archivo vacío localmente", async () => {
    const fetchImpl = vi.fn();
    const file = new File([], "vacio.txt", { type: "text/plain" });
    const result = await uploadKnowledgeFile(
      file,
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toEqual({ ok: false, code: "empty_file" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("mapea rechazos del servidor (413/415/422/400)", async () => {
    const file = new File(["hola"], "guia.txt", { type: "text/plain" });
    const cases: Array<[number, unknown, string]> = [
      [415, { error: "tipo" }, "unsupported_type"],
      [413, { error: "grande" }, "too_large"],
      [422, { error: "ilegible" }, "unreadable"],
      [400, { error: "vacío" }, "invalid_file"],
    ];
    for (const [status, body, code] of cases) {
      const fetchImpl = vi.fn(() => jsonResponse(body, false, status));
      const result = await uploadKnowledgeFile(
        file,
        fetchImpl as unknown as typeof fetch,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe(code);
    }
  });

  it("fallo de red → failed", async () => {
    const fetchImpl = vi.fn(() => Promise.reject(new Error("offline")));
    const file = new File(["hola"], "guia.txt", { type: "text/plain" });
    const result = await uploadKnowledgeFile(
      file,
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toEqual({ ok: false, code: "failed" });
  });
});

describe("updateKnowledgeDoc", () => {
  it("PATCH /api/ai/knowledge/[id] con status active", async () => {
    const fetchImpl = vi.fn(() =>
      jsonResponse({ success: true, keyword_only: false }),
    );
    const result = await updateKnowledgeDoc(
      "doc-1",
      { status: "active" },
      fetchImpl as unknown as typeof fetch,
    );
    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/ai/knowledge/doc-1",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ status: "active" }),
      }),
    );
    expect(result).toEqual({ ok: true, warning: undefined, keywordOnly: false });
  });

  it("devuelve warning y keyword_only en 200 degradado", async () => {
    const fetchImpl = vi.fn(() =>
      jsonResponse({ success: true, warning: "sin embeddings", keyword_only: true }),
    );
    const result = await updateKnowledgeDoc(
      "doc-1",
      { status: "active" },
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toEqual({
      ok: true,
      warning: "sin embeddings",
      keywordOnly: true,
    });
  });

  it("no-ok devuelve error del server; red → error vacío", async () => {
    const fetchImpl = vi.fn(() =>
      jsonResponse({ error: "No encontrado" }, false, 404),
    );
    expect(
      await updateKnowledgeDoc(
        "doc-1",
        { status: "archived" },
        fetchImpl as unknown as typeof fetch,
      ),
    ).toEqual({ ok: false, error: "No encontrado" });

    const reject = vi.fn(() => Promise.reject(new Error("offline")));
    expect(
      await updateKnowledgeDoc(
        "doc-1",
        { status: "archived" },
        reject as unknown as typeof fetch,
      ),
    ).toEqual({ ok: false });
  });
});

describe("buildReviewPatch", () => {
  it("sin cambios sólo manda status active (no re-indexa)", () => {
    expect(
      buildReviewPatch(
        { title: "Precios", content: "Plan $10" },
        { title: "  Precios ", content: "Plan $10" },
      ),
    ).toEqual({ status: "active" });
  });

  it("incluye title/content editados y trimeados", () => {
    expect(
      buildReviewPatch(
        { title: "Precios", content: "Plan $10" },
        { title: "  Precios 2027  ", content: "  Plan $12  " },
      ),
    ).toEqual({
      status: "active",
      title: "Precios 2027",
      content: "Plan $12",
    });
  });
});

describe("formatReviewedAt", () => {
  it("formatea fecha válida y devuelve vacío si es inválida", () => {
    const formatted = formatReviewedAt("2026-12-10T12:00:00Z", "es");
    expect(formatted).toContain("2026");
    expect(formatReviewedAt("no-es-fecha", "es")).toBe("");
  });
});
