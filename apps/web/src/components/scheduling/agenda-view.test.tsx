import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";
import { FeatureFlagsProvider } from "@/components/providers/feature-flags-provider";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

import { AgendaDayGroups } from "./agenda-view";
import AgendaPage from "../../app/(dashboard)/agenda/page";
import SchedulingSettingsPage from "../../app/(dashboard)/settings/scheduling/page";
import type { AppointmentWithNames } from "@/lib/scheduling/client";
import type {
  SchedulingService,
  SchedulingStaff,
} from "@/lib/scheduling/types";

function render(ui: React.ReactNode): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

const service: SchedulingService = {
  id: "srv-1",
  account_id: "acc-1",
  name: "Consulta inicial",
  description: null,
  duration_min: 30,
  buffer_before_min: 0,
  buffer_after_min: 0,
  price_cents: 9000000,
  active: true,
  location_mode: "in_person",
  location_text: null,
  color: null,
  sort_order: 0,
  capacity: 1,
  deposit_required: false,
  deposit_type: "fixed" as const,
  deposit_value: null,
  created_by: null,
};

const staffMember: SchedulingStaff = {
  id: "staff-1",
  account_id: "acc-1",
  user_id: null,
  name: "Dra. Ana",
  title: "Medicina general",
  timezone: "America/Bogota",
  color: null,
  active: true,
  sort_order: 0,
};

function makeAppointment(
  overrides: Partial<AppointmentWithNames> = {},
): AppointmentWithNames {
  return {
    id: "appt-1",
    account_id: "acc-1",
    contact_id: "contact-1",
    conversation_id: null,
    service_id: "srv-1",
    staff_id: "staff-1",
    starts_at: "2026-12-16T15:00:00.000Z",
    ends_at: "2026-12-16T15:30:00.000Z",
    blocked_starts_at: "2026-12-16T15:00:00.000Z",
    blocked_ends_at: "2026-12-16T15:30:00.000Z",
    timezone: "America/Bogota",
    status: "confirmed",
    source: "human",
    notes: null,
    price_cents: 9000000,
    hold_expires_at: null,
    deposit_amount_cents: null,
    deposit_payment_link_id: null,
    deposit_paid_at: null,
    idempotency_key: null,
    reschedule_count: 0,
    cancelled_at: null,
    cancel_reason: null,
    cancelled_by: null,
    external_provider: null,
    external_event_id: null,
    calendar_sync_status: "not_applicable",
    calendar_sync_error: null,
    created_by: null,
    service_name: "Consulta inicial",
    staff_name: "Dra. Ana",
    contact_name: "Sofía Pérez",
    contact_phone: "+573001112233",
    ...overrides,
  };
}

const handlers = {
  onReschedule: vi.fn(),
  onCancel: vi.fn(),
  onComplete: vi.fn(),
  onNoShow: vi.fn(),
};

describe("AgendaDayGroups — copy ES y acciones por estado", () => {
  it("renderiza fecha, hora local, servicio, contacto, estado, origen y zona", () => {
    const html = render(
      <AgendaDayGroups
        appointments={[makeAppointment()]}
        timezone="America/Bogota"
        services={[service]}
        staff={[staffMember]}
        canManage
        {...handlers}
      />,
    );
    expect(html).toContain("diciembre");
    expect(html).toContain("2026");
    expect(html).toContain("10:00");
    expect(html).toContain("Consulta inicial");
    expect(html).toContain("Sofía Pérez");
    expect(html).toContain("Dra. Ana");
    expect(html).toContain(esMessages.Scheduling.statuses.confirmed);
    expect(html).toContain("Origen: Equipo");
    expect(html).toContain("Zona horaria: America/Bogota");
    expect(html).toContain(esMessages.Scheduling.agenda.reschedule);
    expect(html).toContain(esMessages.Scheduling.agenda.complete);
    expect(html).toContain(esMessages.Scheduling.agenda.noShow);
    expect(html).toContain(esMessages.Scheduling.agenda.cancel);
  });

  it("viewer no ve acciones de gestión", () => {
    const html = render(
      <AgendaDayGroups
        appointments={[makeAppointment()]}
        timezone="America/Bogota"
        services={[service]}
        staff={[staffMember]}
        canManage={false}
        {...handlers}
      />,
    );
    expect(html).toContain("Consulta inicial");
    expect(html).not.toContain(esMessages.Scheduling.agenda.reschedule);
    expect(html).not.toContain(esMessages.Scheduling.agenda.cancel);
  });

  it("cita cancelada no ofrece acciones de reagendar/completar", () => {
    const html = render(
      <AgendaDayGroups
        appointments={[makeAppointment({ status: "cancelled" })]}
        timezone="America/Bogota"
        services={[service]}
        staff={[staffMember]}
        canManage
        {...handlers}
      />,
    );
    expect(html).toContain(esMessages.Scheduling.statuses.cancelled);
    expect(html).not.toContain(esMessages.Scheduling.agenda.reschedule);
    expect(html).not.toContain(esMessages.Scheduling.agenda.complete);
  });

  it("sin citas no renderiza nada", () => {
    const html = render(
      <AgendaDayGroups
        appointments={[]}
        timezone="America/Bogota"
        services={[service]}
        staff={[staffMember]}
        canManage
        {...handlers}
      />,
    );
    expect(html).toBe("");
  });
});

describe("gating de páginas (fail-closed antes de resolver módulo)", () => {
  it("/agenda muestra skeleton de carga (no upgrade) y no el contenido", () => {
    const html = render(<AgendaPage />);
    expect(html).toContain('role="status"');
    expect(html).toContain(esMessages.DashboardShell.loading);
    expect(html).not.toContain(esMessages.Scheduling.gate.upgradeTitle);
    expect(html).not.toContain(esMessages.Scheduling.agenda.newAppointment);
    expect(html).not.toContain(esMessages.Scheduling.agenda.subtitle);
  });

  it("/agenda con snapshot denegado muestra upgrade y no el contenido", () => {
    const html = render(
      <FeatureFlagsProvider initialFeatures={{ scheduling: false }}>
        <AgendaPage />
      </FeatureFlagsProvider>,
    );
    expect(html).toContain(esMessages.Scheduling.gate.upgradeTitle);
    expect(html).toContain(esMessages.Scheduling.gate.upgradeCta);
    expect(html).not.toContain(esMessages.Scheduling.agenda.newAppointment);
  });

  it("/settings/scheduling muestra skeleton de carga y no el formulario", () => {
    const html = render(<SchedulingSettingsPage />);
    expect(html).toContain('role="status"');
    expect(html).not.toContain(esMessages.Scheduling.gate.upgradeTitle);
    expect(html).not.toContain(esMessages.Scheduling.settings.subtitle);
    expect(html).not.toContain(esMessages.Scheduling.settings.tabs.services);
  });
});
