"use client";

// ============================================================
// /settings/payments — conexión BYOA de la cuenta Wompi del cliente.
//
// Molde: ai-config.tsx (mismo patrón de claves que nunca se muestran
// de vuelta) + billing-dashboard.tsx (página propia bajo /settings).
// Reglas de la tarea:
//   - inputs type=password, NUNCA prellenados (al guardar se limpia
//     el formulario; la vista solo expone publicKeyMasked).
//   - lectura para cualquier miembro (GET viewer+); escritura y
//     "Probar conexión" solo admin+ — GatedButton + canEditSettings,
//     el gate real vive en las rutas.
//   - webhookSecret en blanco = preserva el guardado (ver
//     payments-form-logic.ts, testeado en node).
// ============================================================

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import {
  CheckCircle2,
  KeyRound,
  Loader2,
  PlugZap,
  Wallet,
  XCircle,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { GatedButton } from "@/components/ui/gated-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/hooks/use-auth";
import { canEditSettings } from "@/lib/auth/roles";

import { BankAccountsSettings } from "./bank-accounts-settings";
import {
  connectionState,
  EMPTY_PAYMENTS_FORM,
  resolveTestOutcome,
  savePaymentsConfig,
  shouldResetForm,
  type PaymentsFormState,
  type TestOutcome,
  type WompiConfigViewDto,
} from "./payments-form-logic";

type ViewState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; view: WompiConfigViewDto };

type TestResult = TestOutcome | null;

/** Banner del resultado de "Probar conexión" — componente propio para
 *  que el render con catálogo ES sea testeable (payments-config.test.tsx). */
export function PaymentsTestResultBanner({
  outcome,
}: {
  outcome: TestOutcome;
}) {
  return (
    <div
      role="status"
      className={
        outcome.kind === "ok"
          ? "flex items-center gap-2 rounded-md border border-border bg-primary-soft px-3 py-2 text-sm text-primary"
          : "flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
      }
    >
      {outcome.kind === "ok" ? (
        <CheckCircle2 className="h-4 w-4 shrink-0" />
      ) : (
        <XCircle className="h-4 w-4 shrink-0" />
      )}
      {outcome.text}
    </div>
  );
}

