import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  getDocumentProxy: vi.fn(),
  extractText: vi.fn(),
  destroy: vi.fn(),
}));

vi.mock("unpdf", () => ({
  getDocumentProxy: h.getDocumentProxy,
  extractText: h.extractText,
}));

import {
  extractUploadText,
  UploadTextExtractionError,
} from "./upload-parse";

const PDF_BYTES = new TextEncoder().encode("%PDF-1.4\nfake");

beforeEach(() => {
  h.getDocumentProxy.mockReset();
  h.extractText.mockReset();
  h.destroy.mockReset();
  h.getDocumentProxy.mockResolvedValue({
    loadingTask: { destroy: h.destroy },
  });
  h.extractText.mockResolvedValue({ totalPages: 1, text: "Hola\r\nmundo  " });
  h.destroy.mockResolvedValue(undefined);
});

describe("extractUploadText", () => {
  it("extrae PDF con unpdf mergePages y sanitiza el texto", async () => {
    const text = await extractUploadText({ bytes: PDF_BYTES, kind: "pdf" });
    expect(h.getDocumentProxy).toHaveBeenCalledWith(PDF_BYTES);
    expect(h.extractText).toHaveBeenCalledWith(expect.anything(), {
      mergePages: true,
    });
    expect(h.destroy).toHaveBeenCalled();
    expect(text).toBe("Hola\nmundo");
  });

  it("rechaza un archivo .pdf sin magic %PDF-", async () => {
    await expect(
      extractUploadText({
        bytes: new TextEncoder().encode("not a pdf"),
        kind: "pdf",
      }),
    ).rejects.toBeInstanceOf(UploadTextExtractionError);
    expect(h.getDocumentProxy).not.toHaveBeenCalled();
  });

  it("errores del parser se envuelven sin filtrar detalles", async () => {
    h.getDocumentProxy.mockRejectedValue(new Error("pdf.js internal path"));
    await expect(
      extractUploadText({ bytes: PDF_BYTES, kind: "pdf" }),
    ).rejects.toThrow("Could not extract text");
  });

  it("decodifica texto/markdown UTF-8 y sanitiza", async () => {
    const text = await extractUploadText({
      bytes: new TextEncoder().encode("  Menú\r\n\r\n\r\nPrecio  "),
      kind: "text",
    });
    expect(text).toBe("Menú\n\nPrecio");
  });
});
