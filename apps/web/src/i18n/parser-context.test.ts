import { createTranslator } from "next-intl";
import { describe, expect, it } from "vitest";

import type { Translate } from "@/lib/i18n/translate";
import esMessages from "../../messages/es.json";
import enMessages from "../../messages/en.json";
import ptMessages from "../../messages/pt.json";
import koMessages from "../../messages/ko.json";

const CATALOGUES = {
  es: esMessages,
  en: enMessages,
  pt: ptMessages,
  ko: koMessages,
} as const;

function translator(
  locale: keyof typeof CATALOGUES,
  namespace: string,
): Translate {
  return createTranslator({
    locale,
    messages: CATALOGUES[locale],
    namespace: namespace as never,
    onError: (error) => {
      throw error;
    },
  }) as unknown as Translate;
}

const VALIDATION_CODES = [
  "arithmetic_line_sum",
  "arithmetic_tax_exclusive",
  "arithmetic_tax_inclusive",
  "arithmetic_payable",
  "line_tax_mismatch",
  "missing_cufe",
  "invalid_cufe",
  "missing_supplier",
  "missing_customer",
  "missing_lines",
  "too_many_lines",
  "missing_total",
  "missing_reference",
  "invalid_amount",
  "invalid_nit",
  "invalid_date",
  "invalid_currency",
  "llm_invalid_json",
  "llm_missing_fields",
  "duplicate_cufe",
  "pdf_no_text",
  "xml_unsafe",
  "xml_invalid",
  "xml_unsupported_root",
  "zip_invalid",
  "zip_limit",
  "zip_unsafe_path",
  "zip_encrypted",
  "zip_unsupported",
  "zip_no_xml",
  "zip_multiple_xml_unsupported",
  "extraction_failed",
  "ai_unavailable",
  "ai_vision_unavailable",
  "parser_cap_reached",
  "export_too_large",
  "lease_expired",
  "too_large",
  "unsupported_type",
  "empty",
  "storage_error",
  "invalid_path",
  "unknown",
] as const;

describe("Parser — copy en contexto por locale", () => {
  it("localiza estados, canales y tipos en español sin claves crudas", () => {
    const t = translator("es", "Parser");
    expect(t("status.needs_review")).toBe("Revisión requerida");
    expect(t("status.approved")).toBe("Aprobado");
    expect(t("channel.whatsapp_media")).toBe("WhatsApp");
    expect(t("type.credit_note")).toBe("Nota crédito");
    expect(t("list.uploading", { current: 2, total: 5 })).toBe(
      "Subiendo 2 de 5…",
    );
    expect(
      t("list.uploadResultError", {
        name: "factura.xml",
        error: t("list.uploadErrors.invalidType"),
      }),
    ).toContain("factura.xml");
    expect(
      t("list.uploadResultDone", { name: "factura.xml" }),
    ).toContain("factura.xml");
    expect(t("list.pageInfo", { from: 1, to: 50 })).toBe("Mostrando 1–50");
    expect(t("list.uploading", { current: 2, total: 5 })).not.toMatch(
      /[{}#]/,
    );
  });

  it("presenta el fallback de upgrade y el estado deshabilitado", () => {
    const t = translator("es", "Parser.gate");
    expect(t("upgradeTitle")).toContain("Documentos");
    expect(t("disabledDescription")).toContain("desactivado");
    const en = translator("en", "Parser.gate");
    expect(en("upgradeTitle")).toContain("Documents");
  });

  it.each(Object.keys(CATALOGUES) as Array<keyof typeof CATALOGUES>)(
    "%s traduce todos los códigos de validación y error",
    (locale) => {
      const t = translator(locale, "Parser.validation");
      for (const code of VALIDATION_CODES) {
        const text = t(code);
        expect(text, `${locale}:${code}`).not.toBe(`Parser.validation.${code}`);
        expect(text, `${locale}:${code}`).not.toMatch(/^\s*$/);
      }
    },
  );

  it.each(Object.keys(CATALOGUES) as Array<keyof typeof CATALOGUES>)(
    "%s expone Sidebar.documents y Header.documents",
    (locale) => {
      const sidebar = translator(locale, "Sidebar");
      const header = translator(locale, "Header");
      expect(sidebar("documents")).not.toBe("Sidebar.documents");
      expect(header("documents")).not.toBe("Header.documents");
      expect(header("documents")).toBe(sidebar("documents"));
    },
  );

  it("el detalle y la exportación interpolan sin filtrar sintaxis ICU", () => {
    const t = translator("es", "Parser");
    expect(t("detail.approveConfirmWithIssues")).not.toMatch(/[{}#]/);
    expect(t("export.eligibleHint")).toContain("Procesado");
    expect(t("export.tooLarge")).not.toContain("{");
  });
});
