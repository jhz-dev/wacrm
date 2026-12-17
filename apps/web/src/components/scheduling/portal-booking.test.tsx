import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";

import esMessages from "../../../messages/es.json";
import enMessages from "../../../messages/en.json";
import ptMessages from "../../../messages/pt.json";
import koMessages from "../../../messages/ko.json";
import type { PortalAppointmentSummary, Slot } from "@/lib/scheduling/types";

import {
  PortalBooking,
  PortalBookingView,
  type PortalBookingViewProps,
} from "./portal-booking";
import SchedulingPortalPage from "../../app/b/[token]/page";
import { metadata as portalLayoutMetadata } from "../../app/b/layout";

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

const SUMMARY: PortalAppointmentSummary = {
  id: "22222222-2222-4222-8222-222222222222",
  status: "confirmed",
  starts_at: "2026-12-19T14:00:00.000Z",
  ends_at: "2026-12-19T15:00:00.000Z",
  start_local: "2026-12-19 09:00",
  timezone: "America/Bogota",
  business_name: "Clínica Bella",
  service_name: "Corte de cabello",
  service_description: "Con lavado",
  staff_name: "Ana Gómez",
  staff_title: "Estilista",
  location_mode: "in_person",
  location_text: "Calle 10 #20-30",
  price_cents: 5_000_000,
  deposit_amount_cents: null,
  deposit_paid: false,
  policy_text: "Cancela con 2 horas de anticipación.",
  can_cancel: true,
  can_reschedule: true,
  cancellation_window_hours: 2,
  reschedule_window_hours: 2,
};

const SLOTS: Slot[] = [
  {
    starts_at: "2026-12-20T14:00:00.000Z",
    ends_at: "2026-12-20T14:45:00.000Z",
    start_local: "2026-12-20 09:00",
    local_date: "2026-12-20",
    local_time: "09:00",
    timezone: "America/Bogota",
    staff_id: "55555555-5555-4555-8555-555555555555",
    staff_name: "Ana Gómez",
  },
];

function view(overrides: Partial<PortalBookingViewProps> = {}) {
  return (
    <PortalBookingView
      summary={SUMMARY}
      loadState="ready"
      {...overrides}
    />
  );
}

describe("PortalBookingView — estados y acciones", () => {
  it("renders loading and error states with friendly localized copy", () => {
    const loading = render(
      <PortalBookingView summary={null} loadState="loading" />,
    );
    expect(loading).toContain("Cargando tu cita");
    expect(loading).toContain("Chatteo");

    const invalid = render(
      <PortalBookingView summary={null} loadState="error" errorKind="invalid" />,
    );
    expect(invalid).toContain("Este enlace no es válido");

    const expired = render(
      <PortalBookingView summary={null} loadState="error" errorKind="expired" />,
    );
    expect(expired).toContain("Este enlace venció");

    const unavailable = render(
      <PortalBookingView
        summary={null}
        loadState="error"
        errorKind="unavailable"
      />,
    );
    expect(unavailable).toContain("Portal no disponible");
  });

  it("renders appointment details, status, policy and action buttons", () => {
    const html = render(view());
    expect(html).toContain("Clínica Bella");
    expect(html).toContain("Corte de cabello");
    expect(html).toContain("Ana Gómez");
    expect(html).toContain("2026-12-19 09:00");
    expect(html).toContain("America/Bogota");
    expect(html).toContain("Calle 10 #20-30");
    expect(html).toContain("Confirmada");
    expect(html).toContain("Cancela con 2 horas de anticipación.");
    expect(html).toContain("Reagendar");
    expect(html).toContain("Cancelar cita");
  });

  it("hides actions for cancelled appointments and shows policy blocked notice", () => {
    const cancelled = render(
      view({ summary: { ...SUMMARY, status: "cancelled" } }),
    );
    expect(cancelled).toContain("Cancelada");
    expect(cancelled).not.toContain("Reagendar");

    const blocked = render(
      view({
        summary: { ...SUMMARY, can_cancel: false, can_reschedule: false },
      }),
    );
    expect(blocked).toContain("La política de cancelación ya no permite cambios");
    expect(blocked).not.toContain("Reagendar");
  });

  it("renders reschedule panel with slots, selection and confirmation", () => {
    const html = render(
      view({
        mode: "reschedule",
        slots: SLOTS,
        selectedSlot: SLOTS[0],
      }),
    );
    expect(html).toContain("Elegí un nuevo horario");
    expect(html).toContain("2026-12-20 09:00");
    expect(html).toContain("Confirmar reagendamiento");
    expect(html).toContain("Tu cita pasará a 2026-12-20 09:00 con Ana Gómez.");
    expect(html).toContain("Confirmar nuevo horario");
    expect(html).toContain("Volver");

    const empty = render(view({ mode: "reschedule", slots: [] }));
    expect(empty).toContain("No hay horarios disponibles en los próximos 14 días");
  });

  it("renders cancel confirmation with reason field", () => {
    const html = render(
      view({ mode: "cancel", cancelReason: "Me enfermé" }),
    );
    expect(html).toContain("¿Cancelar la cita?");
    expect(html).toContain("Esta acción no se puede deshacer");
    expect(html).toContain("Motivo de cancelación (opcional)");
    expect(html).toContain("Me enfermé");
    expect(html).toContain("Sí, cancelar la cita");
  });

  it("shows pending payment copy and deposit amount for pending_payment appointments", () => {
    const html = render(
      view({
        summary: {
          ...SUMMARY,
          status: "pending_payment",
          deposit_amount_cents: 2_000_000,
          deposit_paid: false,
          can_reschedule: false,
          can_cancel: true,
        },
      }),
    );
    expect(html).toContain(esMessages.Scheduling.portal.pendingPaymentTitle);
    expect(html).toContain("20.000");
    expect(html).toContain(esMessages.Scheduling.portal.depositPending);
    expect(html).not.toContain(esMessages.Scheduling.portal.reschedule);
  });

  it("renders success banners and action errors", () => {
    const ok = render(view({ successKey: "successRescheduled" }));
    expect(ok).toContain("Tu cita fue reagendada");
    const err = render(view({ actionError: "El horario ya se ocupó." }));
    expect(err).toContain("El horario ya se ocupó.");
    expect(err).toContain('role="alert"');
  });

  it("renders in all 4 locale catalogues", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["es", esMessages],
      ["en", enMessages],
      ["pt", ptMessages],
      ["ko", koMessages],
    ];
    for (const [locale, messages] of cases) {
      const html = render(view(), messages, locale);
      expect(html, locale).toContain("Corte de cabello");
      expect(html).toContain("Chatteo");
    }
    const en = render(
      <PortalBookingView summary={null} loadState="error" errorKind="expired" />,
      enMessages,
      "en",
    );
    expect(en).toContain("This link has expired");
  });
});

describe("Portal page SSR", () => {
  it("renders the loading shell and sets noindex/no-referrer metadata", async () => {
    const page = await SchedulingPortalPage({
      params: Promise.resolve({ token: "abc.def" }),
    });
    const html = render(
      <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
        {page}
      </NextIntlClientProvider>,
    );
    expect(html).toContain("<main");
    expect(html).toContain("Cargando tu cita");

    // PortalBooking entry itself renders the loading state on SSR.
    expect(render(<PortalBooking token="abc.def" />)).toContain(
      "Cargando tu cita",
    );
    expect(portalLayoutMetadata.robots).toEqual({ index: false, follow: false });
    expect(portalLayoutMetadata.referrer).toBe("no-referrer");
  });
});
