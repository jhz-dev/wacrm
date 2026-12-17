"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { format } from "date-fns";
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Plus,
  RefreshCw,
  Settings,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/hooks/use-auth";
import { hasMinRole } from "@/lib/auth/roles";
import { getDateLocale } from "@/i18n/date-locale";
import {
  formatCopFromCents,
  getAgendaRange,
  getAgendaRangeInstants,
  groupAppointmentsByDate,
  localDateToDate,
  moveAgendaDate,
  statusBadgeClass,
  todayInTimeZone,
  type AgendaViewMode,
} from "@/lib/scheduling/agenda";
import {
  listAppointments,
  listServices,
  listStaff,
  getSchedulingSettings,
  type AppointmentWithNames,
} from "@/lib/scheduling/client";
import {
  DEFAULT_SCHEDULING_TIMEZONE,
  type AppointmentStatus,
  type SchedulingService,
  type SchedulingStaff,
} from "@/lib/scheduling/types";
import { localTimeString } from "@/lib/scheduling/time";
import { cn } from "@/lib/utils";
import {
  AppointmentActionDialog,
  AppointmentDialog,
  CancelAppointmentDialog,
  RescheduleDialog,
} from "./appointment-dialog";

interface AgendaDayGroupsProps {
  appointments: AppointmentWithNames[];
  timezone: string;
  services: SchedulingService[];
  staff: SchedulingStaff[];
  canManage: boolean;
  onReschedule: (appointment: AppointmentWithNames) => void;
  onCancel: (appointment: AppointmentWithNames) => void;
  onComplete: (appointment: AppointmentWithNames) => void;
  onNoShow: (appointment: AppointmentWithNames) => void;
}

