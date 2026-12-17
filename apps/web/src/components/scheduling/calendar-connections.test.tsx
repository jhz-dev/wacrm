import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";
import type {
  CalendarIntegrationSafe,
  CalendarStatusResponse,
  SchedulingStaff,
} from "@/lib/scheduling/types";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

import {
  CalendarConnections,
  CalendarConnectionsPanel,
} from "./calendar-connections";

function render(ui: React.ReactNode): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

const staffMember: SchedulingStaff = {
  id: "staff-1",
  account_id: "acc-1",
  user_id: null,
  name: "Dra. Ana",
  title: null,
  timezone: "America/Bogota",
  color: null,
  active: true,
  sort_order: 0,
};

const baseIntegration: CalendarIntegrationSafe = {
  id: "int-1",
  account_id: "acc-1",
  staff_id: "staff-1",
  provider: "google",
  provider_account_email: "ana@example.com",
  calendar_id: "primary",
  token_expires_at: null,
  scopes: [],
  status: "connected",
  watch_expires_at: null,
  last_synced_at: "2026-12-15T12:00:00.000Z",
  last_error: null,
  connected_by: "user-1",
};

function status(
  overrides: Partial<CalendarStatusResponse> = {},
): CalendarStatusResponse {
  return {
    enabled: true,
    configured: true,
    integrations: [baseIntegration],
    ...overrides,
  };
}

describe("CalendarConnectionsPanel — estados", () => {
  it("muestra aviso cuando el flag está apagado y oculta conectar", () => {
    const html = render(
      <CalendarConnectionsPanel
        status={status({ enabled: false })}
        staff={[staffMember]}
      />,
    );
    expect(html).toContain(esMessages.Scheduling.settings.calendars.disabledTitle);
    expect(html).toContain(
      esMessages.Scheduling.settings.calendars.disabledDescription,
    );
    expect(html).not.toContain("/api/scheduling/calendar/google/connect");
  });

  it("muestra aviso si faltan credenciales OAuth", () => {
    const html = render(
      <CalendarConnectionsPanel
        status={status({ configured: false, integrations: [] })}
        staff={[staffMember]}
      />,
    );
    expect(html).toContain(
      esMessages.Scheduling.settings.calendars.notConfigured,
    );
    expect(html).not.toContain("/api/scheduling/calendar/google/connect");
  });

  it("pide agregar profesionales cuando no hay staff", () => {
    const html = render(
      <CalendarConnectionsPanel status={status()} staff={[]} />,
    );
    expect(html).toContain(esMessages.Scheduling.settings.calendars.noStaff);
  });

  it("lista estado connected con cuenta, última sincronización y desconectar", () => {
    const html = render(
      <CalendarConnectionsPanel
        status={status()}
        staff={[staffMember]}
        onDisconnect={vi.fn()}
      />,
    );
    const c = esMessages.Scheduling.settings.calendars;
    expect(html).toContain("Dra. Ana");
    expect(html).toContain(c.statusConnected);
    expect(html).toContain("ana@example.com");
    expect(html).toContain("2026-12-15 12:00 UTC");
    expect(html).toContain(c.disconnect);
    expect(html).not.toContain("/api/scheduling/calendar/google/connect");
  });

  it("muestra warning y reconectar para needs_reauth", () => {
    const html = render(
      <CalendarConnectionsPanel
        status={status({
          integrations: [
            {
              ...baseIntegration,
              status: "needs_reauth",
              last_error: "needs_reauth",
            },
          ],
        })}
        staff={[staffMember]}
        onDisconnect={vi.fn()}
      />,
    );
    const c = esMessages.Scheduling.settings.calendars;
    expect(html).toContain(c.statusNeedsReauth);
    expect(html).toContain(c.needsReauthWarning);
    expect(html).toContain(c.lastError);
    expect(html).toContain("needs_reauth");
    expect(html).toContain(c.reconnect);
    expect(html).toContain(
      "/api/scheduling/calendar/google/connect?staff_id=staff-1",
    );
  });

  it("muestra vacío y conectar por profesional cuando no hay integraciones", () => {
    const html = render(
      <CalendarConnectionsPanel
        status={status({ integrations: [] })}
        staff={[staffMember]}
      />,
    );
    const c = esMessages.Scheduling.settings.calendars;
    expect(html).toContain(c.noIntegrations);
    expect(html).toContain(c.connect);
    expect(html).toContain(
      "/api/scheduling/calendar/google/connect?staff_id=staff-1",
    );
    expect(html).not.toContain(c.disconnect);
  });
});

describe("CalendarConnections — SSR loading", () => {
  it("muestra estado de carga con copy ES", () => {
    const html = render(<CalendarConnections staff={[staffMember]} />);
    expect(html).toContain(esMessages.Scheduling.settings.calendars.loading);
  });
});
