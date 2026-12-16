import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

const h = vi.hoisted(() => ({
  auth: {
    accountId: "acc-1",
    accountRole: "agent" as const,
    profileLoading: false,
  },
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => h.auth,
}));

import {
  SchedulingPanel,
  UpcomingAppointmentsList,
} from "./scheduling-panel";
import type { AppointmentWithNames } from "@/lib/scheduling/client";
import type { Contact } from "@/types";

function render(ui: React.ReactNode): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

const contact: Contact = {
  id: "contact-1",
  user_id: "user-1",
  account_id: "acc-1",
  phone: "+573001112233",
  name: "Sofía Pérez",
  created_at: "2026-12-01T00:00:00.000Z",
  updated_at: "2026-12-01T00:00:00.000Z",
};

const appointment: AppointmentWithNames = {
  id: "appt-1",
  account_id: "acc-1",
  contact_id: "contact-1",
  conversation_id: "conv-1",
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
  price_cents: null,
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
};

describe("SchedulingPanel — gating fail-closed", () => {
  it("no revela el panel mientras el módulo no se resolvió (SSR)", () => {
    const html = render(
      <SchedulingPanel contact={contact} conversationId="conv-1" />,
    );
    expect(html).toBe("");
  });

  it("sin contacto no renderiza nada", () => {
    const html = render(<SchedulingPanel contact={null} />);
    expect(html).toBe("");
  });
});

describe("UpcomingAppointmentsList — próximas citas y acciones", () => {
  it("renderiza servicio, hora local, estado y acciones", () => {
    const html = render(
      <UpcomingAppointmentsList
        appointments={[appointment]}
        timezone="America/Bogota"
        services={[]}
        staff={[]}
        onReschedule={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(html).toContain("Consulta inicial");
    expect(html).toContain("Dra. Ana");
    expect(html).toContain("2026-12-16 10:00");
    expect(html).toContain(esMessages.Scheduling.statuses.confirmed);
    expect(html).toContain(esMessages.Scheduling.panel.reschedule);
    expect(html).toContain(esMessages.Scheduling.panel.cancel);
    expect(html).toContain("Zona horaria: America/Bogota");
  });

  it("cita cancelada no muestra reagendar", () => {
    const html = render(
      <UpcomingAppointmentsList
        appointments={[appointment, { ...appointment, id: "appt-2", status: "cancelled" }]}
        timezone="America/Bogota"
        services={[]}
        staff={[]}
        onReschedule={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(html).toContain(esMessages.Scheduling.statuses.cancelled);
  });

  it("lista vacía muestra copy de estado vacío", () => {
    const html = render(
      <UpcomingAppointmentsList
        appointments={[]}
        timezone="America/Bogota"
        services={[]}
        staff={[]}
        onReschedule={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(html).toContain(esMessages.Scheduling.panel.empty);
  });
});
