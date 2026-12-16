"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import {
  ArrowLeft,
  CalendarClock,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { formatCopFromCents } from "@/lib/scheduling/agenda";
import {
  createStaff,
  deleteService,
  deleteStaff,
  getSchedulingSettings,
  getService,
  listServices,
  listStaff,
  listTimeOff,
  schedulingErrorMessage,
  updateStaff,
} from "@/lib/scheduling/client";
import { validateStaffFields } from "@/lib/scheduling/form-helpers";
import type {
  SchedulingService,
  SchedulingSettings,
  SchedulingStaff,
  SchedulingTimeOff,
} from "@/lib/scheduling/types";
import type { AccountMember } from "@/types";
import { cn } from "@/lib/utils";
import { CalendarConnections } from "./calendar-connections";
import { PoliciesForm } from "./policies-form";
import { ServiceForm } from "./service-form";
import { StaffScheduleEditor } from "./staff-schedule-editor";
import { TimeOffEditor } from "./time-off-editor";

type SettingsTab = "services" | "team" | "policies" | "calendars";

const selectClass =
  "h-9 w-full rounded-lg border border-border bg-background px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary";

async function fetchMembers(): Promise<AccountMember[]> {
  try {
    const res = await fetch("/api/account/members", { cache: "no-store" });
    if (!res.ok) return [];
    const data = (await res.json()) as { members?: AccountMember[] };
    return Array.isArray(data.members) ? data.members : [];
  } catch {
    return [];
  }
}

interface StaffFormDialogProps {
  staffMember: SchedulingStaff | null;
  members: AccountMember[];
  defaultTimezone: string;
  onClose: () => void;
  onSaved: () => void;
}

