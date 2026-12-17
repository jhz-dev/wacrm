"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Circle,
  KeyRound,
  Loader2,
  RefreshCw,
  Save,
  ShieldCheck,
  Upload,
} from "lucide-react";
import { toast } from "sonner";

import { Button, buttonVariants } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { Textarea } from "@/components/ui/textarea";
import {
  DIAN_DOC_TYPES,
  DIAN_ENVIRONMENTS,
  DIAN_PROVIDER_NAMES,
  buildDianConfigPatch,
  canMarkDianConfigReady,
  canTestDianConnection,
  computeNitDv,
  dianConfigFormFromView,
  dianErrorMessage,
  dianErrorKey,
  getDianConfig,
  markDianConfigReady,
  patchDianConfig,
  suspendDianConfig,
  testDianConnection,
  uploadDianCertificate,
  type DianConfigFormValues,
  type DianConfigView,
  type DianDocType,
  type DianEnvironment,
  type DianProviderName,
} from "@/lib/dian/client";
import { CERT_MAX_BYTES } from "@/lib/dian/limits";
import { cn } from "@/lib/utils";

import {
  DianConfigStatusBadge,
  DianEnvironmentBadge,
  dianSelectClass,
} from "./dian-badges";

type TranslateFn = (key: string) => string;

function configErrorMessage(err: unknown, t: TranslateFn, fallback: string): string {
  return dianErrorMessage(err, t, fallback);
}

function configErrorFromCode(code: string | null, t: TranslateFn, fallback: string): string {
  const key = dianErrorKey(code);
  if (key) {
    const text = t(key);
    if (text && !text.startsWith("Dian.")) return text;
  }
  return fallback;
}

function isFiscalStepComplete(config: DianConfigView | null): boolean {
  if (!config) return false;
  return Boolean(
    config.legalName &&
      config.nit &&
      config.dv &&
      config.organizationType &&
      config.taxLevelCode &&
      config.municipalityCode &&
      config.address &&
      config.email,
  );
}

function isNumberingStepComplete(config: DianConfigView | null): boolean {
  if (!config) return false;
  return Boolean(config.prefix && config.rangeFrom && config.rangeTo);
}

function isCredentialsStepComplete(config: DianConfigView | null): boolean {
  if (!config) return false;
  return config.hasProviderToken && config.hasCertificate;
}

function isVerifiedStepComplete(config: DianConfigView | null): boolean {
  if (!config) return false;
  return config.providerVerifiedAt !== null || config.status === "ready";
}

function SettingsStep({
  index,
  label,
  description,
  complete,
}: {
  index: number;
  label: string;
  description: string;
  complete: boolean;
}) {
  return (
    <li
      className={cn(
        "flex items-start gap-2 rounded-lg border px-3 py-2",
        complete
          ? "border-emerald-500/30 bg-emerald-500/10"
          : "border-border bg-background",
      )}
    >
      {complete ? (
        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-300" />
      ) : (
        <Circle className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
      )}
      <div className="min-w-0">
        <p className="text-xs font-medium text-foreground">
          {index}. {label}
        </p>
        <p className="text-[11px] text-muted-foreground">{description}</p>
      </div>
    </li>
  );
}

function SecretStateHint({
  stored,
  storedLabel,
  missingLabel,
}: {
  stored: boolean;
  storedLabel: string;
  missingLabel: string;
}) {
  return (
    <p
      className={cn(
        "text-xs",
        stored
          ? "text-emerald-700 dark:text-emerald-300"
          : "text-muted-foreground",
      )}
    >
      {stored ? storedLabel : missingLabel}
    </p>
  );
}

export interface DianSettingsFormProps {
  config: DianConfigView | null;
  onSaved: (config: DianConfigView) => void;
}

