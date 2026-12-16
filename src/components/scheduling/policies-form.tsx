"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  parseReminderOffsets,
  validatePolicyFields,
  type PolicyFormFields,
} from "@/lib/scheduling/form-helpers";
import {
  schedulingErrorMessage,
  updateSchedulingSettings,
} from "@/lib/scheduling/client";
import type { SchedulingSettings } from "@/lib/scheduling/types";

interface PoliciesFormProps {
  settings: SchedulingSettings;
  onSaved: (settings: SchedulingSettings) => void;
}

export function PoliciesForm({ settings, onSaved }: PoliciesFormProps) {
  const t = useTranslations("Scheduling.settings");
  const [fields, setFields] = useState<PolicyFormFields>({
    timezone: settings.timezone,
    slotIntervalMin: String(settings.slot_interval_min),
    minNoticeMin: String(settings.min_notice_min),
    maxFutureDays: String(settings.max_future_days),
    holdTtlMin: String(settings.hold_ttl_min),
    depositHoldMin: String(settings.deposit_hold_minutes),
    reminderOffsets: settings.reminder_offsets_min.join(", "),
    reminderTemplateName: settings.reminder_template_name ?? "",
    reminderTemplateLanguage: settings.reminder_template_language ?? "",
    cancellationWindowHours: String(settings.cancellation_window_hours),
    rescheduleWindowHours: String(settings.reschedule_window_hours),
    cancellationPolicyText: settings.cancellation_policy_text ?? "",
  });
  const [remindersEnabled, setRemindersEnabled] = useState(
    settings.reminders_enabled,
  );
  const [portalEnabled, setPortalEnabled] = useState(settings.portal_enabled);
  const [autoConfirm, setAutoConfirm] = useState(settings.auto_confirm);
  const [errors, setErrors] = useState<string[]>([]);
  const [submitError, setSubmitError] = useState("");
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  const update = <K extends keyof PolicyFormFields>(
    key: K,
    value: PolicyFormFields[K],
  ) => {
    setSaved(false);
    setFields((prev) => ({ ...prev, [key]: value }));
  };

  const parsedOffsets = parseReminderOffsets(fields.reminderOffsets);

  async function handleSave() {
    setSubmitError("");
    setSaved(false);
    const validation = validatePolicyFields(fields);
    if (!validation.ok) {
      setErrors(
        validation.errors.map((key) => t(`policies.validation.${key}`)),
      );
      return;
    }
    setErrors([]);
    setSaving(true);
    try {
      const updated = await updateSchedulingSettings({
        timezone: fields.timezone.trim(),
        slot_interval_min: Number(fields.slotIntervalMin),
        min_notice_min: Number(fields.minNoticeMin),
        max_future_days: Number(fields.maxFutureDays),
        hold_ttl_min: Number(fields.holdTtlMin),
        deposit_hold_minutes: Number(fields.depositHoldMin),
        reminders_enabled: remindersEnabled,
        reminder_offsets_min: validation.offsets,
        reminder_template_name: fields.reminderTemplateName.trim() || null,
        reminder_template_language:
          fields.reminderTemplateLanguage.trim() || null,
        cancellation_window_hours: Number(fields.cancellationWindowHours),
        reschedule_window_hours: Number(fields.rescheduleWindowHours),
        cancellation_policy_text:
          fields.cancellationPolicyText.trim() || null,
        portal_enabled: portalEnabled,
        auto_confirm: autoConfirm,
      });
      setSaved(true);
      toast.success(t("policies.saved"));
      onSaved(updated);
    } catch (err) {
      setSubmitError(schedulingErrorMessage(err, t("policies.errorGeneric")));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-border bg-card p-4">
        <h3 className="text-sm font-semibold text-foreground">
          {t("policies.title")}
        </h3>
        <p className="mt-1 text-xs text-muted-foreground">
          {t("policies.description")}
        </p>

        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="policy-timezone">
              {t("policies.timezoneLabel")}
            </Label>
            <Input
              id="policy-timezone"
              value={fields.timezone}
              onChange={(event) => update("timezone", event.target.value)}
              placeholder="America/Bogota"
            />
            <p className="text-xs text-muted-foreground">
              {t("policies.timezoneHint")}
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="policy-slot-interval">
              {t("policies.slotIntervalLabel")}
            </Label>
            <Input
              id="policy-slot-interval"
              type="number"
              min={5}
              max={60}
              value={fields.slotIntervalMin}
              onChange={(event) => update("slotIntervalMin", event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="policy-min-notice">
              {t("policies.minNoticeLabel")}
            </Label>
            <Input
              id="policy-min-notice"
              type="number"
              min={0}
              max={10080}
              value={fields.minNoticeMin}
              onChange={(event) => update("minNoticeMin", event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="policy-max-future">
              {t("policies.maxFutureLabel")}
            </Label>
            <Input
              id="policy-max-future"
              type="number"
              min={1}
              max={365}
              value={fields.maxFutureDays}
              onChange={(event) => update("maxFutureDays", event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="policy-hold-ttl">
              {t("policies.holdTtlLabel")}
            </Label>
            <Input
              id="policy-hold-ttl"
              type="number"
              min={1}
              max={30}
              value={fields.holdTtlMin}
              onChange={(event) => update("holdTtlMin", event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="policy-deposit-hold">
              {t("policies.depositHoldLabel")}
            </Label>
            <Input
              id="policy-deposit-hold"
              type="number"
              min={5}
              max={1440}
              value={fields.depositHoldMin}
              onChange={(event) =>
                update("depositHoldMin", event.target.value)
              }
            />
            <p className="text-xs text-muted-foreground">
              {t("policies.depositHoldHint")}
            </p>
          </div>
        </div>
      </section>

      <section className="rounded-xl border border-border bg-card p-4">
        <h3 className="text-sm font-semibold text-foreground">
          {t("policies.remindersTitle")}
        </h3>
        <div className="mt-3 flex items-center gap-2">
          <Switch
            checked={remindersEnabled}
            onCheckedChange={(next) => {
              setSaved(false);
              setRemindersEnabled(next);
            }}
            aria-label={t("policies.remindersEnabledLabel")}
          />
          <span className="text-sm text-foreground">
            {t("policies.remindersEnabledLabel")}
          </span>
        </div>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="policy-offsets">
              {t("policies.offsetsLabel")}
            </Label>
            <Input
              id="policy-offsets"
              value={fields.reminderOffsets}
              onChange={(event) =>
                update("reminderOffsets", event.target.value)
              }
              placeholder="1440, 120"
            />
            <p className="text-xs text-muted-foreground">
              {t("policies.offsetsHint")}
            </p>
            <p className="text-xs text-muted-foreground">
              {t("policies.offsetsPreview", {
                offsets: parsedOffsets ? parsedOffsets.join(", ") : "—",
              })}
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="policy-template-name">
              {t("policies.templateNameLabel")}
            </Label>
            <Input
              id="policy-template-name"
              value={fields.reminderTemplateName}
              onChange={(event) =>
                update("reminderTemplateName", event.target.value)
              }
              placeholder={t("policies.templateNamePlaceholder")}
              maxLength={120}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="policy-template-language">
              {t("policies.templateLanguageLabel")}
            </Label>
            <Input
              id="policy-template-language"
              value={fields.reminderTemplateLanguage}
              onChange={(event) =>
                update("reminderTemplateLanguage", event.target.value)
              }
              placeholder={t("policies.templateLanguagePlaceholder")}
            />
          </div>
        </div>
      </section>

      <section className="rounded-xl border border-border bg-card p-4">
        <h3 className="text-sm font-semibold text-foreground">
          {t("policies.windowsTitle")}
        </h3>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="policy-cancel-window">
              {t("policies.cancellationWindowLabel")}
            </Label>
            <Input
              id="policy-cancel-window"
              type="number"
              min={0}
              max={168}
              value={fields.cancellationWindowHours}
              onChange={(event) =>
                update("cancellationWindowHours", event.target.value)
              }
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="policy-reschedule-window">
              {t("policies.rescheduleWindowLabel")}
            </Label>
            <Input
              id="policy-reschedule-window"
              type="number"
              min={0}
              max={168}
              value={fields.rescheduleWindowHours}
              onChange={(event) =>
                update("rescheduleWindowHours", event.target.value)
              }
            />
          </div>
        </div>
        <div className="mt-4 space-y-1.5">
          <Label htmlFor="policy-text">{t("policies.policyTextLabel")}</Label>
          <Textarea
            id="policy-text"
            value={fields.cancellationPolicyText}
            onChange={(event) =>
              update("cancellationPolicyText", event.target.value)
            }
            placeholder={t("policies.policyPlaceholder")}
            maxLength={1000}
            rows={3}
          />
        </div>
        <div className="mt-4 flex flex-wrap gap-4">
          <div className="flex items-center gap-2">
            <Switch
              checked={portalEnabled}
              onCheckedChange={(next) => {
                setSaved(false);
                setPortalEnabled(next);
              }}
              aria-label={t("policies.portalEnabledLabel")}
            />
            <span className="text-sm text-foreground">
              {t("policies.portalEnabledLabel")}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Switch
              checked={autoConfirm}
              onCheckedChange={(next) => {
                setSaved(false);
                setAutoConfirm(next);
              }}
              aria-label={t("policies.autoConfirmLabel")}
            />
            <span className="text-sm text-foreground">
              {t("policies.autoConfirmLabel")}
            </span>
          </div>
        </div>
      </section>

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
      {saved ? (
        <p
          role="status"
          className="rounded-lg border border-primary/25 bg-primary/10 px-3 py-2 text-xs text-primary"
        >
          {t("policies.saved")}
        </p>
      ) : null}

      <div className="flex justify-end">
        <Button onClick={() => void handleSave()} disabled={saving}>
          {saving ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t("policies.saving")}
            </>
          ) : (
            t("policies.save")
          )}
        </Button>
      </div>
    </div>
  );
}
