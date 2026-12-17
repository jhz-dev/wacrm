import React from "react";
import { describe, expect, it, vi } from "vitest";

import enMessages from "../../../messages/en.json";
import esMessages from "../../../messages/es.json";
import koMessages from "../../../messages/ko.json";
import ptMessages from "../../../messages/pt.json";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

import { DianSettingsForm, DianSettingsView } from "./dian-settings-view";
import { ContactProfileForm } from "./contact-profile-form";
import {
  buttonIsDisabled,
  configFixture,
  profileFixture,
  renderWithIntl,
} from "./dian-test-fixtures.test-helper";

describe("DianSettingsForm — estado, enmascarado y botones por estado", () => {
  it("muestra estado/ambiente, pasos y credenciales enmascaradas sin precargar secretos", () => {
    const html = renderWithIntl(
      <DianSettingsForm config={configFixture()} onSaved={vi.fn()} />,
    );
    expect(html).toContain(esMessages.Dian.settings.title);
    expect(html).toContain(esMessages.Dian.configStatus.validated);
    expect(html).toContain(esMessages.Dian.environments.test);
    expect(html).toContain(esMessages.Dian.settings.secretStored);
    expect(html).toContain(esMessages.Dian.settings.secretNotSet);
    expect(html).toContain(esMessages.Dian.settings.certificate.hasCertificate);
    expect(html).toContain("2027-01-01");
    expect(html).not.toContain("provider_token_enc");
    expect(html).not.toContain("certificate_enc");
    const tokenTag = html.slice(
      html.indexOf('id="dian-provider-token"') - 60,
      html.indexOf('id="dian-provider-token"') + 260,
    );
    expect(tokenTag).not.toContain("value=");
  });

  it("en borrador deshabilita prueba de conexión y marcar lista", () => {
    const html = renderWithIntl(
      <DianSettingsForm
        config={configFixture({
          status: "draft",
          providerVerifiedAt: null,
          hasCertificate: false,
        })}
        onSaved={vi.fn()}
      />,
    );
    expect(
      buttonIsDisabled(html, esMessages.Dian.settings.buttons.testConnection),
    ).toBe(true);
    expect(
      buttonIsDisabled(html, esMessages.Dian.settings.buttons.markReady),
    ).toBe(true);
    expect(html).toContain(esMessages.Dian.settings.buttons.suspend);
  });

  it("en validada (test) permite probar conexión pero no marcar lista", () => {
    const html = renderWithIntl(
      <DianSettingsForm config={configFixture()} onSaved={vi.fn()} />,
    );
    expect(
      buttonIsDisabled(html, esMessages.Dian.settings.buttons.testConnection),
    ).toBe(false);
    expect(
      buttonIsDisabled(html, esMessages.Dian.settings.buttons.markReady),
    ).toBe(true);
    expect(html).toContain(esMessages.Dian.settings.ready.blockedEnv);
  });

  it("en validada prod verificada habilita marcar lista y bloquea si verificación falta", () => {
    const readyHtml = renderWithIntl(
      <DianSettingsForm
        config={configFixture({ environment: "prod" })}
        onSaved={vi.fn()}
      />,
    );
    expect(
      buttonIsDisabled(readyHtml, esMessages.Dian.settings.buttons.markReady),
    ).toBe(false);

    const notVerified = renderWithIntl(
      <DianSettingsForm
        config={configFixture({ environment: "prod", providerVerifiedAt: null })}
        onSaved={vi.fn()}
      />,
    );
    expect(
      buttonIsDisabled(notVerified, esMessages.Dian.settings.buttons.markReady),
    ).toBe(true);
    expect(notVerified).toContain(
      esMessages.Dian.settings.ready.blockedVerification,
    );
  });

  it("en lista deshabilita marcar lista; en suspendida oculta suspender y muestra motivo", () => {
    const readyHtml = renderWithIntl(
      <DianSettingsForm
        config={configFixture({ status: "ready", environment: "prod" })}
        onSaved={vi.fn()}
      />,
    );
    expect(
      buttonIsDisabled(readyHtml, esMessages.Dian.settings.buttons.markReady),
    ).toBe(true);
    expect(readyHtml).toContain(esMessages.Dian.configStatus.ready);

    const suspended = renderWithIntl(
      <DianSettingsForm
        config={configFixture({
          status: "suspended",
          suspendedReason: "Certificado vencido",
        })}
        onSaved={vi.fn()}
      />,
    );
    expect(suspended).toContain("Certificado vencido");
    expect(suspended).not.toContain(
      `>${esMessages.Dian.settings.buttons.suspend}<`,
    );
    expect(
      buttonIsDisabled(suspended, esMessages.Dian.settings.buttons.testConnection),
    ).toBe(true);
  });

  it("con config nula renderiza formulario vacío en borrador sin errores", () => {
    const html = renderWithIntl(
      <DianSettingsForm config={null} onSaved={vi.fn()} />,
    );
    expect(html).toContain(esMessages.Dian.configStatus.draft);
    expect(html).toContain(esMessages.Dian.settings.fields.legalName);
  });

  it.each([
    ["en", enMessages],
    ["pt", ptMessages],
    ["ko", koMessages],
  ] as const)("renderiza en %s sin claves crudas", (locale, messages) => {
    const html = renderWithIntl(
      <DianSettingsForm config={configFixture()} onSaved={vi.fn()} />,
      messages,
      locale,
    );
    expect(html).toContain(
      (messages as typeof esMessages).Dian.settings.title,
    );
    expect(html).not.toContain("Dian.settings.");
  });
});

describe("DianSettingsView y ContactProfileForm", () => {
  it("muestra estado de carga inicial", () => {
    const html = renderWithIntl(<DianSettingsView />);
    expect(html).toContain(esMessages.Dian.settings.title);
    expect(html).toContain(esMessages.Dian.settings.loading);
  });

  it("perfil fiscal: editable con guardar; solo lectura en viewer", () => {
    const editable = renderWithIntl(
      <ContactProfileForm
        contactId="contact-1"
        profile={null}
        canWrite
        onSaved={vi.fn()}
      />,
    );
    expect(editable).toContain(esMessages.Dian.contactProfile.noProfile);
    expect(editable).toContain(esMessages.Dian.contactProfile.save);
    expect(editable).toContain(esMessages.Dian.contactProfile.fields.docNumber);

    const existing = renderWithIntl(
      <ContactProfileForm
        contactId="contact-1"
        profile={profileFixture()}
        canWrite
        onSaved={vi.fn()}
      />,
    );
    expect(existing).toContain("800123456");
    expect(existing).toContain(esMessages.Dian.contactProfile.fields.address);

    const readOnly = renderWithIntl(
      <ContactProfileForm
        contactId="contact-1"
        profile={profileFixture()}
        canWrite={false}
        onSaved={vi.fn()}
      />,
    );
    expect(readOnly).not.toContain(esMessages.Dian.contactProfile.save);
    expect(readOnly).toContain("disabled");
  });
});
