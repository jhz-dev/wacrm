import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";

import esMessages from "../../../messages/es.json";
import enMessages from "../../../messages/en.json";
import {
  ParserAdminFallback,
  ParserAdminGate,
  ParserDisabledFallback,
  ParserModuleGate,
  ParserUpgradeFallback,
} from "./parser-gate";

function render(
  ui: React.ReactNode,
  messages: Record<string, unknown> = esMessages,
  locale = "es",
): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

describe("ParserModuleGate — gating fail-closed", () => {
  it("no revela el contenido antes de resolver el módulo y muestra upgrade", () => {
    const html = render(
      <ParserModuleGate>
        <span>contenido-documentos</span>
      </ParserModuleGate>,
    );
    expect(html).toContain(esMessages.Parser.gate.upgradeTitle);
    expect(html).toContain(esMessages.Parser.gate.upgradeCta);
    expect(html).toContain("/settings/billing");
    expect(html).not.toContain("contenido-documentos");
  });

  it("upgrade fallback en inglés", () => {
    const html = render(<ParserUpgradeFallback />, enMessages, "en");
    expect(html).toContain(enMessages.Parser.gate.upgradeTitle);
    expect(html).toContain(enMessages.Parser.gate.upgradeDescription);
  });
});

describe("ParserDisabledFallback — flag global apagado", () => {
  it("muestra estado amigable sin exponer datos", () => {
    const html = render(<ParserDisabledFallback />);
    expect(html).toContain(esMessages.Parser.gate.disabledTitle);
    expect(html).toContain(esMessages.Parser.gate.disabledDescription);
  });
});

describe("ParserAdminGate — rol admin", () => {
  it("fallback admin explica el requisito y vuelve a documentos", () => {
    const html = render(<ParserAdminFallback />);
    expect(html).toContain(esMessages.Parser.gate.adminOnlyTitle);
    expect(html).toContain(esMessages.Parser.gate.adminOnlyDescription);
    expect(html).toContain('href="/documentos"');
  });

  it("AdminGate es fail-closed antes de resolver módulo/rol", () => {
    const html = render(
      <ParserAdminGate>
        <span>solo-admin</span>
      </ParserAdminGate>,
    );
    expect(html).toContain(esMessages.Parser.gate.upgradeTitle);
    expect(html).not.toContain("solo-admin");
  });
});
