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

import { FeatureFlagsProvider } from "@/components/providers/feature-flags-provider";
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

describe("Sidebar — link Pagos con gating feature+flag+collections", () => {
  function renderWithFlags(
    flags: { payments_receipt_review_enabled: boolean },
    features: Record<string, boolean>,
  ) {
    return render(
      <FeatureFlagsProvider initialFlags={flags} initialFeatures={features}>
        <Sidebar />
      </FeatureFlagsProvider>,
    );
  }

  it("shows Pagos only when collections module + receipt feature + flag are on", () => {
    h.grants = { scheduling: true, parser: true, dian: false, collections: true };
    const on = renderWithFlags(
      { payments_receipt_review_enabled: true },
      { "payments.receipt_review": true },
    );
    expect(on).toContain('href="/pagos"');
    expect(on).toContain(esMessages.Sidebar.payments);
  });

  it("hides Pagos when the module, feature or flag is off", () => {
    h.grants = { scheduling: true, parser: true, dian: false, collections: false };
    const noModule = renderWithFlags(
      { payments_receipt_review_enabled: true },
      { "payments.receipt_review": true },
    );
    expect(noModule).not.toContain('href="/pagos"');

    h.grants = { scheduling: true, parser: true, dian: false, collections: true };
    const noFlag = renderWithFlags(
      { payments_receipt_review_enabled: false },
      { "payments.receipt_review": true },
    );
    expect(noFlag).not.toContain('href="/pagos"');

    const noFeature = renderWithFlags(
      { payments_receipt_review_enabled: true },
      { "payments.receipt_review": false },
    );
    expect(noFeature).not.toContain('href="/pagos"');
  });
});

describe("Header — título de /pagos", () => {
  it("mapea /pagos a payments", () => {
    expect(getPageTitleKey("/pagos")).toBe("payments");
    expect(esMessages.Header.payments).toBe(esMessages.Sidebar.payments);
  });
});

describe("Sidebar — link Difusiones con gating por módulo broadcasts", () => {
  it("oculta Difusiones sin grant del módulo broadcasts", () => {
    h.grants = { scheduling: true, parser: true, broadcasts: false };
    const html = render(<Sidebar />);
    expect(html).not.toContain('href="/broadcasts"');
    expect(html).not.toContain(esMessages.Sidebar.broadcasts);
  });

  it("muestra Difusiones cuando el módulo broadcasts está contratado", () => {
    h.grants = { scheduling: true, parser: true, broadcasts: true };
    const html = render(<Sidebar />);
    expect(html).toContain('href="/broadcasts"');
    expect(html).toContain(esMessages.Sidebar.broadcasts);
  });
});
