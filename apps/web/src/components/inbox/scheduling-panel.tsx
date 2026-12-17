"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { CalendarClock, Loader2, Plus, RefreshCw } from "lucide-react";

import { RequireModule } from "@/components/auth/require-module";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { hasMinRole } from "@/lib/auth/roles";
import {
  getSchedulingSettings,
  listAppointments,
  listServices,
  listStaff,
  type AppointmentWithNames,
} from "@/lib/scheduling/client";
import {
  DEFAULT_SCHEDULING_TIMEZONE,
  type SchedulingService,
  type SchedulingStaff,
} from "@/lib/scheduling/types";
import {
  formatLocalDateTime,
  localDateString,
} from "@/lib/scheduling/time";
import { formatCopFromCents, statusBadgeClass } from "@/lib/scheduling/agenda";
import { contactHandle } from "@/lib/whatsapp/wa-identity";
import type { Contact } from "@/types";
import {
  AppointmentDialog,
  CancelAppointmentDialog,
  RescheduleDialog,
} from "@/components/scheduling/appointment-dialog";

interface SchedulingPanelProps {
  contact: Contact | null;
  conversationId?: string | null;
}

export function SchedulingPanel(props: SchedulingPanelProps) {
  const { accountRole, profileLoading } = useAuth();
  const canUse =
    !profileLoading && accountRole ? hasMinRole(accountRole, "agent") : false;

  if (!props.contact) return null;

  return (
    <RequireModule module="scheduling">
      {canUse ? <SchedulingPanelInner {...props} /> : null}
    </RequireModule>
  );
}

interface UpcomingAppointmentsListProps {
  appointments: AppointmentWithNames[];
  timezone: string;
  services: SchedulingService[];
  staff: SchedulingStaff[];
  onReschedule: (appointment: AppointmentWithNames) => void;
  onCancel: (appointment: AppointmentWithNames) => void;
}

