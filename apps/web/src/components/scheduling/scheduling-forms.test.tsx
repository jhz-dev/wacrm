import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  DialogContent: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogHeader: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogTitle: ({ children }: { children?: React.ReactNode }) => (
    <h2>{children}</h2>
  ),
  DialogDescription: ({ children }: { children?: React.ReactNode }) => (
    <p>{children}</p>
  ),
  DialogFooter: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

const h = vi.hoisted(() => ({
  auth: {
    accountId: "acc-1",
    accountRole: "admin" as const,
    profileLoading: false,
  },
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => h.auth,
}));

import { PoliciesForm } from "./policies-form";
import { ServiceForm } from "./service-form";
import { StaffScheduleEditor } from "./staff-schedule-editor";
import { TimeOffEditor } from "./time-off-editor";
import { SchedulingSettingsView } from "./scheduling-settings-view";
import { SchedulingAdminFallback } from "./scheduling-gate";
import type {
  SchedulingService,
  SchedulingSettings,
  SchedulingStaff,
  SchedulingTimeOff,
} from "@/lib/scheduling/types";

function render(ui: React.ReactNode): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

const settings: SchedulingSettings = {
  account_id: "acc-1",
  timezone: "America/Bogota",
  slot_interval_min: 15,
  min_notice_min: 60,
  max_future_days: 60,
  hold_ttl_min: 10,
  deposit_hold_minutes: 30,
  reminders_enabled: true,
  reminder_offsets_min: [1440, 120],
  reminder_template_name: null,
  reminder_template_language: null,
  cancellation_window_hours: 2,
  reschedule_window_hours: 2,
  cancellation_policy_text: null,
  portal_enabled: true,
  auto_confirm: true,
};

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

const timeOff: SchedulingTimeOff = {
  id: "to-1",
  account_id: "acc-1",
  staff_id: "staff-1",
  kind: "block",
  starts_at: "2026-12-20T14:00:00.000Z",
  ends_at: "2026-12-20T18:00:00.000Z",
  reason: "Vacaciones",
};

describe("PoliciesForm — copy ES y valores iniciales", () => {
  it("renderiza campos de políticas con timezone y offsets actuales", () => {
    const html = render(
      <PoliciesForm settings={settings} onSaved={vi.fn()} />,
    );
    expect(html).toContain(esMessages.Scheduling.settings.policies.title);
    expect(html).toContain("America/Bogota");
    expect(html).toContain(esMessages.Scheduling.settings.policies.offsetsPreview.replace("{offsets}", "1440, 120"));
    expect(html).toContain(esMessages.Scheduling.settings.policies.save);
    expect(html).toContain(esMessages.Scheduling.settings.policies.depositHoldLabel);
    expect(html).toContain(esMessages.Scheduling.settings.policies.depositHoldHint);
    expect(html).not.toContain("Scheduling.settings.");
  });
});

describe("ServiceForm — depósito", () => {
  const service: SchedulingService = {
    id: "svc-1",
    account_id: "acc-1",
    name: "Consulta",
    description: null,
    duration_min: 30,
    buffer_before_min: 0,
    buffer_after_min: 0,
    price_cents: 5_000_000,
    active: true,
    location_mode: "in_person",
    location_text: null,
    color: null,
    sort_order: 0,
    capacity: 1,
    deposit_required: true,
    deposit_type: "percent",
    deposit_value: 20,
    created_by: null,
  };

  it("renderiza los campos de abono y valores actuales", () => {
    const html = render(
      <ServiceForm
        service={service}
        staffIds={[]}
        staff={[]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(html).toContain(
      esMessages.Scheduling.settings.services.depositRequiredLabel,
    );
    expect(html).toContain(
      esMessages.Scheduling.settings.services.depositTypeLabel,
    );
    expect(html).toContain(
      esMessages.Scheduling.settings.services.depositValuePercentLabel,
    );
    expect(html).toContain('value="20"');
  });
});

describe("StaffScheduleEditor y TimeOffEditor — estados iniciales", () => {
  it("schedule editor muestra loading en SSR", () => {
    const html = render(<StaffScheduleEditor staffMember={staffMember} />);
    expect(html).toContain(esMessages.Scheduling.settings.schedule.title);
    expect(html).toContain(esMessages.Scheduling.settings.schedule.loading);
    expect(html).toContain("Dra. Ana");
  });

  it("time-off editor lista bloqueos y formulario en español", () => {
    const html = render(
      <TimeOffEditor
        staff={[staffMember]}
        timeOff={[timeOff]}
        timezone="America/Bogota"
        onChanged={vi.fn()}
      />,
    );
    expect(html).toContain(esMessages.Scheduling.settings.timeOff.title);
    expect(html).toContain("Dra. Ana");
    expect(html).toContain(esMessages.Scheduling.settings.timeOff.kindBlock);
    expect(html).toContain("Vacaciones");
    expect(html).toContain(esMessages.Scheduling.settings.timeOff.add);
  });

  it("time-off editor muestra vacío cuando no hay registros", () => {
    const html = render(
      <TimeOffEditor
        staff={[staffMember]}
        timeOff={[]}
        timezone="America/Bogota"
        onChanged={vi.fn()}
      />,
    );
    expect(html).toContain(esMessages.Scheduling.settings.timeOff.empty);
  });
});

describe("SchedulingSettingsView y fallback admin", () => {
  it("muestra estado de carga en SSR con copy ES", () => {
    const html = render(<SchedulingSettingsView />);
    expect(html).toContain(esMessages.Scheduling.settings.title);
    expect(html).toContain(esMessages.Scheduling.settings.loading);
  });

  it("fallback admin explica que solo admins configuran", () => {
    const html = render(<SchedulingAdminFallback />);
    expect(html).toContain(
      esMessages.Scheduling.gate.adminOnlyTitle,
    );
    expect(html).toContain(
      esMessages.Scheduling.gate.adminOnlyDescription,
    );
  });
});