export function PaymentsConfig() {
  const t = useTranslations("Payments");
  const tGate = useTranslations("GatedButton");
  const { accountId, accountRole, profileLoading } = useAuth();
  const canEdit = accountRole ? canEditSettings(accountRole) : false;

  const [viewState, setViewState] = useState<ViewState>({
    status: "loading",
  });
  const [form, setForm] = useState<PaymentsFormState>(EMPTY_PAYMENTS_FORM);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestResult>(null);
  const [reloadKey, setReloadKey] = useState(0);

  // Cuenta a la que pertenece el form. El reset se ajusta DURANTE el
  // render (patrón "adjusting state when a prop changes"), no en un
  // effect: así React re-renderiza este componente con las claves ya
  // limpias antes del commit y evitamos el render en cascada.
  const [formAccountId, setFormAccountId] = useState<string | null>(
    () => accountId ?? null,
  );
  if (accountId && shouldResetForm(formAccountId, accountId)) {
    setFormAccountId(accountId);
    setForm(EMPTY_PAYMENTS_FORM);
    setTestResult(null);
    setViewState({ status: "loading" });
  }

  // Guard keyed on the account (patrón ai-config): un cambio de cuenta
  // en caliente refetchea en vez de mostrar la config anterior.
  const loadedAccountIdRef = useRef<string | null>(null);

  // Solo lee: devuelve el estado de la vista. Quien lo llama decide
  // cuándo publicar "loading" (evento / ajuste de render) y el resultado
  // (callback de la promesa), nunca desde el cuerpo de un effect.
  const fetchConfig = useCallback(async (): Promise<ViewState> => {
    try {
      const res = await fetch("/api/wompi/config");
      const data = await res.json();
      if (!res.ok) return { status: "error" };
      return { status: "ready", view: data.config };
    } catch (err) {
      console.error("[payments] load failed:", err);
      return { status: "error" };
    }
  }, []);

  useEffect(() => {
    if (!accountId) return;
    if (shouldResetForm(loadedAccountIdRef.current, accountId)) {
      // Cuenta nueva (o primera carga): el form ya se reseteó arriba.
      loadedAccountIdRef.current = accountId;
    } else if (loadedAccountIdRef.current === accountId && reloadKey === 0) {
      // Misma cuenta y sin retry explícito → sin refetch redundante.
      return;
    }
    void fetchConfig().then(setViewState);
  }, [accountId, reloadKey, fetchConfig]);

  const view = viewState.status === "ready" ? viewState.view : null;
  const connected = connectionState(view) === "connected";
  const disabled = !canEdit || saving;

  const handleSave = async () => {
    setSaving(true);
    setTestResult(null);
    const outcome = await savePaymentsConfig({ form, t: (key) => t(key) });
    if (outcome.status === "invalid") {
      toast.error(outcome.errorText);
      setSaving(false);
      return;
    }
    if (outcome.status === "saved") {
      toast.success(outcome.text);
      // Las claves nunca se muestran de vuelta: limpiar el form es
      // parte del contrato de seguridad de la pantalla (nextForm viene
      // vacío desde payments-form-logic, testeado en node).
      setForm(outcome.nextForm);
      setSaving(false);
      setViewState({ status: "loading" });
      setViewState(await fetchConfig());
      return;
    }
    toast.error(outcome.text);
    setSaving(false);
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    let outcome: TestOutcome;
    try {
      const res = await fetch("/api/wompi/config/test", { method: "POST" });
      const data = (await res.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      outcome = resolveTestOutcome({ httpOk: res.ok, data }, (key) => t(key));
    } catch {
      outcome = { kind: "error", text: t("test.networkError") };
    }
    setTestResult(outcome);
    if (outcome.kind === "ok") toast.success(outcome.text);
    else toast.error(outcome.text);
    setTesting(false);
  };

  if (profileLoading || (viewState.status === "loading" && !accountId)) {
    return (
      <div className="flex items-center justify-center py-16 text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        {t("settings.loading")}
      </div>
    );
  }

  return (
    <div>
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-foreground">
          {t("settings.pageTitle")}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("settings.pageDesc")}
        </p>
      </div>

      {viewState.status === "loading" ? (
        <p className="mt-6 text-sm text-muted-foreground">
          <Loader2 className="mr-2 inline h-4 w-4 animate-spin" />
          {t("settings.loading")}
        </p>
      ) : null}

      {viewState.status === "error" ? (
        <div className="mt-6 flex items-center gap-3 rounded-lg border border-border bg-muted px-4 py-3 text-sm text-muted-foreground">
          {t("settings.loadError")}
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setViewState({ status: "loading" });
              setReloadKey((k) => k + 1);
            }}
          >
            {t("settings.retry")}
          </Button>
        </div>
      ) : null}

      {viewState.status === "ready" ? (
        <div className="mt-6 flex flex-col gap-6">
          {/* Estado de la conexión */}
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between gap-2">
                <CardTitle className="flex items-center gap-2 text-base">
                  <Wallet className="h-4 w-4 text-primary" />
                  {t("status.title")}
                </CardTitle>
                <Badge variant={connected ? "default" : "outline"}>
                  {connected
                    ? t("status.connected")
                    : t("status.disconnected")}
                </Badge>
              </div>
              <CardDescription>
                {connected && view?.publicKeyMasked
                  ? `${t("status.publicKeyLabel")}: ${view.publicKeyMasked}`
                  : t("status.disconnected")}
              </CardDescription>
            </CardHeader>
            <CardContent className="text-sm text-muted-foreground">
              {view?.hasWebhookSecret ? (
                <p className="flex items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 text-primary" />
                  {t("status.webhookSecretSaved")}
                </p>
              ) : (
                <p className="flex items-center gap-2">
                  <XCircle className="h-4 w-4 text-muted-foreground" />
                  {t("status.webhookSecretMissing")}
                </p>
              )}
            </CardContent>
          </Card>

          {/* Formulario de claves */}
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <KeyRound className="h-4 w-4 text-primary" />
                {t("form.title")}
              </CardTitle>
              <CardDescription>{t("form.desc")}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {!canEdit ? (
                <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
                  {t("form.adminOnly")}
                </p>
              ) : null}

              <div className="space-y-2">
                <Label htmlFor="wompi-private-key">
                  {t("form.privateKeyLabel")}
                </Label>
                <Input
                  id="wompi-private-key"
                  type="password"
                  value={form.privateKey}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, privateKey: e.target.value }))
                  }
                  placeholder="prv_test_..."
                  disabled={disabled}
                  autoComplete="off"
                />
                <p className="text-xs text-muted-foreground">
                  {t("form.privateKeyHint")}
                </p>
              </div>

              <div className="space-y-2">
                <Label htmlFor="wompi-public-key">
                  {t("form.publicKeyLabel")}
                </Label>
                <Input
                  id="wompi-public-key"
                  type="password"
                  value={form.publicKey}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, publicKey: e.target.value }))
                  }
                  placeholder="pub_test_..."
                  disabled={disabled}
                  autoComplete="off"
                />
                <p className="text-xs text-muted-foreground">
                  {t("form.publicKeyHint")}
                </p>
              </div>

              <div className="space-y-2">
                <Label htmlFor="wompi-webhook-secret">
                  {t("form.webhookSecretLabel")}
                </Label>
                <Input
                  id="wompi-webhook-secret"
                  type="password"
                  value={form.webhookSecret}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, webhookSecret: e.target.value }))
                  }
                  placeholder="..."
                  disabled={disabled}
                  autoComplete="off"
                />
                <p className="text-xs text-muted-foreground">
                  {t("form.webhookSecretHint")}
                </p>
              </div>

              {testResult ? (
                <PaymentsTestResultBanner outcome={testResult} />
              ) : null}

              <div className="flex items-center justify-end gap-2 pt-1">
                <GatedButton
                  variant="outline"
                  canAct={canEdit && connected}
                  gateReason={tGate("reasons.editPaymentKeys")}
                  title={connected ? undefined : t("test.needsKeys")}
                  onClick={handleTest}
                  disabled={testing}
                >
                  {testing ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    <PlugZap className="mr-2 h-4 w-4" />
                  )}
                  {t("test.button")}
                </GatedButton>
                <GatedButton
                  canAct={canEdit}
                  gateReason={tGate("reasons.editPaymentKeys")}
                  onClick={handleSave}
                  disabled={saving}
                >
                  {saving ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : null}
                  {t("form.save")}
                </GatedButton>
              </div>
            </CardContent>
          </Card>

          {/* Ayuda BYOA */}
          <Card>
            <CardHeader>
              <CardTitle className="text-base">{t("byoa.title")}</CardTitle>
              <CardDescription>{t("byoa.body")}</CardDescription>
            </CardHeader>
            <CardContent>
              <p className="text-sm font-medium text-foreground">
                {t("byoa.howTitle")}
              </p>
              <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
                <li>{t("byoa.howStep1")}</li>
                <li>{t("byoa.howStep2")}</li>
                <li>{t("byoa.howStep3")}</li>
              </ol>
            </CardContent>
          </Card>
        </div>
      ) : null}

      <BankAccountsSettings />
    </div>
  );
}
