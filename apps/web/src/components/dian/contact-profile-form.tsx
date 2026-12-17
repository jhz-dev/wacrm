"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, Save } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  DIAN_DOC_TYPES,
  buildDianContactProfileInput,
  dianContactProfileFormFromRow,
  dianErrorMessage,
  dianIssueMessage,
  upsertDianContactProfile,
  type DianContactProfileFormValues,
  type DianContactProfileRow,
  type DianDocType,
} from "@/lib/dian/client";
import { validateContactProfile } from "@/lib/dian/validation";
import { cn } from "@/lib/utils";

import { dianSelectClass } from "./dian-badges";

export interface ContactProfileFormProps {
  contactId: string;
  profile: DianContactProfileRow | null;
  canWrite: boolean;
  onSaved: (profile: DianContactProfileRow) => void;
  onCancel?: () => void;
}

export function ContactProfileForm({
  contactId,
  profile,
  canWrite,
  onSaved,
  onCancel,
}: ContactProfileFormProps) {
  const t = useTranslations("Dian");
  const [values, setValues] = useState<DianContactProfileFormValues>(() =>
    dianContactProfileFormFromRow(profile),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [issues, setIssues] = useState<string[]>([]);

  function update<K extends keyof DianContactProfileFormValues>(
    key: K,
    value: DianContactProfileFormValues[K],
  ) {
    setValues((current) => ({ ...current, [key]: value }));
  }

  async function handleSave() {
    if (!canWrite || saving) return;
    setSaving(true);
    setError("");
    setIssues([]);
    try {
      const saved = await upsertDianContactProfile(
        contactId,
        buildDianContactProfileInput(values),
      );
      toast.success(t("contactProfile.saved"));
      setIssues([]);
      onSaved(saved);
    } catch (err) {
      const message = dianErrorMessage(
        err,
        t,
        t("contactProfile.saveError"),
      );
      setError(message);
      if (err && typeof err === "object" && "issues" in err) {
        const rawIssues = (err as { issues?: unknown }).issues;
        if (Array.isArray(rawIssues)) {
          setIssues(
            rawIssues
              .filter(
                (entry): entry is { code: string; field?: string | null; severity?: string } =>
                  Boolean(
                    entry &&
                      typeof entry === "object" &&
                      typeof (entry as { code?: unknown }).code === "string",
                  ),
              )
              .map((entry) => dianIssueMessage(entry, t, message)),
          );
        }
      }
    } finally {
      setSaving(false);
    }
  }

  const field = (
    key: keyof DianContactProfileFormValues,
    type: string = "text",
    placeholder?: string,
  ) => (
    <Input
      id={`dian-profile-${contactId}-${key}`}
      type={type}
      value={values[key]}
      disabled={!canWrite}
      placeholder={placeholder}
      onChange={(event) => update(key, event.target.value)}
    />
  );

  return (
    <section className="space-y-4 rounded-xl border border-border bg-card p-4">
      <div>
        <h2 className="text-sm font-semibold text-foreground">
          {t("contactProfile.title")}
        </h2>
        <p className="mt-1 text-xs text-muted-foreground">
          {profile ? t("contactProfile.description") : t("contactProfile.noProfile")}
        </p>
      </div>

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {error}
          {issues.length > 0 ? (
            <ul className="mt-1 list-disc pl-4">
              {issues.map((issue, index) => (
                <li key={`${issue}-${index}`}>{issue}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={`dian-profile-${contactId}-docType`}>
            {t("contactProfile.fields.docType")}
          </Label>
          <select
            id={`dian-profile-${contactId}-docType`}
            value={values.docType}
            disabled={!canWrite}
            onChange={(event) =>
              update("docType", event.target.value as DianDocType)
            }
            className={cn(dianSelectClass)}
          >
            {DIAN_DOC_TYPES.map((code) => (
              <option key={code} value={code}>
                {code} · {t(`docTypes.${code}`)}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`dian-profile-${contactId}-docNumber`}>
            {t("contactProfile.fields.docNumber")}
          </Label>
          {field("docNumber")}
        </div>
        <div className="space-y-1">
          <Label htmlFor={`dian-profile-${contactId}-dv`}>
            {t("contactProfile.fields.dv")}
          </Label>
          {field("dv")}
        </div>
        <div className="space-y-1">
          <Label htmlFor={`dian-profile-${contactId}-organizationType`}>
            {t("contactProfile.fields.organizationType")}
          </Label>
          {field("organizationType")}
        </div>
        <div className="space-y-1">
          <Label htmlFor={`dian-profile-${contactId}-taxLevelCode`}>
            {t("contactProfile.fields.taxLevelCode")}
          </Label>
          {field("taxLevelCode")}
        </div>
        <div className="space-y-1">
          <Label htmlFor={`dian-profile-${contactId}-taxResponsibilities`}>
            {t("contactProfile.fields.taxResponsibilities")}
          </Label>
          {field("taxResponsibilities")}
          <p className="text-xs text-muted-foreground">
            {t("contactProfile.fields.taxResponsibilitiesHint")}
          </p>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`dian-profile-${contactId}-municipalityCode`}>
            {t("contactProfile.fields.municipalityCode")}
          </Label>
          {field("municipalityCode")}
        </div>
        <div className="space-y-1">
          <Label htmlFor={`dian-profile-${contactId}-municipalityName`}>
            {t("contactProfile.fields.municipalityName")}
          </Label>
          {field("municipalityName")}
        </div>
        <div className="space-y-1">
          <Label htmlFor={`dian-profile-${contactId}-departmentName`}>
            {t("contactProfile.fields.departmentName")}
          </Label>
          {field("departmentName")}
        </div>
        <div className="space-y-1">
          <Label htmlFor={`dian-profile-${contactId}-address`}>
            {t("contactProfile.fields.address")}
          </Label>
          {field("address")}
        </div>
        <div className="space-y-1">
          <Label htmlFor={`dian-profile-${contactId}-email`}>
            {t("contactProfile.fields.email")}
          </Label>
          {field("email", "email")}
        </div>
        <div className="space-y-1">
          <Label htmlFor={`dian-profile-${contactId}-phone`}>
            {t("contactProfile.fields.phone")}
          </Label>
          {field("phone")}
        </div>
        <div className="space-y-1">
          <Label htmlFor={`dian-profile-${contactId}-countryCode`}>
            {t("contactProfile.fields.countryCode")}
          </Label>
          {field("countryCode")}
        </div>
      </div>

      {canWrite ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {onCancel ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onCancel}
              disabled={saving}
            >
              {t("contactProfile.cancel")}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            onClick={() => void handleSave()}
            disabled={saving}
          >
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            {saving
              ? t("contactProfile.saving")
              : t("contactProfile.save")}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

export function ContactProfileSummary({
  profile,
  fallback,
}: {
  profile: DianContactProfileRow | null;
  fallback: string;
}) {
  const t = useTranslations("Dian");
  if (!profile) {
    return (
      <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
        {t("contactProfile.noProfile")}
      </div>
    );
  }
  const issues = validateContactProfile(profile);
  const complete = issues.length === 0;
  return (
    <div className="space-y-2 rounded-lg border border-border p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={cn(
            "rounded-full border px-2 py-0.5 text-[11px] font-medium",
            complete
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
          )}
        >
          {complete
            ? t("contactProfile.complete")
            : t("contactProfile.incomplete")}
        </span>
      </div>
      <dl className="grid gap-1 sm:grid-cols-2">
        <div>
          <dt className="text-muted-foreground">
            {t("contactProfile.fields.docType")}
          </dt>
          <dd className="text-foreground">
            {profile.doc_type} · {profile.doc_number}
            {profile.dv ? `-${profile.dv}` : ""}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">
            {t("contactProfile.fields.taxLevelCode")}
          </dt>
          <dd className="text-foreground">
            {profile.tax_level_code || fallback}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">
            {t("contactProfile.fields.municipalityCode")}
          </dt>
          <dd className="text-foreground">
            {[profile.municipality_code, profile.municipality_name]
              .filter(Boolean)
              .join(" · ") || fallback}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">
            {t("contactProfile.fields.email")}
          </dt>
          <dd className="truncate text-foreground">
            {profile.email || fallback}
          </dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-muted-foreground">
            {t("contactProfile.fields.address")}
          </dt>
          <dd className="text-foreground">{profile.address || fallback}</dd>
        </div>
      </dl>
      {!complete ? (
        <ul className="list-disc space-y-0.5 pl-4 text-amber-700 dark:text-amber-300">
          {issues.map((issue, index) => (
            <li key={`${issue.code}-${index}`}>
              {dianIssueMessage(
                { code: issue.code, field: issue.field },
                t,
                t("contactProfile.incomplete"),
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
