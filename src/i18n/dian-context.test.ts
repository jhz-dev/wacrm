import { createTranslator } from "next-intl";
import { describe, expect, it } from "vitest";

import type { Translate } from "@/lib/i18n/translate";
import esMessages from "../../messages/es.json";
import enMessages from "../../messages/en.json";
import ptMessages from "../../messages/pt.json";
import koMessages from "../../messages/ko.json";
import {
  DIAN_ERROR_CODES,
  DIAN_EVENT_TYPES,
} from "@/lib/dian/client";

const CATALOGUES = {
  es: esMessages,
  en: enMessages,
  pt: ptMessages,
  ko: koMessages,
} as const;

const LOCALES = Object.keys(CATALOGUES) as Array<keyof typeof CATALOGUES>;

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

describe("Dian — copy en contexto por locale", () => {
  it("expone Sidebar/Header invoicesDian equivalentes y traducidos", () => {
    for (const locale of LOCALES) {
      const sidebar = translator(locale, "Sidebar");
      const header = translator(locale, "Header");
      const value = sidebar("invoicesDian");
      expect(value).not.toBe("Sidebar.invoicesDian");
      expect(value.trim().length).toBeGreaterThan(0);
      expect(header("invoicesDian")).toBe(value);
    }
    expect(translator("es", "Sidebar")("invoicesDian")).toBe(
      "Facturación DIAN",
    );
  });

  it.each(LOCALES)("%s traduce estados, ambientes, impuestos y tipos", (locale) => {
    const t = translator(locale, "Dian");
    const keys = [
      "configStatus.draft",
      "configStatus.validated",
      "configStatus.ready",
      "configStatus.suspended",
      "invoiceStatus.draft",
      "invoiceStatus.queued",
      "invoiceStatus.submitted",
      "invoiceStatus.accepted",
      "invoiceStatus.rejected",
      "invoiceStatus.cancelled",
      "invoiceStatus.failed",
      "environments.test",
      "environments.prod",
      "providers.matias",
      "providers.gravamenex",
      "providers.alanube",
      "taxTypes.iva",
      "taxTypes.inc",
      "taxTypes.ica",
      "taxTypes.exempt",
      "taxTypes.excluded",
      "documentTypes.invoice",
      "documentTypes.credit_note",
      "docTypes.31",
      "docTypes.13",
      "steps.data",
      "steps.numbering",
      "steps.credentials",
      "steps.verification",
      "gate.upgradeTitle",
      "gate.disabledDescription",
      "gate.adminOnlyTitle",
      "settings.title",
      "settings.ready.testSetLabel",
      "invoices.confirm.checkbox",
      "invoices.detail.deliveryComingSoon",
      "contactProfile.title",
    ];
    for (const key of keys) {
      const text = t(key);
      expect(text, `${locale}:${key}`).not.toBe(`Dian.${key}`);
      expect(text, `${locale}:${key}`).not.toMatch(/^\s*$/);
      expect(text, `${locale}:${key}`).not.toContain("Dian.");
    }
  });

  it.each(LOCALES)("%s traduce todos los códigos de error", (locale) => {
    const t = translator(locale, "Dian.errors");
    for (const code of DIAN_ERROR_CODES) {
      const text = t(code);
      expect(text, `${locale}:${code}`).not.toBe(`Dian.errors.${code}`);
      expect(text, `${locale}:${code}`).not.toMatch(/^\s*$/);
    }
  });

  it.each(LOCALES)("%s traduce todos los eventos del timeline", (locale) => {
    const t = translator(locale, "Dian.events");
    for (const event of DIAN_EVENT_TYPES) {
      const text = t(event);
      expect(text, `${locale}:${event}`).not.toBe(`Dian.events.${event}`);
      expect(text, `${locale}:${event}`).not.toMatch(/^\s*$/);
    }
  });

  it("interpola confirmación y paginación sin filtrar sintaxis ICU", () => {
    const tEs = translator("es", "Dian");
    expect(tEs("invoices.confirm.itemsCount", { count: 1 })).toBe("1 ítem");
    expect(tEs("invoices.confirm.itemsCount", { count: 3 })).toBe("3 ítems");
    expect(tEs("invoices.pageInfo", { from: 1, to: 25 })).toBe(
      "Mostrando 1–25",
    );
    const tEn = translator("en", "Dian");
    expect(tEn("invoices.confirm.itemsCount", { count: 1 })).toBe("1 item");
    expect(tEn("invoices.confirm.itemsCount", { count: 4 })).toBe("4 items");
    expect(tEn("gate.upgradeTitle")).toContain("DIAN");
    const tPt = translator("pt", "Dian");
    expect(tPt("invoices.confirm.itemsCount", { count: 2 })).toBe("2 itens");
    expect(tPt("invoices.pageInfo", { from: 1, to: 25 })).toContain("1–25");
    const tKo = translator("ko", "Dian");
    expect(tKo("invoices.confirm.itemsCount", { count: 2 })).toContain("2");
  });
});
