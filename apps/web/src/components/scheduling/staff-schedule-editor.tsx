"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, Plus, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  listRules,
  replaceRules,
  schedulingErrorMessage,
} from "@/lib/scheduling/client";
import { validateRuleRows } from "@/lib/scheduling/form-helpers";
import type {
  SchedulingAvailabilityRule,
  SchedulingStaff,
} from "@/lib/scheduling/types";

interface RuleRow {
  key: string;
  weekday: number;
  start_local: string;
  end_local: string;
  valid_from: string | null;
  valid_to: string | null;
}

const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

function newKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `row-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function toRow(rule: SchedulingAvailabilityRule): RuleRow {
  return {
    key: rule.id || newKey(),
    weekday: rule.weekday,
    start_local: rule.start_local.slice(0, 5),
    end_local: rule.end_local.slice(0, 5),
    valid_from: rule.valid_from,
    valid_to: rule.valid_to,
  };
}

interface StaffScheduleEditorProps {
  staffMember: SchedulingStaff;
}

export function StaffScheduleEditor({ staffMember }: StaffScheduleEditorProps) {
  const t = useTranslations("Scheduling.settings");
  const [rows, setRows] = useState<RuleRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [validationErrors, setValidationErrors] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setLoadFailed(false);
      try {
        const rules = await listRules(staffMember.id);
        if (!cancelled) setRows(rules.map(toRow));
      } catch {
        if (!cancelled) setLoadFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [staffMember.id, nonce]);

  const addInterval = (weekday: number) => {
    setRows((prev) => [
      ...prev,
      {
        key: newKey(),
        weekday,
        start_local: "09:00",
        end_local: "17:00",
        valid_from: null,
        valid_to: null,
      },
    ]);
  };

  const removeInterval = (key: string) => {
    setRows((prev) => prev.filter((row) => row.key !== key));
  };

  const updateRow = (
    key: string,
    field: "start_local" | "end_local",
    value: string,
  ) => {
    setRows((prev) =>
      prev.map((row) => (row.key === key ? { ...row, [field]: value } : row)),
    );
  };

  async function handleSave() {
    setSaveError("");
    const validation = validateRuleRows(rows);
    if (!validation.ok) {
      setValidationErrors(
        validation.errors.map((key) => t(`schedule.validation.${key}`)),
      );
      return;
    }
    setValidationErrors([]);
    setSaving(true);
    try {
      const saved = await replaceRules(
        staffMember.id,
        rows.map((row) => ({
          staff_id: staffMember.id,
          weekday: row.weekday,
          start_local: row.start_local,
          end_local: row.end_local,
          valid_from: row.valid_from,
          valid_to: row.valid_to,
        })),
      );
      setRows(saved.map(toRow));
      toast.success(t("schedule.saved"));
    } catch (err) {
      setSaveError(schedulingErrorMessage(err, t("schedule.errorGeneric")));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-foreground">
            {t("schedule.title")}
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("schedule.description", { staff: staffMember.name })}
          </p>
          <p className="text-xs text-muted-foreground">
            {t("schedule.timezoneNote", { timezone: staffMember.timezone })}
          </p>
        </div>
      </div>

      {loading ? (
        <div
          role="status"
          className="mt-4 flex items-center gap-2 text-xs text-muted-foreground"
        >
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {t("schedule.loading")}
        </div>
      ) : loadFailed ? (
        <div
          role="alert"
          className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <span>{t("schedule.loadFailed")}</span>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setNonce((value) => value + 1)}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t("schedule.retry")}
          </Button>
        </div>
      ) : (
        <>
          {rows.length === 0 ? (
            <p className="mt-3 rounded-lg border border-dashed border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              {t("schedule.emptyHint")}
            </p>
          ) : null}

          <div className="mt-4 space-y-2">
            {WEEKDAY_ORDER.map((weekday) => {
              const dayRows = rows.filter((row) => row.weekday === weekday);
              const dayLabel = t(`schedule.weekdays.${weekday}`);
              return (
                <div
                  key={weekday}
                  className="rounded-lg border border-border p-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      {dayLabel}
                    </span>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => addInterval(weekday)}
                      aria-label={`${t("schedule.addInterval")} — ${dayLabel}`}
                    >
                      <Plus className="h-3 w-3" />
                      {t("schedule.addInterval")}
                    </Button>
                  </div>
                  {dayRows.length > 0 ? (
                    <div className="mt-2 space-y-2">
                      {dayRows.map((row) => (
                        <div
                          key={row.key}
                          className="flex flex-wrap items-end gap-2"
                        >
                          <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                            {t("schedule.startLabel")}
                            <input
                              type="time"
                              value={row.start_local}
                              aria-label={`${dayLabel} ${t("schedule.startLabel")}`}
                              onChange={(event) =>
                                updateRow(row.key, "start_local", event.target.value)
                              }
                              className="h-8 rounded-lg border border-border bg-background px-2 text-sm text-foreground outline-none focus:border-primary"
                            />
                          </label>
                          <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                            {t("schedule.endLabel")}
                            <input
                              type="time"
                              value={row.end_local}
                              aria-label={`${dayLabel} ${t("schedule.endLabel")}`}
                              onChange={(event) =>
                                updateRow(row.key, "end_local", event.target.value)
                              }
                              className="h-8 rounded-lg border border-border bg-background px-2 text-sm text-foreground outline-none focus:border-primary"
                            />
                          </label>
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            onClick={() => removeInterval(row.key)}
                            aria-label={`${t("schedule.removeInterval")} — ${dayLabel}`}
                            title={t("schedule.removeInterval")}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>

          {validationErrors.length > 0 ? (
            <ul
              role="alert"
              className="mt-3 space-y-1 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {validationErrors.map((message) => (
                <li key={message}>{message}</li>
              ))}
            </ul>
          ) : null}
          {saveError ? (
            <div
              role="alert"
              className="mt-3 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {saveError}
            </div>
          ) : null}

          <div className="mt-4 flex justify-end">
            <Button onClick={() => void handleSave()} disabled={saving}>
              {saving ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {t("schedule.saving")}
                </>
              ) : (
                t("schedule.save")
              )}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