export function UpcomingAppointmentsList({
  appointments,
  timezone,
  services,
  staff,
  onReschedule,
  onCancel,
}: UpcomingAppointmentsListProps) {
  const t = useTranslations("Scheduling");
  const serviceNames = new Map(services.map((service) => [service.id, service.name]));
  const staffNames = new Map(staff.map((member) => [member.id, member.name]));

  if (appointments.length === 0) {
    return (
      <p className="px-1 text-xs text-muted-foreground">{t("panel.empty")}</p>
    );
  }

  return (
    <ul className="space-y-2">
      {appointments.map((appointment) => {
        const tz = appointment.timezone || timezone;
        let timeLabel: string;
        try {
          timeLabel = formatLocalDateTime(new Date(appointment.starts_at), tz);
        } catch {
          timeLabel = appointment.starts_at;
        }
        const serviceName =
          serviceNames.get(appointment.service_id) ??
          appointment.service_name ??
          t("panel.unknownService");
        const staffName =
          staffNames.get(appointment.staff_id) ??
          appointment.staff_name ??
          t("panel.unknownStaff");
        return (
          <li
            key={appointment.id}
            className="rounded-lg bg-muted px-3 py-2 text-xs"
          >
            <div className="flex items-start justify-between gap-2">
              <p className="font-medium text-foreground">{serviceName}</p>
              <Badge
                variant="outline"
                className={statusBadgeClass(appointment.status)}
              >
                {t(`statuses.${appointment.status}`)}
              </Badge>
            </div>
            <p className="mt-1 text-muted-foreground">
              {timeLabel} · {staffName}
            </p>
            <p className="text-[10px] text-muted-foreground">
              {t("panel.timezone", { timezone: tz })}
            </p>
            {appointment.deposit_amount_cents !== null &&
            appointment.deposit_amount_cents !== undefined ? (
              <p className="text-[10px] text-muted-foreground">
                {t("agenda.depositLabel", {
                  amount:
                    formatCopFromCents(appointment.deposit_amount_cents) ?? "",
                })}{" "}
                ·{" "}
                {appointment.deposit_paid_at
                  ? t("agenda.depositPaid")
                  : t("agenda.depositPending")}
              </p>
            ) : null}
            <div className="mt-2 flex flex-wrap gap-1.5">
              {appointment.status === "confirmed" ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => onReschedule(appointment)}
                >
                  {t("panel.reschedule")}
                </Button>
              ) : null}
              <Button
                size="xs"
                variant="destructive"
                onClick={() => onCancel(appointment)}
              >
                {t("panel.cancel")}
              </Button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function SchedulingPanelInner({
  contact,
  conversationId = null,
}: SchedulingPanelProps) {
  const t = useTranslations("Scheduling");
  const contactId = contact?.id ?? "";

  const [appointments, setAppointments] = useState<AppointmentWithNames[]>([]);
  const [services, setServices] = useState<SchedulingService[]>([]);
  const [staff, setStaff] = useState<SchedulingStaff[]>([]);
  const [timezone, setTimezone] = useState(DEFAULT_SCHEDULING_TIMEZONE);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [dialog, setDialog] = useState<
    | null
    | { type: "create" }
    | { type: "reschedule"; appointment: AppointmentWithNames }
    | { type: "cancel"; appointment: AppointmentWithNames }
  >(null);

  useEffect(() => {
    if (!contactId) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      setFailed(false);
      try {
        const [rows, serviceRows, staffRows, settings] = await Promise.all([
          listAppointments({
            contactId,
            from: new Date().toISOString(),
            statuses: ["held", "pending_payment", "confirmed"],
            limit: 10,
          }),
          listServices({ activeOnly: true }),
          listStaff({ activeOnly: true }),
          getSchedulingSettings(),
        ]);
        if (cancelled) return;
        setAppointments(rows);
        setServices(serviceRows);
        setStaff(staffRows);
        setTimezone(settings.timezone || DEFAULT_SCHEDULING_TIMEZONE);
      } catch {
        if (!cancelled) setFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [contactId, refreshTick]);

  if (!contact) return null;

  const refresh = () => setRefreshTick((value) => value + 1);
  const today = localDateString(new Date(), timezone);
  const fixedContact = {
    id: contact.id,
    name: contact.name ?? null,
    phone: contact.phone || contactHandle(contact),
  };

  return (
    <>
      <div className="my-4 border-t border-border" />
      <section aria-label={t("panel.title")}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 px-1 text-xs font-medium uppercase tracking-wider text-muted-foreground">
            <CalendarClock className="h-3 w-3" />
            {t("panel.title")}
          </div>
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs"
            onClick={() => setDialog({ type: "create" })}
            disabled={loading || failed}
          >
            <Plus className="h-3 w-3" />
            {t("panel.open")}
          </Button>
        </div>

        <div className="mt-2">
          {loading ? (
            <div
              role="status"
              className="flex items-center gap-2 px-1 py-2 text-xs text-muted-foreground"
            >
              <Loader2 className="h-3 w-3 animate-spin" />
              {t("panel.loading")}
            </div>
          ) : failed ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              <span>{t("panel.loadFailed")}</span>
              <Button
                size="xs"
                variant="outline"
                onClick={refresh}
              >
                <RefreshCw className="h-3 w-3" />
                {t("panel.retry")}
              </Button>
            </div>
          ) : (
            <UpcomingAppointmentsList
              appointments={appointments}
              timezone={timezone}
              services={services}
              staff={staff}
              onReschedule={(appointment) =>
                setDialog({ type: "reschedule", appointment })
              }
              onCancel={(appointment) =>
                setDialog({ type: "cancel", appointment })
              }
            />
          )}
        </div>
      </section>

      {dialog?.type === "create" ? (
        <AppointmentDialog
          fixedContact={fixedContact}
          conversationId={conversationId}
          services={services}
          staff={staff}
          timezone={timezone}
          defaultDate={today}
          onClose={() => setDialog(null)}
          onCreated={refresh}
        />
      ) : null}

      {dialog?.type === "reschedule" ? (
        <RescheduleDialog
          appointment={dialog.appointment}
          services={services}
          staff={staff}
          timezone={timezone}
          onClose={() => setDialog(null)}
          onDone={refresh}
        />
      ) : null}

      {dialog?.type === "cancel" ? (
        <CancelAppointmentDialog
          appointment={dialog.appointment}
          timezone={timezone}
          onClose={() => setDialog(null)}
          onDone={refresh}
        />
      ) : null}
    </>
  );
}
