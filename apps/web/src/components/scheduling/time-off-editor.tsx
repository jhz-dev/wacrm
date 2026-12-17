"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  createTimeOff,
  deleteTimeOff,
  schedulingErrorMessage,
} from "@/lib/scheduling/client";
import {
  validateTimeOffFields,
  type TimeOffFormFields,
} from "@/lib/scheduling/form-helpers";
import { formatLocalDateTime } from "@/lib/scheduling/time";
import type {
  SchedulingStaff,
  SchedulingTimeOff,
} from "@/lib/scheduling/types";

const selectClass =
  "h-9 w-full rounded-lg border border-border bg-background px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary";

interface TimeOffEditorProps {
  staff: SchedulingStaff[];
  timeOff: SchedulingTimeOff[];
  timezone: string;
  onChanged: () => void | Promise<void>;
}

export function TimeOffEditor({
  staff,
  timeOff,
  timezone,
  onChanged,
}: TimeOffEditorProps) {
  const t = useTranslations("Scheduling.settings");
  const [fields, setFields] = useState<TimeOffFormFields>({
    staffId: staff[0]?.id ?? "",
    kind: "block",
    startsLocal: "",
    endsLocal: "",
    reason: "",
  });
  const [errors, setErrors] = useState<string[]>([]);
  const [submitError, setSubmitError] = useState("");
  const [adding, setAdding] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const staffNames = new Map(staff.map((member) => [member.id, member.name]));

  const update = <K extends keyof TimeOffFormFields>(
    key: K,
    value: TimeOffFormFields[K],
  ) => setFields((prev) => ({ ...prev, [key]: value }));

  async function handleAdd() {
    setSubmitError("");
    const validation = validateTimeOffFields(fields, timezone);
    if (!validation.ok) {
      setErrors(
        validation.errors.map((key) => t(`timeOff.validation.${key}`)),
      );
      return;
    }
    setErrors([]);
    setAdding(true);
    try {
      await createTimeOff({
        staff_id: fields.staffId,
        kind: fields.kind,
        starts_at: validation.startsAt,
        ends_at: validation.endsAt,
        reason: fields.reason.trim() || null,
      });
      setFields((prev) => ({
        ...prev,
        startsLocal: "",
        endsLocal: "",
        reason: "",
      }));
      toast.success(t("saved"));
      await onChanged();
    } catch (err) {
      setSubmitError(schedulingErrorMessage(err, t("errorGeneric")));
    } finally {
      setAdding(false);
    }
  }

  async function handleDelete(id: string) {
    setDeletingId(id);
    try {
      await deleteTimeOff(id);
      toast.success(t("timeOff.deleted"));
      await onChanged();
    } catch (err) {
      toast.error(schedulingErrorMessage(err, t("timeOff.deleteFailed")));
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <h3 className="text-sm font-semibold text-foreground">
        {t("timeOff.title")}
      </h3>
      <p className="mt-1 text-xs text-muted-foreground">
        {t("timeOff.description")}
      </p>
      <p className="text-xs text-muted-foreground">
        {t("timeOff.timezoneNote", { timezone })}
      </p>

      <div className="mt-4 space-y-2">
        {timeOff.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            {t("timeOff.empty")}
          </p>
        ) : (
          <ul className="space-y-2">
            {timeOff.map((entry) => {
              let range: string;
              try {
                range = `${formatLocalDateTime(
                  new Date(entry.starts_at),
                  timezone,
                )} → ${formatLocalDateTime(
                  new Date(entry.ends_at),
                  timezone,
                )}`;
              } catch {
                range = `${entry.starts_at} → ${entry.ends_at}`;
              }
              return (
                <li
                  key={entry.id}
                  className="flex flex-wrap items-start justify-between gap-2 rounded-lg bg-muted px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <p className="font-medium text-foreground">
                      {staffNames.get(entry.staff_id) ?? entry.staff_id} ·{" "}
                      {entry.kind === "block"
                        ? t("timeOff.kindBlock")
                        : t("timeOff.kindExtra")}
                    </p>
                    <p className="text-muted-foreground">{range}</p>
                    {entry.reason ? (
                      <p className="text-muted-foreground">{entry.reason}</p>
                    ) : null}
                  </div>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`${t("timeOff.delete")} — ${
                      staffNames.get(entry.staff_id) ?? ""
                    }`}
                    title={t("timeOff.delete")}
                    disabled={deletingId === entry.id}
                    onClick={() => void handleDelete(entry.id)}
                  >
                    {deletingId === entry.id ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="h-3.5 w-3.5" />
                    )}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="mt-4 space-y-3 rounded-lg border border-border p-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="timeoff-staff">{t("timeOff.staffLabel")}</Label>
            <select
              id="timeoff-staff"
              value={fields.staffId}
              onChange={(event) => update("staffId", event.target.value)}
              className={selectClass}
            >
              {staff.length === 0 ? (
                <option value="">—</option>
              ) : null}
              {staff.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.name}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="timeoff-kind">{t("timeOff.kindLabel")}</Label>
            <select
              id="timeoff-kind"
              value={fields.kind}
              onChange={(event) =>
                update("kind", event.target.value as "block" | "extra")
              }
              className={selectClass}
            >
              <option value="block">{t("timeOff.kindBlock")}</option>
              <option value="extra">{t("timeOff.kindExtra")}</option>
            </select>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="timeoff-start">{t("timeOff.startsLabel")}</Label>
            <Input
              id="timeoff-start"
              type="datetime-local"
              value={fields.startsLocal}
              onChange={(event) => update("startsLocal", event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="timeoff-end">{t("timeOff.endsLabel")}</Label>
            <Input
              id="timeoff-end"
              type="datetime-local"
              value={fields.endsLocal}
              onChange={(event) => update("endsLocal", event.target.value)}
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="timeoff-reason">{t("timeOff.reasonLabel")}</Label>
          <Input
            id="timeoff-reason"
            value={fields.reason}
            onChange={(event) => update("reason", event.target.value)}
            placeholder={t("timeOff.reasonPlaceholder")}
            maxLength={200}
          />
        </div>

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

        <div className="flex justify-end">
          <Button
            onClick={() => void handleAdd()}
            disabled={adding || staff.length === 0}
          >
            {adding ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t("timeOff.adding")}
              </>
            ) : (
              <>
                <Plus className="h-3.5 w-3.5" />
                {t("timeOff.add")}
              </>
            )}
          </Button>
        </div>
      </div>
    </section>
  );
}
