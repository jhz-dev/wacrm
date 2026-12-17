import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";

const h = vi.hoisted(() => ({
  grants: { scheduling: true, parser: false } as Record<string, boolean>,
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard",
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    profile: {
      id: "user-1",
      full_name: "Ana Pérez",
      email: "ana@example.com",
      avatar_url: null,
      role: "agent",
      beta_features: [],
      account_id: "acc-1",
      account_role: "agent",
    },
    profileLoading: false,
    account: { id: "acc-1", name: "Chatteo", default_currency: "COP" },
    accountRole: "agent",
    signOut: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-total-unread", () => ({
  useTotalUnread: () => 0,
}));

vi.mock("@/hooks/use-unread-notifications", () => ({
  useUnreadNotifications: () => 0,
}));

vi.mock("@/hooks/use-module-grant", () => ({
  useModuleGrant: (module: string) => h.grants[module] === true,
}));

import { Sidebar } from "./sidebar";
import { getPageTitleKey } from "./header";

function render(ui: React.ReactNode): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

describe("Sidebar — link Facturación DIAN con gating fail-closed", () => {
  it("oculta Facturación DIAN sin grant del módulo dian", () => {
    h.grants = { scheduling: true, parser: true, dian: false };
    const html = render(<Sidebar />);
    expect(html).not.toContain('href="/facturacion"');
    expect(html).not.toContain(esMessages.Sidebar.invoicesDian);
    expect(html).toContain('href="/documentos"');
  });

  it("muestra Facturación DIAN cuando el módulo dian está contratado", () => {
    h.grants = { scheduling: true, parser: false, dian: true };
    const html = render(<Sidebar />);
    expect(html).toContain('href="/facturacion"');
    expect(html).toContain(esMessages.Sidebar.invoicesDian);
    expect(html).not.toContain('href="/documentos"');
  });
});

describe("Header — título de /facturacion", () => {
  it("mapea /facturacion y su detalle a invoicesDian", () => {
    expect(getPageTitleKey("/facturacion")).toBe("invoicesDian");
    expect(getPageTitleKey("/facturacion/inv-1")).toBe("invoicesDian");
    expect(esMessages.Header.invoicesDian).toBe(esMessages.Sidebar.invoicesDian);
  });
});

describe("Sidebar — link Documentos con gating fail-closed", () => {
  it("oculta Documentos sin grant del módulo parser y mantiene el resto del nav", () => {
    h.grants = { scheduling: true, parser: false };
    const html = render(<Sidebar />);
    expect(html).not.toContain('href="/documentos"');
    expect(html).not.toContain(esMessages.Sidebar.documents);
    expect(html).toContain('href="/agenda"');
    expect(html).toContain('href="/settings"');
  });

  it("muestra Documentos cuando el módulo parser está contratado", () => {
    h.grants = { scheduling: true, parser: true };
    const html = render(<Sidebar />);
    expect(html).toContain('href="/documentos"');
    expect(html).toContain(esMessages.Sidebar.documents);
    expect(html).toContain('href="/settings"');
  });

  it("oculta ambos módulos cuando no hay grants", () => {
    h.grants = { scheduling: false, parser: false };
    const html = render(<Sidebar />);
    expect(html).not.toContain('href="/agenda"');
    expect(html).not.toContain('href="/documentos"');
    expect(html).toContain('href="/inbox"');
    expect(html).toContain('href="/settings"');
  });
});

describe("Header — título de /documentos", () => {
  it("mapea /documentos y su detalle a documents", () => {
    expect(getPageTitleKey("/documentos")).toBe("documents");
    expect(getPageTitleKey("/documentos/doc-1")).toBe("documents");
    expect(esMessages.Header.documents).toBe(esMessages.Sidebar.documents);
  });
});