export function AgendaDayGroups({
  appointments,
  timezone,
  services,
  staff,
  canManage,
  onReschedule,
  onCancel,
  onComplete,
  onNoShow,
}: AgendaDayGroupsProps) {
  const t = useTranslations("Scheduling");
  const dateLocale = getDateLocale(useLocale());
  const groups = groupAppointmentsByDate(appointments, timezone);
  const serviceNames = new Map(services.map((service) => [service.id, service.name]));
  const staffNames = new Map(staff.map((member) => [member.id, member.name]));

  if (groups.length === 0) return null;

  return (
    <div className="space-y-6">
      {groups.map((group) => {
        const dateObj = localDateToDate(group.date);
        const heading = dateObj
          ? format(dateObj, "PPPP", { locale: dateLocale })
          : group.date;
        return (
          <section key={group.date} aria-label={heading}>
            <h2 className="mb-2 text-sm font-semibold capitalize text-foreground">
              {heading}
            </h2>
            <ul className="space-y-2">
              {group.items.map((appointment) => {
                const appointmentTimezone =
                  appointment.timezone || timezone;
                const starts = new Date(appointment.starts_at);
                let timeLabel = appointment.starts_at;
                try {
                  timeLabel = localTimeString(starts, appointmentTimezone);
                } catch {
                  timeLabel = appointment.starts_at;
                }
                const serviceName =
                  serviceNames.get(appointment.service_id) ??
                  appointment.service_name ??
                  t("agenda.unknownService");
                const staffName =
                  staffNames.get(appointment.staff_id) ??
                  appointment.staff_name ??
                  t("agenda.unknownStaff");
                const contactName =
                  appointment.contact_name?.trim() ||
                  appointment.contact_phone ||
                  t("agenda.unknownContact");
                return (
                  <li
                    key={appointment.id}
                    className="rounded-xl border border-border bg-card p-3 text-card-foreground"
                  >
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                      <div className="flex min-w-20 flex-col">
                        <span className="text-base font-semibold text-foreground">
                          {timeLabel}
                        </span>
                        <span className="text-[11px] text-muted-foreground">
                          {appointmentTimezone}
                        </span>
                      </div>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-sm font-medium text-foreground">
                            {serviceName}
                          </p>
                          <Badge
                            variant="outline"
                            className={statusBadgeClass(appointment.status)}
                          >
                            {t(`statuses.${appointment.status}`)}
                          </Badge>
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {contactName} · {staffName}
                        </p>
                        <p className="text-[11px] text-muted-foreground">
                          {t("agenda.source", {
                            source: t(`sources.${appointment.source}`),
                          })}{" "}
                          ·{" "}
                          {t("agenda.timezone", {
                            timezone: appointmentTimezone,
                          })}
                        </p>
                        {appointment.deposit_amount_cents !== null &&
                        appointment.deposit_amount_cents !== undefined ? (
                          <p className="text-[11px] text-muted-foreground">
                            {t("agenda.depositLabel", {
                              amount:
                                formatCopFromCents(
                                  appointment.deposit_amount_cents,
                                ) ?? "",
                            })}{" "}
                            ·{" "}
                            {appointment.deposit_paid_at
                              ? t("agenda.depositPaid")
                              : t("agenda.depositPending")}
                          </p>
                        ) : null}
                      </div>
                      {canManage ? (
                        <div
                          role="group"
                          aria-label={t("agenda.actionsFor", {
                            contact: contactName,
                          })}
                          className="flex flex-wrap gap-1.5"
                        >
                          {appointment.status === "confirmed" ? (
                            <>
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() => onReschedule(appointment)}
                              >
                                {t("agenda.reschedule")}
                              </Button>
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() => onComplete(appointment)}
                              >
                                {t("agenda.complete")}
                              </Button>
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() => onNoShow(appointment)}
                              >
                                {t("agenda.noShow")}
                              </Button>
                            </>
                          ) : null}
                          {appointment.status === "confirmed" ||
                          appointment.status === "held" ||
                          appointment.status === "pending_payment" ? (
                            <Button
                              size="xs"
                              variant="destructive"
                              onClick={() => onCancel(appointment)}
                            >
                              {t("agenda.cancel")}
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

export function AgendaView() {
  const t = useTranslations("Scheduling");
  const dateLocale = getDateLocale(useLocale());
  const { accountRole, profileLoading } = useAuth();
  const canManage =
    !profileLoading && accountRole ? hasMinRole(accountRole, "agent") : false;
  const canConfigure =
    !profileLoading && accountRole ? hasMinRole(accountRole, "admin") : false;

  const [timezone, setTimezone] = useState(DEFAULT_SCHEDULING_TIMEZONE);
  const [selectedDate, setSelectedDate] = useState(() =>
    todayInTimeZone(DEFAULT_SCHEDULING_TIMEZONE),
  );
  const [viewMode, setViewMode] = useState<AgendaViewMode>("day");
  const [staffFilter, setStaffFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState<"all" | AppointmentStatus>(
    "all",
  );

  const [services, setServices] = useState<SchedulingService[]>([]);
  const [staff, setStaff] = useState<SchedulingStaff[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState(false);
  const [catalogNonce, setCatalogNonce] = useState(0);

  const [appointments, setAppointments] = useState<AppointmentWithNames[]>([]);
  const [appointmentsLoading, setAppointmentsLoading] = useState(true);
  const [appointmentsError, setAppointmentsError] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);

  const [createOpen, setCreateOpen] = useState(false);
  const [rescheduleTarget, setRescheduleTarget] =
    useState<AppointmentWithNames | null>(null);
  const [cancelTarget, setCancelTarget] =
    useState<AppointmentWithNames | null>(null);
  const [actionTarget, setActionTarget] = useState<{
    appointment: AppointmentWithNames;
    kind: "complete" | "no_show";
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setCatalogLoading(true);
      setCatalogError(false);
      try {
        const [settings, serviceRows, staffRows] = await Promise.all([
          getSchedulingSettings(),
          listServices(),
          listStaff(),
        ]);
        if (cancelled) return;
        setTimezone(settings.timezone || DEFAULT_SCHEDULING_TIMEZONE);
        setServices(serviceRows);
        setStaff(staffRows);
      } catch {
        if (!cancelled) setCatalogError(true);
      } finally {
        if (!cancelled) setCatalogLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [catalogNonce]);

  useEffect(() => {
    const range = getAgendaRangeInstants(selectedDate, viewMode, timezone);
    if (!range) return;
    let cancelled = false;
    (async () => {
      setAppointmentsLoading(true);
      setAppointmentsError(false);
      try {
        const rows = await listAppointments({
          from: range.from,
          to: range.to,
          staffId: staffFilter === "all" ? undefined : staffFilter,
          statuses: statusFilter === "all" ? undefined : [statusFilter],
          limit: 200,
        });
        if (cancelled) return;
        setAppointments(rows);
      } catch {
        if (cancelled) return;
        setAppointments([]);
        setAppointmentsError(true);
      } finally {
        if (!cancelled) setAppointmentsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    selectedDate,
    viewMode,
    staffFilter,
    statusFilter,
    timezone,
    refreshTick,
  ]);

  const refreshAppointments = () => setRefreshTick((value) => value + 1);

  const range = getAgendaRange(selectedDate, viewMode);
  const startDateObj = localDateToDate(range.startDate);
  const endDateObj = localDateToDate(range.endDate);
  const rangeLabel =
    viewMode === "day" && startDateObj
      ? format(startDateObj, "PPPP", { locale: dateLocale })
      : startDateObj && endDateObj
        ? `${format(startDateObj, "PP", { locale: dateLocale })} – ${format(
            endDateObj,
            "PPPP",
            { locale: dateLocale },
          )}`
        : selectedDate;

  const activeServices = services.filter((service) => service.active);
  const activeStaff = staff.filter((member) => member.active);
  const needsSetup =
    !catalogLoading && !catalogError
      ? activeServices.length === 0 || activeStaff.length === 0
      : false;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <CalendarDays className="h-6 w-6 text-primary" />
            <h1 className="text-2xl font-bold tracking-tight text-foreground">
              {t("agenda.title")}
            </h1>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("agenda.subtitle")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canConfigure ? (
            <Link
              href="/settings/scheduling"
              className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
            >
              <Settings className="h-3.5 w-3.5" />
              {t("agenda.settingsLink")}
            </Link>
          ) : null}
          <span
            title={!canManage ? t("agenda.readOnly") : undefined}
            className={cn("inline-flex", !canManage && "cursor-not-allowed")}
          >
            <Button
              size="sm"
              onClick={() => setCreateOpen(true)}
              disabled={!canManage || catalogLoading || needsSetup}
            >
              <Plus className="h-3.5 w-3.5" />
              {t("agenda.newAppointment")}
            </Button>
          </span>
        </div>
      </div>

      {catalogError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          <span>{t("agenda.loadFailed")}</span>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setCatalogNonce((value) => value + 1)}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t("agenda.retry")}
          </Button>
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3">
            <div className="flex flex-wrap items-center gap-2">
              <div
                role="group"
                aria-label={t("agenda.title")}
                className="inline-flex rounded-lg bg-muted p-0.5"
              >
                {(["day", "week"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={viewMode === mode}
                    onClick={() => setViewMode(mode)}
                    className={cn(
                      "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                      viewMode === mode
                        ? "bg-background text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {mode === "day" ? t("agenda.viewDay") : t("agenda.viewWeek")}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1">
                <Button
                  size="icon-sm"
                  variant="outline"
                  aria-label={t("agenda.previous")}
                  onClick={() =>
                    setSelectedDate((date) =>
                      moveAgendaDate(date, viewMode, -1),
                    )
                  }
                >
                  <ChevronLeft className="h-4 w-4" />
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    setSelectedDate(todayInTimeZone(timezone))
                  }
                >
                  {t("agenda.today")}
                </Button>
                <Button
                  size="icon-sm"
                  variant="outline"
                  aria-label={t("agenda.next")}
                  onClick={() =>
                    setSelectedDate((date) =>
                      moveAgendaDate(date, viewMode, 1),
                    )
                  }
                >
                  <ChevronRight className="h-4 w-4" />
                </Button>
              </div>

              <Input
                type="date"
                aria-label={t("appointment.dateLabel")}
                value={selectedDate}
                onChange={(event) => {
                  if (event.target.value) setSelectedDate(event.target.value);
                }}
                className="h-8 w-auto"
              />
              <span className="text-sm font-medium capitalize text-foreground">
                {rangeLabel}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                {t("agenda.staffFilter")}
                <select
                  value={staffFilter}
                  onChange={(event) => setStaffFilter(event.target.value)}
                  className="h-8 rounded-lg border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
                >
                  <option value="all">{t("agenda.allStaff")}</option>
                  {staff.map((member) => (
                    <option key={member.id} value={member.id}>
                      {member.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                {t("agenda.statusFilter")}
                <select
                  value={statusFilter}
                  onChange={(event) =>
                    setStatusFilter(
                      event.target.value as "all" | AppointmentStatus,
                    )
                  }
                  className="h-8 rounded-lg border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
                >
                  <option value="all">{t("agenda.allStatuses")}</option>
                  {(
                    [
                      "confirmed",
                      "held",
                      "pending_payment",
                      "completed",
                      "cancelled",
                      "no_show",
                      "expired",
                    ] as const
                  ).map((status) => (
                    <option key={status} value={status}>
                      {t(`statuses.${status}`)}
                    </option>
                  ))}
                </select>
              </label>
              <span className="text-[11px] text-muted-foreground">
                {t("appointment.timezoneLabel", { timezone })}
              </span>
            </div>
          </div>

          {catalogLoading ? (
            <div
              role="status"
              className="flex items-center gap-2 rounded-xl border border-border bg-card px-4 py-8 text-sm text-muted-foreground"
            >
              <Loader2 className="h-4 w-4 animate-spin" />
              {t("agenda.loading")}
            </div>
          ) : needsSetup ? (
            <div className="flex flex-col items-center rounded-xl border border-dashed border-border bg-card px-6 py-12 text-center">
              <CalendarDays className="h-10 w-10 text-muted-foreground" />
              <h2 className="mt-3 text-lg font-medium text-foreground">
                {t("agenda.emptyNoCatalogTitle")}
              </h2>
              <p className="mt-1 max-w-md text-sm text-muted-foreground">
                {t("agenda.emptyNoCatalogDescription")}
              </p>
              <Link
                href="/settings/scheduling"
                className={cn(buttonVariants({ variant: "default" }), "mt-4")}
              >
                {t("agenda.emptyNoCatalogCta")}
              </Link>
            </div>
          ) : appointmentsError ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
            >
              <span>{t("agenda.loadFailed")}</span>
              <Button
                size="sm"
                variant="outline"
                onClick={refreshAppointments}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {t("agenda.retry")}
              </Button>
            </div>
          ) : appointmentsLoading ? (
            <div
              role="status"
              className="flex items-center gap-2 rounded-xl border border-border bg-card px-4 py-8 text-sm text-muted-foreground"
            >
              <Loader2 className="h-4 w-4 animate-spin" />
              {t("agenda.loading")}
            </div>
          ) : appointments.length === 0 ? (
            <div className="flex flex-col items-center rounded-xl border border-dashed border-border bg-card px-6 py-12 text-center">
              <CalendarDays className="h-10 w-10 text-muted-foreground" />
              <h2 className="mt-3 text-lg font-medium text-foreground">
                {t("agenda.emptyTitle")}
              </h2>
              <p className="mt-1 max-w-md text-sm text-muted-foreground">
                {t("agenda.emptyDescription")}
              </p>
              <Button
                className="mt-4"
                disabled={!canManage}
                title={!canManage ? t("agenda.readOnly") : undefined}
                onClick={() => setCreateOpen(true)}
              >
                <Plus className="h-4 w-4" />
                {t("agenda.newAppointment")}
              </Button>
            </div>
          ) : (
            <AgendaDayGroups
              appointments={appointments}
              timezone={timezone}
              services={services}
              staff={staff}
              canManage={canManage}
              onReschedule={setRescheduleTarget}
              onCancel={setCancelTarget}
              onComplete={(appointment) =>
                setActionTarget({ appointment, kind: "complete" })
              }
              onNoShow={(appointment) =>
                setActionTarget({ appointment, kind: "no_show" })
              }
            />
          )}
        </>
      )}

      {createOpen ? (
        <AppointmentDialog
          services={services}
          staff={staff}
          timezone={timezone}
          defaultDate={selectedDate}
          onClose={() => setCreateOpen(false)}
          onCreated={refreshAppointments}
        />
      ) : null}

      {rescheduleTarget ? (
        <RescheduleDialog
          appointment={rescheduleTarget}
          services={services}
          staff={staff}
          timezone={timezone}
          onClose={() => setRescheduleTarget(null)}
          onDone={refreshAppointments}
        />
      ) : null}

      {cancelTarget ? (
        <CancelAppointmentDialog
          appointment={cancelTarget}
          timezone={timezone}
          onClose={() => setCancelTarget(null)}
          onDone={refreshAppointments}
        />
      ) : null}

      {actionTarget ? (
        <AppointmentActionDialog
          appointment={actionTarget.appointment}
          kind={actionTarget.kind}
          onClose={() => setActionTarget(null)}
          onDone={refreshAppointments}
        />
      ) : null}
    </div>
  );
}
