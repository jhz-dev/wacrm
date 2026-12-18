import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";

import esMessages from "../../../messages/es.json";
import enMessages from "../../../messages/en.json";
import { FeatureFlagsProvider } from "@/components/providers/feature-flags-provider";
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
  it("mientras carga muestra skeleton neutro y no revela contenido ni upgrade", () => {
    const html = render(
      <ParserModuleGate>
        <span>contenido-documentos</span>
      </ParserModuleGate>,
    );
    expect(html).toContain('role="status"');
    expect(html).toContain(esMessages.DashboardShell.loading);
    expect(html).not.toContain(esMessages.Parser.gate.upgradeTitle);
    expect(html).not.toContain("contenido-documentos");
  });

  it("con snapshot precargado: denegado muestra upgrade y concedido muestra contenido", () => {
    const denied = render(
      <FeatureFlagsProvider initialFeatures={{ parser: false }}>
        <ParserModuleGate>
          <span>contenido-documentos</span>
        </ParserModuleGate>
      </FeatureFlagsProvider>,
    );
    expect(denied).toContain(esMessages.Parser.gate.upgradeTitle);
    expect(denied).toContain(esMessages.Parser.gate.upgradeCta);
    expect(denied).toContain("/settings/billing");
    expect(denied).not.toContain("contenido-documentos");

    const granted = render(
      <FeatureFlagsProvider initialFeatures={{ parser: true }}>
        <ParserModuleGate>
          <span>contenido-documentos</span>
        </ParserModuleGate>
      </FeatureFlagsProvider>,
    );
    expect(granted).toContain("contenido-documentos");
    expect(granted).not.toContain(esMessages.Parser.gate.upgradeTitle);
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
    expect(html).toContain('role="status"');
    expect(html).not.toContain("solo-admin");
  });
});