function StaffFormDialog({
  staffMember,
  members,
  defaultTimezone,
  onClose,
  onSaved,
}: StaffFormDialogProps) {
  const t = useTranslations("Scheduling.settings");
  const [name, setName] = useState(staffMember?.name ?? "");
  const [title, setTitle] = useState(staffMember?.title ?? "");
  const [timezone, setTimezone] = useState(
    staffMember?.timezone ?? defaultTimezone,
  );
  const [userId, setUserId] = useState(staffMember?.user_id ?? "");
  const [active, setActive] = useState(staffMember?.active ?? true);
  const [errors, setErrors] = useState<string[]>([]);
  const [submitError, setSubmitError] = useState("");
  const [saving, setSaving] = useState(false);

  async function handleSubmit() {
    setSubmitError("");
    const validation = validateStaffFields({ name, title, timezone });
    if (!validation.ok) {
      setErrors(
        validation.errors.map((key) => t(`staff.validation.${key}`)),
      );
      return;
    }
    setErrors([]);
    setSaving(true);
    try {
      const payload = {
        name: name.trim(),
        title: title.trim() || null,
        timezone: timezone.trim(),
        user_id: userId || null,
        active,
        sort_order: staffMember?.sort_order ?? 0,
      };
      if (staffMember) {
        await updateStaff(staffMember.id, payload);
      } else {
        await createStaff(payload);
      }
      toast.success(t("saved"));
      onSaved();
      onClose();
    } catch (err) {
      setSubmitError(schedulingErrorMessage(err, t("errorGeneric")));
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next: boolean) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto border-border bg-popover sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {staffMember ? t("edit") : t("staff.add")}
          </DialogTitle>
          <DialogDescription>{t("staff.description")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {errors.length > 0 ? (
            <ul
              role="alert"
              className="space-y-1 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {errors.map((message) => (
                <li key={message}>{message}</li>
              ))}
            </ul>
          ) : null}
          {submitError ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {submitError}
            </div>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="staff-name">{t("staff.nameLabel")}</Label>
            <Input
              id="staff-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t("staff.namePlaceholder")}
              maxLength={120}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="staff-title">{t("staff.titleLabel")}</Label>
            <Input
              id="staff-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={t("staff.titlePlaceholder")}
              maxLength={120}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="staff-timezone">
              {t("staff.timezoneLabel")}
            </Label>
            <Input
              id="staff-timezone"
              value={timezone}
              onChange={(event) => setTimezone(event.target.value)}
              placeholder="America/Bogota"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="staff-user">{t("staff.linkedUserLabel")}</Label>
            <select
              id="staff-user"
              value={userId}
              onChange={(event) => setUserId(event.target.value)}
              className={selectClass}
            >
              <option value="">{t("staff.linkedUserNone")}</option>
              {members.map((member) => (
                <option key={member.user_id} value={member.user_id}>
                  {member.full_name || member.email || member.user_id}
                </option>
              ))}
            </select>
            <p className="text-xs text-muted-foreground">
              {t("staff.linkedUserHint")}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Switch
              checked={active}
              onCheckedChange={setActive}
              aria-label={t("staff.activeLabel")}
            />
            <span className="text-sm text-foreground">
              {t("staff.activeLabel")}
            </span>
          </div>
        </div>

        <DialogFooter className="bg-popover/50">
          <Button variant="outline" onClick={onClose} disabled={saving}>
            {t("cancel")}
          </Button>
          <Button onClick={() => void handleSubmit()} disabled={saving}>
            {saving ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t("saving")}
              </>
            ) : (
              t("save")
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function SchedulingSettingsView() {
  const t = useTranslations("Scheduling.settings");
  const [tab, setTab] = useState<SettingsTab>("services");

  const [settings, setSettings] = useState<SchedulingSettings | null>(null);
  const [services, setServices] = useState<SchedulingService[]>([]);
  const [staff, setStaff] = useState<SchedulingStaff[]>([]);
  const [timeOff, setTimeOff] = useState<SchedulingTimeOff[]>([]);
  const [members, setMembers] = useState<AccountMember[]>([]);
  const [selectedStaffId, setSelectedStaffId] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  const [serviceDialog, setServiceDialog] = useState<
    { service: SchedulingService | null; staffIds: string[] } | null
  >(null);
  const [staffDialog, setStaffDialog] = useState<{
    staffMember: SchedulingStaff | null;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<
    | null
    | { kind: "service" | "staff"; id: string; name: string }
  >(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setLoadFailed(false);
      try {
        const [
          settingsRes,
          servicesRes,
          staffRes,
          timeOffRes,
          membersRes,
        ] = await Promise.all([
          getSchedulingSettings(),
          listServices(),
          listStaff(),
          listTimeOff(),
          fetchMembers(),
        ]);
        if (cancelled) return;
        setSettings(settingsRes);
        setServices(servicesRes);
        setStaff(staffRes);
        setTimeOff(timeOffRes);
        setMembers(membersRes);
        setSelectedStaffId((prev) =>
          prev && staffRes.some((member) => member.id === prev)
            ? prev
            : staffRes[0]?.id ?? "",
        );
      } catch {
        if (!cancelled) setLoadFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadTick]);

  const reload = () => setReloadTick((value) => value + 1);

  const reloadTimeOff = async () => {
    try {
      const rows = await listTimeOff();
      setTimeOff(rows);
    } catch (err) {
      toast.error(schedulingErrorMessage(err, t("errorGeneric")));
    }
  };

  async function openServiceDialog(service: SchedulingService | null) {
    if (!service) {
      setServiceDialog({ service: null, staffIds: [] });
      return;
    }
    try {
      const detail = await getService(service.id);
      setServiceDialog({
        service: detail.service,
        staffIds: detail.staff_ids,
      });
    } catch (err) {
      toast.error(schedulingErrorMessage(err, t("errorGeneric")));
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      if (deleteTarget.kind === "service") {
        await deleteService(deleteTarget.id);
      } else {
        await deleteStaff(deleteTarget.id);
      }
      toast.success(t("deleted"));
      setDeleteTarget(null);
      reload();
    } catch (err) {
      toast.error(schedulingErrorMessage(err, t("errorGeneric")));
    } finally {
      setDeleting(false);
    }
  }

  const selectedStaff =
    staff.find((member) => member.id === selectedStaffId) ?? staff[0] ?? null;
  const timezone = settings?.timezone ?? "America/Bogota";

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <CalendarClock className="h-6 w-6 text-primary" />
            <h1 className="text-2xl font-bold tracking-tight text-foreground">
              {t("title")}
            </h1>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">{t("subtitle")}</p>
        </div>
        <Link
          href="/agenda"
          className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          {t("backToAgenda")}
        </Link>
      </div>

      {loading ? (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl border border-border bg-card px-4 py-8 text-sm text-muted-foreground"
        >
          <Loader2 className="h-4 w-4 animate-spin" />
          {t("loading")}
        </div>
      ) : loadFailed || !settings ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          <span>{t("loadFailed")}</span>
          <Button size="sm" variant="outline" onClick={reload}>
            <RefreshCw className="h-3.5 w-3.5" />
            {t("retry")}
          </Button>
        </div>
      ) : (
        <>
          <div
            role="tablist"
            aria-label={t("title")}
            className="inline-flex flex-wrap gap-1 rounded-lg bg-muted p-1"
          >
            {(
              [
                ["services", t("tabs.services")],
                ["team", t("tabs.team")],
                ["policies", t("tabs.policies")],
                ["calendars", t("tabs.calendars")],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                onClick={() => setTab(key)}
                className={cn(
                  "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                  tab === key
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {label}
              </button>
            ))}
          </div>

          {tab === "services" ? (
            <section className="rounded-xl border border-border bg-card p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-foreground">
                    {t("services.title")}
                  </h2>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t("services.description")}
                  </p>
                </div>
                <Button
                  size="sm"
                  onClick={() => void openServiceDialog(null)}
                >
                  <Plus className="h-3.5 w-3.5" />
                  {t("services.add")}
                </Button>
              </div>

              {services.length === 0 ? (
                <div className="mt-4 flex flex-col items-center rounded-lg border border-dashed border-border bg-muted/30 px-4 py-8 text-center">
                  <h3 className="text-sm font-medium text-foreground">
                    {t("services.emptyTitle")}
                  </h3>
                  <p className="mt-1 max-w-md text-xs text-muted-foreground">
                    {t("services.emptyDescription")}
                  </p>
                  <Button
                    size="sm"
                    className="mt-3"
                    onClick={() => void openServiceDialog(null)}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {t("services.add")}
                  </Button>
                </div>
              ) : (
                <ul className="mt-4 space-y-2">
                  {services.map((service) => {
                    const price = formatCopFromCents(service.price_cents);
                    return (
                      <li
                        key={service.id}
                        className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border p-3"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="text-sm font-medium text-foreground">
                              {service.name}
                            </p>
                            <Badge
                              variant={service.active ? "default" : "outline"}
                            >
                              {service.active
                                ? t("services.activeLabel")
                                : t("services.inactiveLabel")}
                            </Badge>
                          </div>
                          {service.description ? (
                            <p className="text-xs text-muted-foreground">
                              {service.description}
                            </p>
                          ) : null}
                          <p className="text-xs text-muted-foreground">
                            {service.duration_min} min ·{" "}
                            {t("services.bufferBeforeLabel")}:{" "}
                            {service.buffer_before_min} ·{" "}
                            {t("services.bufferAfterLabel")}:{" "}
                            {service.buffer_after_min}
                            {price ? ` · ${price}` : ""}
                          </p>
                          {service.deposit_required ? (
                            <p className="text-xs text-muted-foreground">
                              {t("services.depositSummary", {
                                value:
                                  service.deposit_type === "percent"
                                    ? `${service.deposit_value ?? 0}%`
                                    : (formatCopFromCents(
                                        service.deposit_value,
                                      ) ?? ""),
                              })}
                            </p>
                          ) : null}
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => void openServiceDialog(service)}
                          >
                            {t("edit")}
                          </Button>
                          <Button
                            size="xs"
                            variant="destructive"
                            onClick={() =>
                              setDeleteTarget({
                                kind: "service",
                                id: service.id,
                                name: service.name,
                              })
                            }
                          >
                            <Trash2 className="h-3 w-3" />
                            {t("delete")}
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          ) : null}

          {tab === "team" ? (
            <div className="space-y-4">
              <section className="rounded-xl border border-border bg-card p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-foreground">
                      {t("staff.title")}
                    </h2>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t("staff.description")}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    onClick={() => setStaffDialog({ staffMember: null })}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {t("staff.add")}
                  </Button>
                </div>

                {staff.length === 0 ? (
                  <div className="mt-4 flex flex-col items-center rounded-lg border border-dashed border-border bg-muted/30 px-4 py-8 text-center">
                    <h3 className="text-sm font-medium text-foreground">
                      {t("staff.emptyTitle")}
                    </h3>
                    <p className="mt-1 max-w-md text-xs text-muted-foreground">
                      {t("staff.emptyDescription")}
                    </p>
                    <Button
                      size="sm"
                      className="mt-3"
                      onClick={() => setStaffDialog({ staffMember: null })}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      {t("staff.add")}
                    </Button>
                  </div>
                ) : (
                  <ul className="mt-4 space-y-2">
                    {staff.map((member) => {
                      const isSelected = selectedStaff?.id === member.id;
                      return (
                        <li
                          key={member.id}
                          className={cn(
                            "flex flex-wrap items-start justify-between gap-3 rounded-lg border p-3",
                            isSelected
                              ? "border-primary/40 bg-primary/5"
                              : "border-border",
                          )}
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="text-sm font-medium text-foreground">
                                {member.name}
                              </p>
                              {member.active ? (
                                <Badge variant="default">
                                  {t("staff.activeLabel")}
                                </Badge>
                              ) : (
                                <Badge variant="outline">
                                  {t("staff.inactiveLabel")}
                                </Badge>
                              )}
                            </div>
                            <p className="text-xs text-muted-foreground">
                              {member.title ? `${member.title} · ` : ""}
                              {member.timezone}
                            </p>
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            <Button
                              size="xs"
                              variant={isSelected ? "default" : "outline"}
                              onClick={() => setSelectedStaffId(member.id)}
                            >
                              {t("staff.scheduleButton")}
                            </Button>
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() =>
                                setStaffDialog({ staffMember: member })
                              }
                            >
                              {t("edit")}
                            </Button>
                            <Button
                              size="xs"
                              variant="destructive"
                              onClick={() =>
                                setDeleteTarget({
                                  kind: "staff",
                                  id: member.id,
                                  name: member.name,
                                })
                              }
                            >
                              <Trash2 className="h-3 w-3" />
                              {t("delete")}
                            </Button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              {selectedStaff ? (
                <StaffScheduleEditor
                  key={selectedStaff.id}
                  staffMember={selectedStaff}
                />
              ) : (
                <p className="rounded-lg border border-dashed border-border bg-card px-4 py-6 text-center text-xs text-muted-foreground">
                  {t("schedule.selectStaff")}
                </p>
              )}

              <TimeOffEditor
                staff={staff}
                timeOff={timeOff}
                timezone={timezone}
                onChanged={reloadTimeOff}
              />
            </div>
          ) : null}

          {tab === "policies" ? (
            <PoliciesForm
              key={settings.account_id || "settings"}
              settings={settings}
              onSaved={(updated) => setSettings(updated)}
            />
          ) : null}

          {tab === "calendars" ? <CalendarConnections staff={staff} /> : null}
        </>
      )}

      {serviceDialog ? (
        <ServiceForm
          service={serviceDialog.service}
          staffIds={serviceDialog.staffIds}
          staff={staff}
          onClose={() => setServiceDialog(null)}
          onSaved={reload}
        />
      ) : null}

      {staffDialog ? (
        <StaffFormDialog
          staffMember={staffDialog.staffMember}
          members={members}
          defaultTimezone={timezone}
          onClose={() => setStaffDialog(null)}
          onSaved={reload}
        />
      ) : null}

      {deleteTarget ? (
        <Dialog
          open
          onOpenChange={(next: boolean) => {
            if (!next && !deleting) setDeleteTarget(null);
          }}
        >
          <DialogContent className="border-border bg-popover sm:max-w-sm">
            <DialogHeader>
              <DialogTitle className="text-popover-foreground">
                {t("confirmDeleteTitle", { name: deleteTarget.name })}
              </DialogTitle>
              <DialogDescription>
                {t("confirmDeleteDescription")}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter className="bg-popover/50">
              <Button
                variant="outline"
                onClick={() => setDeleteTarget(null)}
                disabled={deleting}
              >
                {t("cancel")}
              </Button>
              <Button
                variant="destructive"
                onClick={() => void confirmDelete()}
                disabled={deleting}
              >
                {deleting ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    {t("deleting")}
                  </>
                ) : (
                  t("delete")
                )}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}
