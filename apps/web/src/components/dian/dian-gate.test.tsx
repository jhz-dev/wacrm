import React from "react";
import { afterEach, describe, expect, it } from "vitest";

import {
  __resetFeatureFlagsCacheForTests,
  __setFeatureFlagForTests,
} from "@/lib/feature-flags/server";

import enMessages from "../../../messages/en.json";
import esMessages from "../../../messages/es.json";
import {
  DianAdminFallback,
  DianAdminGate,
  DianDisabledFallback,
  DianModuleGate,
  DianUpgradeFallback,
} from "./dian-gate";
import FacturacionPage from "../../app/(dashboard)/facturacion/page";
import FacturaDetailPage from "../../app/(dashboard)/facturacion/[id]/page";
import DianSettingsPage from "../../app/(dashboard)/settings/dian/page";
import { renderWithIntl } from "./dian-test-fixtures.test-helper";

afterEach(() => {
  __resetFeatureFlagsCacheForTests();
});

describe("DianModuleGate — gating fail-closed", () => {
  it("no revela el contenido antes de resolver el módulo y muestra upgrade", () => {
    const html = renderWithIntl(
      <DianModuleGate>
        <span>contenido-facturacion</span>
      </DianModuleGate>,
    );
    expect(html).toContain(esMessages.Dian.gate.upgradeTitle);
    expect(html).toContain(esMessages.Dian.gate.upgradeCta);
    expect(html).toContain("/settings/billing");
    expect(html).not.toContain("contenido-facturacion");
  });

  it("upgrade fallback en inglés", () => {
    const html = renderWithIntl(
      <DianUpgradeFallback />,
      enMessages,
      "en",
    );
    expect(html).toContain(enMessages.Dian.gate.upgradeTitle);
    expect(html).toContain(enMessages.Dian.gate.upgradeDescription);
  });
});

describe("DianDisabledFallback — flag global apagado", () => {
  it("muestra estado amigable sin exponer datos", () => {
    const html = renderWithIntl(<DianDisabledFallback />);
    expect(html).toContain(esMessages.Dian.gate.disabledTitle);
    expect(html).toContain(esMessages.Dian.gate.disabledDescription);
  });
});

describe("DianAdminGate — rol admin", () => {
  it("fallback admin explica el requisito y vuelve a facturación", () => {
    const html = renderWithIntl(<DianAdminFallback />);
    expect(html).toContain(esMessages.Dian.gate.adminOnlyTitle);
    expect(html).toContain(esMessages.Dian.gate.adminOnlyDescription);
    expect(html).toContain('href="/facturacion"');
  });

  it("AdminGate es fail-closed antes de resolver módulo/rol", () => {
    const html = renderWithIntl(
      <DianAdminGate>
        <span>solo-admin</span>
      </DianAdminGate>,
    );
    expect(html).toContain(esMessages.Dian.gate.upgradeTitle);
    expect(html).not.toContain("solo-admin");
  });
});

describe("páginas DIAN — flag global y gate de módulo", () => {
  it("/settings/dian apagado muestra disabled; encendido gate fail-closed", async () => {
    __setFeatureFlagForTests("dian_enabled", false);
    const disabled = renderWithIntl(await DianSettingsPage());
    expect(disabled).toContain(esMessages.Dian.gate.disabledTitle);
    expect(disabled).not.toContain(esMessages.Dian.settings.title);

    __setFeatureFlagForTests("dian_enabled", true);
    const gated = renderWithIntl(await DianSettingsPage());
    expect(gated).toContain(esMessages.Dian.gate.upgradeTitle);
    expect(gated).not.toContain(esMessages.Dian.settings.title);
  });

  it("/facturacion apagado muestra disabled; encendido gate fail-closed", async () => {
    __setFeatureFlagForTests("dian_enabled", false);
    const disabled = renderWithIntl(await FacturacionPage());
    expect(disabled).toContain(esMessages.Dian.gate.disabledTitle);
    expect(disabled).not.toContain(esMessages.Dian.invoices.subtitle);

    __setFeatureFlagForTests("dian_enabled", true);
    const gated = renderWithIntl(await FacturacionPage());
    expect(gated).toContain(esMessages.Dian.gate.upgradeTitle);
    expect(gated).not.toContain(esMessages.Dian.invoices.subtitle);
  });

  it("/facturacion/[id] apagado muestra disabled; encendido gate fail-closed", async () => {
    __setFeatureFlagForTests("dian_enabled", false);
    const disabled = await FacturaDetailPage({
      params: Promise.resolve({ id: "inv-1" }),
    });
    expect(renderWithIntl(disabled)).toContain(
      esMessages.Dian.gate.disabledTitle,
    );

    __setFeatureFlagForTests("dian_enabled", true);
    const gated = await FacturaDetailPage({
      params: Promise.resolve({ id: "inv-1" }),
    });
    const html = renderWithIntl(gated);
    expect(html).toContain(esMessages.Dian.gate.upgradeTitle);
    expect(html).not.toContain(esMessages.Dian.invoices.detail.loading);
  });
});
