import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";
import enMessages from "../../../messages/en.json";
import ptMessages from "../../../messages/pt.json";
import koMessages from "../../../messages/ko.json";

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({
    open,
    children,
  }: {
    open?: boolean;
    children?: React.ReactNode;
  }) => (open ? <>{children}</> : null),
  DialogContent: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogHeader: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogTitle: ({ children }: { children?: React.ReactNode }) => (
    <h2>{children}</h2>
  ),
  DialogDescription: ({ children }: { children?: React.ReactNode }) => (
    <p>{children}</p>
  ),
  DialogFooter: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

import { ExportDialog } from "./export-dialog";

function render(
  ui: React.ReactNode,
  messages: Record<string, unknown> = esMessages,
  locale = "es",
): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>
  );
}

describe("ExportDialog — formato, filtros y estados", () => {
  it("abierto muestra formato XLSX/CSV, filtros y estados elegibles", () => {
    const html = render(
      <ExportDialog open onOpenChange={vi.fn()} initialFrom="2026-12-01" />,
    );
    expect(html).toContain(esMessages.Parser.export.dialogTitle);
    expect(html).toContain(esMessages.Parser.export.xlsx);
    expect(html).toContain(esMessages.Parser.export.csv);
    expect(html).toContain(esMessages.Parser.export.xlsxHint);
    expect(html).toContain(esMessages.Parser.export.csvHint);
    expect(html).toContain(esMessages.Parser.export.eligibleHint);
    expect(html).toContain(esMessages.Parser.export.dateFrom);
    expect(html).toContain(esMessages.Parser.export.dateTo);
    expect(html).toContain(esMessages.Parser.export.docType);
    expect(html).toContain(esMessages.Parser.export.status);
    expect(html).toContain(esMessages.Parser.export.submit);
    expect(html).toContain('value="2026-12-01"');
    expect(html).toContain('type="radio"');
    expect(html).toContain(esMessages.Parser.status.parsed);
    expect(html).toContain(esMessages.Parser.status.approved);
    expect(html).toContain(esMessages.Parser.status.exported);
    expect(html).not.toContain(esMessages.Parser.status.failed);
  });

  it("cerrado no renderiza contenido del diálogo", () => {
    const html = render(<ExportDialog open={false} onOpenChange={vi.fn()} />);
    expect(html).toBe("");
  });

  it("renderiza en los 4 locales sin claves crudas", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["es", esMessages],
      ["en", enMessages],
      ["pt", ptMessages],
      ["ko", koMessages],
    ];
    for (const [locale, messages] of cases) {
      const html = render(
        <ExportDialog open onOpenChange={vi.fn()} />,
        messages,
        locale,
      );
      expect(html, locale).toContain(
        (messages.Parser as { export: { dialogTitle: string } }).export
          .dialogTitle,
      );
      expect(html, locale).not.toContain("Parser.export.");
    }
  });
});
