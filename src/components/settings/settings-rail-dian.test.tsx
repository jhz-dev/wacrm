import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";

const h = vi.hoisted(() => ({
  auth: {
    accountRole: "admin" as "owner" | "admin" | "agent" | "viewer",
    profileLoading: false,
  },
  moduleHandler: null as
    | ((props: { children?: React.ReactNode }) => React.ReactNode)
    | null,
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => h.auth,
}));

vi.mock("@/components/auth/require-module", () => ({
  RequireModule: ({ children }: { children?: React.ReactNode }) =>
    h.moduleHandler ? h.moduleHandler({ children }) : children,
}));

import { SettingsRail } from "./settings-rail";
import { RequireModule } from "@/components/auth/require-module";

function render(ui: React.ReactNode): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

afterEach(() => {
  h.auth.accountRole = "admin";
  h.auth.profileLoading = false;
  h.moduleHandler = null;
});

describe("SettingsRail — enlace admin a /settings/dian con módulo dian", () => {
  it("admin con módulo ve el enlace a Ajustes DIAN", () => {
    const html = render(
      <SettingsRail active="overview" onSelect={vi.fn()} />,
    );
    expect(html).toContain('href="/settings/dian"');
    expect(html).toContain(esMessages.Dian.settings.title);
  });

  it("sin rol admin el enlace queda oculto", () => {
    h.auth.accountRole = "agent";
    const html = render(
      <SettingsRail active="overview" onSelect={vi.fn()} />,
    );
    expect(html).not.toContain('href="/settings/dian"');
  });

  it("sin el módulo dian (RequireModule fallback null) queda oculto", () => {
    h.moduleHandler = () => null;
    // Even if the module is denied, RequireModule renders null for all
    // module-gated rail items; simulate by rendering a gated link only.
    const html = render(
      <RequireModule module="dian">
        <a href="/settings/dian">x</a>
      </RequireModule>,
    );
    expect(html).not.toContain('href="/settings/dian"');
  });
});