export function DianSettingsForm({ config, onSaved }: DianSettingsFormProps) {
  const t = useTranslations("Dian");
  const [values, setValues] = useState<DianConfigFormValues>(() =>
    dianConfigFormFromView(config),
  );
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");
  const [testing, setTesting] = useState(false);
  const [testState, setTestState] = useState<
    { ok: true } | { ok: false; message: string } | null
  >(null);
  const [certFile, setCertFile] = useState<File | null>(null);
  const [certPassword, setCertPassword] = useState("");
  const [certExpiresAt, setCertExpiresAt] = useState("");
  const [certSubject, setCertSubject] = useState("");
  const [certUploading, setCertUploading] = useState(false);
  const [certError, setCertError] = useState("");
  const [readyOpen, setReadyOpen] = useState(false);
  const [readyTestSet, setReadyTestSet] = useState(false);
  const [readyBusy, setReadyBusy] = useState(false);
  const [readyError, setReadyError] = useState("");
  const [suspendOpen, setSuspendOpen] = useState(false);
  const [suspendReason, setSuspendReason] = useState("");
  const [suspendBusy, setSuspendBusy] = useState(false);
  const [suspendError, setSuspendError] = useState("");

  function update<K extends keyof DianConfigFormValues>(
    key: K,
    value: DianConfigFormValues[K],
  ) {
    setValues((current) => ({ ...current, [key]: value }));
  }

  async function handleSave() {
    if (saving) return;
    setFormError("");
    const built = buildDianConfigPatch(values);
    if (!built.ok) {
      setFormError(configErrorFromCode(built.code, t, t("settings.saveError")));
      return;
    }
    setSaving(true);
    try {
      const updated = await patchDianConfig(built.patch);
      onSaved(updated);
      // Secrets are never kept in state after a successful save.
      setValues({
        ...dianConfigFormFromView(updated),
        providerToken: "",
        providerWebhookSecret: "",
        softwarePin: "",
      });
      toast.success(t("settings.savedToast"));
    } catch (err) {
      setFormError(configErrorMessage(err, t, t("settings.saveError")));
    } finally {
      setSaving(false);
    }
  }

  async function handleTestConnection() {
    if (testing || !canTestDianConnection(config)) return;
    setTesting(true);
    setTestState(null);
    try {
      const result = await testDianConnection();
      if (result.ok) {
        setTestState({ ok: true });
        if (result.config) onSaved(result.config);
        toast.success(t("settings.test.ok"));
      } else {
        setTestState({
          ok: false,
          message: result.error || t("settings.test.failed"),
        });
      }
    } catch (err) {
      setTestState({
        ok: false,
        message: configErrorMessage(err, t, t("settings.test.failed")),
      });
    } finally {
      setTesting(false);
    }
  }

  async function handleUploadCertificate() {
    if (!certFile || certPassword.trim() === "" || certUploading) return;
    setCertUploading(true);
    setCertError("");
    try {
      if (certFile.size > CERT_MAX_BYTES) {
        setCertError(
          configErrorFromCode("certificate_too_large", t, t("settings.saveError")),
        );
        return;
      }
      const updated = await uploadDianCertificate({
        file: certFile,
        password: certPassword,
        expiresAt: certExpiresAt,
        subject: certSubject,
      });
      onSaved(updated);
      setCertFile(null);
      setCertPassword("");
      setCertExpiresAt("");
      setCertSubject("");
      toast.success(t("settings.certificate.uploadedToast"));
    } catch (err) {
      setCertError(configErrorMessage(err, t, t("settings.certificate.uploadError")));
    } finally {
      setCertUploading(false);
    }
  }

  async function handleMarkReady() {
    if (readyBusy || !canMarkDianConfigReady(config)) return;
    setReadyBusy(true);
    setReadyError("");
    try {
      const updated = await markDianConfigReady({ markTestSetCompleted: true });
      onSaved(updated);
      setReadyOpen(false);
      setReadyTestSet(false);
      toast.success(t("settings.ready.successToast"));
    } catch (err) {
      setReadyError(configErrorMessage(err, t, t("settings.ready.error")));
    } finally {
      setReadyBusy(false);
    }
  }

  async function handleSuspend() {
    if (suspendBusy) return;
    setSuspendBusy(true);
    setSuspendError("");
    try {
      const updated = await suspendDianConfig(suspendReason);
      onSaved(updated);
      setSuspendOpen(false);
      setSuspendReason("");
      toast.success(t("settings.suspend.successToast"));
    } catch (err) {
      setSuspendError(configErrorMessage(err, t, t("settings.suspend.error")));
    } finally {
      setSuspendBusy(false);
    }
  }

  const steps = [
    {
      key: "data",
      complete: isFiscalStepComplete(config),
      label: t("settings.sections.fiscal"),
    },
    {
      key: "numbering",
      complete: isNumberingStepComplete(config),
      label: t("settings.sections.numbering"),
    },
    {
      key: "credentials",
      complete: isCredentialsStepComplete(config),
      label: t("settings.sections.credentials"),
    },
    {
      key: "verification",
      complete: isVerifiedStepComplete(config),
      label: t("settings.sections.verification"),
    },
  ];

  const status = config?.status ?? "draft";
  const environment = config?.environment ?? values.environment;
  const readyEligible = canMarkDianConfigReady(config);
  const testEligible = canTestDianConnection(config);
  const lastErrorKey = dianErrorKey(config?.lastErrorCode ?? null);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-bold tracking-tight text-foreground">
              {t("settings.title")}
            </h1>
            <DianConfigStatusBadge status={status} />
            <DianEnvironmentBadge environment={environment} />
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("settings.subtitle")}
          </p>
        </div>
        <Link
          href="/facturacion"
          className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          {t("gate.backToInvoices")}
        </Link>
      </div>

      <section className="rounded-xl border border-border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-foreground">
              {t("settings.summary.title")}
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">
              {t(`configStatusHint.${status}`)}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {config?.providerVerifiedAt ? (
              <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300">
                <ShieldCheck className="h-3.5 w-3.5" />
                {t("settings.summary.providerVerifiedAt")}:{" "}
                {config.providerVerifiedAt.slice(0, 10)}
              </span>
            ) : (
              <span>{t("settings.summary.notVerified")}</span>
            )}
            {config?.suspendedReason ? (
              <span className="text-destructive">
                {t("settings.summary.suspendedReason")}:{" "}
                {config.suspendedReason}
              </span>
            ) : null}
            {config?.lastErrorCode ? (
              <span className="inline-flex items-center gap-1 text-destructive">
                <AlertTriangle className="h-3.5 w-3.5" />
                {t("settings.summary.lastError")}:{" "}
                {lastErrorKey ? t(lastErrorKey) : config.lastErrorCode}
              </span>
            ) : null}
          </div>
        </div>
        <ol className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {steps.map((step, index) => (
            <SettingsStep
              key={step.key}
              index={index + 1}
              label={step.label}
              description={t(`steps.${step.key}`)}
              complete={step.complete}
            />
          ))}
        </ol>
      </section>

      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSave();
        }}
      >
        {formError ? (
          <div
            role="alert"
            className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {formError}
          </div>
        ) : null}

        <section className="rounded-xl border border-border bg-card p-4">
          <h2 className="text-sm font-semibold text-foreground">
            {t("settings.sections.fiscal")}
          </h2>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="dian-legal-name">{t("settings.fields.legalName")}</Label>
              <Input
                id="dian-legal-name"
                value={values.legalName}
                onChange={(event) => update("legalName", event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-trade-name">{t("settings.fields.tradeName")}</Label>
              <Input
                id="dian-trade-name"
                value={values.tradeName}
                onChange={(event) => update("tradeName", event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-org-type">
                {t("settings.fields.organizationType")}
              </Label>
              <Input
                id="dian-org-type"
                value={values.organizationType}
                placeholder={t("settings.fields.organizationTypePlaceholder")}
                onChange={(event) =>
                  update("organizationType", event.target.value)
                }
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-issuer-doc-type">
                {t("settings.fields.documentTypeIssuer")}
              </Label>
              <select
                id="dian-issuer-doc-type"
                value={values.documentTypeIssuer}
                onChange={(event) =>
                  update("documentTypeIssuer", event.target.value as DianDocType)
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
              <Label htmlFor="dian-nit">{t("settings.fields.nit")}</Label>
              <Input
                id="dian-nit"
                value={values.nit}
                inputMode="numeric"
                onChange={(event) => update("nit", event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-dv">{t("settings.fields.dv")}</Label>
              <div className="flex items-center gap-2">
                <Input
                  id="dian-dv"
                  value={values.dv}
                  maxLength={1}
                  inputMode="numeric"
                  onChange={(event) => update("dv", event.target.value)}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    const computed = computeNitDv(values.nit.trim());
                    if (computed) update("dv", computed);
                  }}
                >
                  {t("settings.fields.computeDv")}
                </Button>
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-tax-level">{t("settings.fields.taxLevelCode")}</Label>
              <Input
                id="dian-tax-level"
                value={values.taxLevelCode}
                onChange={(event) => update("taxLevelCode", event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-responsibilities">
                {t("settings.fields.taxResponsibilities")}
              </Label>
              <Input
                id="dian-responsibilities"
                value={values.taxResponsibilities}
                onChange={(event) =>
                  update("taxResponsibilities", event.target.value)
                }
              />
              <p className="text-xs text-muted-foreground">
                {t("settings.fields.taxResponsibilitiesHint")}
              </p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-municipality-code">
                {t("settings.fields.municipalityCode")}
              </Label>
              <Input
                id="dian-municipality-code"
                value={values.municipalityCode}
                inputMode="numeric"
                onChange={(event) =>
                  update("municipalityCode", event.target.value)
                }
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-municipality-name">
                {t("settings.fields.municipalityName")}
              </Label>
              <Input
                id="dian-municipality-name"
                value={values.municipalityName}
                onChange={(event) =>
                  update("municipalityName", event.target.value)
                }
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-department-name">
                {t("settings.fields.departmentName")}
              </Label>
              <Input
                id="dian-department-name"
                value={values.departmentName}
                onChange={(event) =>
                  update("departmentName", event.target.value)
                }
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-address">{t("settings.fields.address")}</Label>
              <Input
                id="dian-address"
                value={values.address}
                onChange={(event) => update("address", event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-email">{t("settings.fields.email")}</Label>
              <Input
                id="dian-email"
                type="email"
                value={values.email}
                onChange={(event) => update("email", event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-phone">{t("settings.fields.phone")}</Label>
              <Input
                id="dian-phone"
                value={values.phone}
                onChange={(event) => update("phone", event.target.value)}
              />
            </div>
          </div>
        </section>

        <section className="rounded-xl border border-border bg-card p-4">
          <h2 className="text-sm font-semibold text-foreground">
            {t("settings.sections.numbering")}
          </h2>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="dian-prefix">{t("settings.fields.prefix")}</Label>
              <Input
                id="dian-prefix"
                value={values.prefix}
                onChange={(event) => update("prefix", event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-range-from">
                {t("settings.fields.rangeFrom")}
              </Label>
              <Input
                id="dian-range-from"
                value={values.rangeFrom}
                inputMode="numeric"
                onChange={(event) => update("rangeFrom", event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-range-to">{t("settings.fields.rangeTo")}</Label>
              <Input
                id="dian-range-to"
                value={values.rangeTo}
                inputMode="numeric"
                onChange={(event) => update("rangeTo", event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-resolution-number">
                {t("settings.fields.resolutionNumber")}
              </Label>
              <Input
                id="dian-resolution-number"
                value={values.resolutionNumber}
                onChange={(event) =>
                  update("resolutionNumber", event.target.value)
                }
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-resolution-date">
                {t("settings.fields.resolutionDate")}
              </Label>
              <Input
                id="dian-resolution-date"
                type="date"
                value={values.resolutionDate}
                onChange={(event) =>
                  update("resolutionDate", event.target.value)
                }
              />
            </div>
          </div>
        </section>

        <section className="rounded-xl border border-border bg-card p-4">
          <h2 className="text-sm font-semibold text-foreground">
            {t("settings.sections.provider")}
          </h2>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="dian-provider">{t("settings.fields.provider")}</Label>
              <select
                id="dian-provider"
                value={values.provider}
                onChange={(event) =>
                  update("provider", event.target.value as DianProviderName)
                }
                className={cn(dianSelectClass)}
              >
                {DIAN_PROVIDER_NAMES.map((name) => (
                  <option key={name} value={name}>
                    {t(`providers.${name}`)}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-environment">
                {t("settings.fields.environment")}
              </Label>
              <select
                id="dian-environment"
                value={values.environment}
                onChange={(event) =>
                  update("environment", event.target.value as DianEnvironment)
                }
                className={cn(dianSelectClass)}
              >
                {DIAN_ENVIRONMENTS.map((env) => (
                  <option key={env} value={env}>
                    {t(`environments.${env}`)}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-provider-account-ref">
                {t("settings.fields.providerAccountRef")}
              </Label>
              <Input
                id="dian-provider-account-ref"
                value={values.providerAccountRef}
                onChange={(event) =>
                  update("providerAccountRef", event.target.value)
                }
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-software-id">
                {t("settings.fields.softwareId")}
              </Label>
              <Input
                id="dian-software-id"
                value={values.softwareId}
                onChange={(event) => update("softwareId", event.target.value)}
              />
            </div>
          </div>
        </section>

        <section className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-muted-foreground" />
            <h2 className="text-sm font-semibold text-foreground">
              {t("settings.sections.credentials")}
            </h2>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("settings.credentialsHint")}
          </p>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="dian-provider-token">
                {t("settings.fields.providerToken")}
              </Label>
              <Input
                id="dian-provider-token"
                type="password"
                autoComplete="new-password"
                value={values.providerToken}
                placeholder={t("settings.secretPlaceholder")}
                onChange={(event) =>
                  update("providerToken", event.target.value)
                }
              />
              <SecretStateHint
                stored={config?.hasProviderToken === true}
                storedLabel={t("settings.secretStored")}
                missingLabel={t("settings.secretNotSet")}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-webhook-secret">
                {t("settings.fields.providerWebhookSecret")}
              </Label>
              <Input
                id="dian-webhook-secret"
                type="password"
                autoComplete="new-password"
                value={values.providerWebhookSecret}
                placeholder={t("settings.secretPlaceholder")}
                onChange={(event) =>
                  update("providerWebhookSecret", event.target.value)
                }
              />
              <SecretStateHint
                stored={config?.hasProviderWebhookSecret === true}
                storedLabel={t("settings.secretStored")}
                missingLabel={t("settings.secretNotSet")}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-software-pin">
                {t("settings.fields.softwarePin")}
              </Label>
              <Input
                id="dian-software-pin"
                type="password"
                autoComplete="new-password"
                value={values.softwarePin}
                placeholder={t("settings.secretPlaceholder")}
                onChange={(event) =>
                  update("softwarePin", event.target.value)
                }
              />
              <SecretStateHint
                stored={config?.hasSoftwarePin === true}
                storedLabel={t("settings.secretStored")}
                missingLabel={t("settings.secretNotSet")}
              />
            </div>
          </div>
        </section>

        <section className="rounded-xl border border-border bg-card p-4">
          <h2 className="text-sm font-semibold text-foreground">
            {t("settings.sections.certificate")}
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("settings.certificate.hint")}
          </p>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="dian-cert-file">
                {t("settings.fields.certificateFile")}
              </Label>
              <Input
                id="dian-cert-file"
                type="file"
                accept=".p12,.pfx,application/x-pkcs12,application/octet-stream"
                onChange={(event) =>
                  setCertFile(event.target.files?.[0] ?? null)
                }
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-cert-password">
                {t("settings.fields.certificatePassword")}
              </Label>
              <Input
                id="dian-cert-password"
                type="password"
                autoComplete="new-password"
                value={certPassword}
                placeholder={t("settings.secretPlaceholder")}
                onChange={(event) => setCertPassword(event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-cert-expires">
                {t("settings.fields.certificateExpiresAt")}
              </Label>
              <Input
                id="dian-cert-expires"
                type="date"
                value={certExpiresAt}
                onChange={(event) => setCertExpiresAt(event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-cert-subject">
                {t("settings.fields.certificateSubject")}
              </Label>
              <Input
                id="dian-cert-subject"
                value={certSubject}
                onChange={(event) => setCertSubject(event.target.value)}
              />
            </div>
          </div>
          {certError ? (
            <p role="alert" className="mt-2 text-xs text-destructive">
              {certError}
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs text-muted-foreground">
              {config?.hasCertificate ? (
                <span>
                  {t("settings.certificate.hasCertificate")}
                  {config.certificateExpiresAt
                    ? ` · ${t("settings.fields.certificateExpiresAt")}: ${config.certificateExpiresAt}`
                    : ""}
                </span>
              ) : (
                <span>{t("settings.certificate.noCertificate")}</span>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={
                certUploading ||
                !certFile ||
                certPassword.trim() === ""
              }
              onClick={() => void handleUploadCertificate()}
            >
              {certUploading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Upload className="h-3.5 w-3.5" />
              )}
              {certUploading
                ? t("settings.certificate.uploading")
                : t("settings.certificate.upload")}
            </Button>
          </div>
        </section>

        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="submit" size="sm" disabled={saving}>
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            {saving ? t("settings.saving") : t("settings.save")}
          </Button>
        </div>
      </form>

      <section className="rounded-xl border border-border bg-card p-4">
        <h2 className="text-sm font-semibold text-foreground">
          {t("settings.sections.actions")}
        </h2>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={testing || !testEligible}
            onClick={() => void handleTestConnection()}
          >
            {testing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            {testing
              ? t("settings.buttons.testing")
              : t("settings.buttons.testConnection")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!readyEligible}
            onClick={() => {
              setReadyError("");
              setReadyTestSet(false);
              setReadyOpen(true);
            }}
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            {t("settings.buttons.markReady")}
          </Button>
          {status !== "suspended" ? (
            <Button
              type="button"
              size="sm"
              variant="destructive"
              onClick={() => {
                setSuspendError("");
                setSuspendReason("");
                setSuspendOpen(true);
              }}
            >
              <AlertTriangle className="h-3.5 w-3.5" />
              {t("settings.buttons.suspend")}
            </Button>
          ) : null}
        </div>
        {!testEligible ? (
          <p className="mt-2 text-xs text-muted-foreground">
            {t("settings.test.unavailableHint")}
          </p>
        ) : null}
        {testState ? (
          <p
            role={testState.ok ? "status" : "alert"}
            className={cn(
              "mt-3 rounded-lg border px-3 py-2 text-xs",
              testState.ok
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                : "border-destructive/30 bg-destructive/10 text-destructive",
            )}
          >
            {testState.ok
              ? t("settings.test.ok")
              : `${t("settings.test.failed")}: ${testState.message}`}
          </p>
        ) : null}
        {!readyEligible ? (
          <p className="mt-2 text-xs text-muted-foreground">
            {config?.environment !== "prod"
              ? t("settings.ready.blockedEnv")
              : config?.providerVerifiedAt === null
                ? t("settings.ready.blockedVerification")
                : t("settings.ready.blockedStatus")}
          </p>
        ) : null}
      </section>

      {readyOpen ? (
        <Dialog
          open
          onOpenChange={(next: boolean) => {
            if (!next && !readyBusy) setReadyOpen(false);
          }}
        >
          <DialogContent className="border-border bg-popover sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="text-popover-foreground">
                {t("settings.ready.title")}
              </DialogTitle>
              <DialogDescription>
                {t("settings.ready.description")}
              </DialogDescription>
            </DialogHeader>
            {readyError ? (
              <p
                role="alert"
                className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                {readyError}
              </p>
            ) : null}
            <label className="flex items-start gap-2 text-xs text-foreground">
              <Checkbox
                checked={readyTestSet}
                onCheckedChange={(checked) => setReadyTestSet(checked === true)}
                aria-label={t("settings.ready.testSetLabel")}
              />
              <span>{t("settings.ready.testSetLabel")}</span>
            </label>
            <DialogFooter className="bg-popover/50">
              <Button
                variant="outline"
                disabled={readyBusy}
                onClick={() => setReadyOpen(false)}
              >
                {t("settings.cancel")}
              </Button>
              <Button
                disabled={readyBusy || !readyTestSet}
                onClick={() => void handleMarkReady()}
              >
                {readyBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : null}
                {readyBusy
                  ? t("settings.buttons.markingReady")
                  : t("settings.ready.confirm")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}

      {suspendOpen ? (
        <Dialog
          open
          onOpenChange={(next: boolean) => {
            if (!next && !suspendBusy) setSuspendOpen(false);
          }}
        >
          <DialogContent className="border-border bg-popover sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="text-popover-foreground">
                {t("settings.suspend.title")}
              </DialogTitle>
              <DialogDescription>
                {t("settings.suspend.description")}
              </DialogDescription>
            </DialogHeader>
            {suspendError ? (
              <p
                role="alert"
                className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                {suspendError}
              </p>
            ) : null}
            <div className="space-y-1">
              <Label htmlFor="dian-suspend-reason">
                {t("settings.suspend.reasonLabel")}
              </Label>
              <Textarea
                id="dian-suspend-reason"
                value={suspendReason}
                maxLength={300}
                placeholder={t("settings.suspend.reasonPlaceholder")}
                onChange={(event) => setSuspendReason(event.target.value)}
              />
            </div>
            <DialogFooter className="bg-popover/50">
              <Button
                variant="outline"
                disabled={suspendBusy}
                onClick={() => setSuspendOpen(false)}
              >
                {t("settings.cancel")}
              </Button>
              <Button
                variant="destructive"
                disabled={suspendBusy}
                onClick={() => void handleSuspend()}
              >
                {suspendBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : null}
                {suspendBusy
                  ? t("settings.buttons.suspending")
                  : t("settings.suspend.confirm")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}

export function DianSettingsView() {
  const t = useTranslations("Dian");
  const [config, setConfig] = useState<DianConfigView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setLoadError("");
      try {
        const loaded = await getDianConfig();
        if (cancelled) return;
        setConfig(loaded);
      } catch (err) {
        if (cancelled) return;
        const message = configErrorMessage(err, t, t("settings.loadError"));
        setLoadError(message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadTick, t]);

  if (loading) {
    return (
      <div className="space-y-3">
        <h1 className="text-2xl font-bold tracking-tight text-foreground">
          {t("settings.title")}
        </h1>
        <div className="flex items-center gap-2 rounded-xl border border-border bg-card px-4 py-8 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t("settings.loading")}
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="space-y-3">
        <h1 className="text-2xl font-bold tracking-tight text-foreground">
          {t("settings.title")}
        </h1>
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          <span>{loadError}</span>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setReloadTick((value) => value + 1)}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t("settings.retry")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <DianSettingsForm
      key={config?.id || "new"}
      config={config}
      onSaved={(updated) => setConfig(updated)}
    />
  );
}
