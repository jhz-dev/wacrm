"use client";

// ============================================================
// Wizard de onboarding self-serve (T5.2) — 5 pasos:
//   1. Conectar WhatsApp  → deep-link a /settings?tab=whatsapp
//   2. Conectar Wompi BYOA → deep-link a /settings/payments
//   3. Elegir vertical     → seed de KB + clonado de la plantilla
//      de flow (best-effort, ver lib/onboarding/confirm-vertical).
//   4. Tu negocio          → captura de KB del negocio (opcional)
//   5. Plantillas WhatsApp → sugerencias IA + catálogo, submit a Meta
//      (opcional). Va al final para usar la info del negocio.
//
// Los pasos 1-2 se marcan por DETECCIÓN EN VIVO (GET /api/onboarding),
// no por flags persistidos: el usuario abre los ajustes en otra
// pantalla, vuelve, y el checkmark refleja la realidad. Los pasos 3-5
// persisten en accounts.onboarding_state (071).
//
// Skippable por diseño (recomendado, nunca obligatorio): "Omitir por
// ahora" cierra el wizard; el SetupChecklist del dashboard sigue
// guiando la configuración pendiente.
//
// WizardBody es la vista pura (props + draft local) para testearla
// con renderToStaticMarkup; OnboardingWizard es el contenedor con los
// efectos (fetch inicial + refresco al volver a la pestaña).
// ============================================================

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import {
  BookOpen,
  Check,
  CreditCard,
  Dumbbell,
  GraduationCap,
  LayoutTemplate,
  MessageCircle,
  Stethoscope,
  Store,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { Vertical } from "@/lib/ai/verticals";
import { VERTICALS } from "@/lib/ai/verticals";
import { confirmVertical } from "@/lib/onboarding/confirm-vertical";
import { stepStatus, type OnboardingState } from "@/lib/onboarding/state";
import type { TemplateCatalogResponse } from "@/lib/whatsapp/template-catalog";
import { BusinessStep } from "./business-step";
import { TemplatesStep } from "./templates-step";
import {
  fetchOnboarding,
  makeVerticalConfirmActions,
  skipOnboarding,
  type OnboardingSnapshot,
} from "@/lib/onboarding/wizard";
import { cn } from "@/lib/utils";

const STEP_ICONS = {
  whatsapp: MessageCircle,
  payments: CreditCard,
  templates: LayoutTemplate,
  vertical: Store,
  business: BookOpen,
} as const;

const VERTICAL_ICONS = {
  gym: Dumbbell,
  classes: GraduationCap,
  clinic: Stethoscope,
  shop: Store,
} as const;

const STEP_HREFS = {
  whatsapp: "/settings?tab=whatsapp",
  payments: "/settings/payments",
  business: "/settings",
} as const;

export interface WizardBodyProps {
  snapshot: OnboardingSnapshot;
  confirming: boolean;
  skipping: boolean;
  /** Error explícito (carga/skip fallido) — se muestra como alerta. */
  error: string | null;
  /** El confirm absorbió fallos best-effort (seed o clone). */
  partial: boolean;
  /** La vertical se acaba de confirmar en esta sesión: habilita el
   *  paso "Tu negocio" aunque haya vertical sin kbCapturedAt. */
  businessUnlocked?: boolean;
  /** Optional preloaded catalog / selection for SSR tests and previews. */
  templatesCatalog?: TemplateCatalogResponse | null;
  templatesInitialSelected?: string[];
  /** Optional forced step index for SSR tests / previews. */
  initialAdvanced?: number;
  onConfirm: (vertical: Vertical, businessName: string) => void;
  onSkip: () => void;
  /** El paso business guardó: actualiza snapshot y refresca. */
  onBusinessCompleted?: (state: OnboardingState | undefined) => void;
  /** El paso templates se marcó como completado/omitido. */
  onTemplatesCompleted?: () => void;
}

export function WizardBody({
  snapshot,
  confirming,
  skipping,
  error,
  partial,
  businessUnlocked = false,
  templatesCatalog = null,
  templatesInitialSelected = [],
  initialAdvanced = 0,
  onConfirm,
  onSkip,
  onBusinessCompleted,
  onTemplatesCompleted,
}: WizardBodyProps) {
  const t = useTranslations("Onboarding");
  const steps = stepStatus(snapshot.state, snapshot.detected);
  const { state } = snapshot;
  const hasBusinessCapture = state.kbCapturedAt !== undefined;
  // El marker persistido (businessPending) retoma el paso business
  // tras un reload; las cuentas legacy (vertical + completedAt sin
  // marker) NO se fuerzan de vuelta al wizard. Un confirm en esta
  // sesión (businessUnlocked) sigue desbloqueando el paso 4.
  const businessResumable =
    state.businessPending === true && !hasBusinessCapture;
  const legacyCompleted =
    state.vertical !== undefined &&
    !hasBusinessCapture &&
    !businessUnlocked &&
    !businessResumable;
  const templatesPendingFlow =
    state.templatesPending === true &&
    state.templatesCompletedAt === undefined;
  const legacyBusinessClosed = hasBusinessCapture && !templatesPendingFlow;
  const closed =
    snapshot.finished ||
    state.skipped === true ||
    legacyCompleted ||
    legacyBusinessClosed;

  // Índice visible: el primer paso pendiente, pero el usuario puede
  // avanzar con "Continuar" sin conectar (pasos recomendados, no
  // bloqueantes). `advanced` nunca retrocede la vista. Recién
  // confirmada la vertical, el siguiente paso es "Tu negocio"; al
  // guardarlo, el wizard avanza al paso de plantillas.
  const [advanced, setAdvanced] = useState(initialAdvanced);
  const pendingIndex = steps.findIndex((s) => !s.done);
  const businessIndex = steps.findIndex((s) => s.id === "business");
  const forceBusiness =
    state.vertical !== undefined &&
    !hasBusinessCapture &&
    (businessUnlocked || state.businessPending === true);
  const visibleIndex = closed
    ? steps.length - 1
    : forceBusiness
      ? businessIndex
      : Math.min(Math.max(pendingIndex < 0 ? 0 : pendingIndex, advanced), steps.length - 1);
  const current = steps[visibleIndex];

  // Draft del paso 3.
  const [selected, setSelected] = useState<Vertical | null>(null);
  const [businessName, setBusinessName] = useState(snapshot.accountName);

  if (closed) {
    return (
      <div className="mx-auto w-full max-w-2xl space-y-4">
        <Card>
          <CardHeader className="items-center text-center">
            <div className="mb-2 flex size-12 items-center justify-center rounded-xl bg-status-good/15">
              <Check className="size-6 text-status-good" aria-hidden />
            </div>
            <CardTitle className="text-xl">{t("finished.title")}</CardTitle>
            <CardDescription>{t("finished.description")}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col items-center gap-3">
            {partial ? (
              <p
                role="status"
                className="max-w-md text-center text-sm text-muted-foreground"
              >
                {t("steps.vertical.partialWarning")}
              </p>
            ) : null}
            <Link href="/dashboard">
              <Button>{t("finished.action")}</Button>
            </Link>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-2xl space-y-4">
      <header className="space-y-1 text-center">
        <h1 className="text-2xl font-semibold text-foreground">
          {t("pageTitle")}
        </h1>
        <p className="text-sm text-muted-foreground">{t("pageSubtitle")}</p>
      </header>

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {partial ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t("steps.vertical.partialWarning")}
        </p>
      ) : null}

      {/* Stepper con checkmarks (estado real: detección + persistido). */}
      <ol className="flex items-center justify-center gap-2" aria-label={t("stepOf", { current: visibleIndex + 1, total: steps.length })}>
        {steps.map((s, i) => {
          const Icon = STEP_ICONS[s.id];
          return (
            <li key={s.id} className="flex items-center gap-2">
              {i > 0 ? <span className="h-px w-6 bg-border" aria-hidden /> : null}
              <span
                className={cn(
                  "flex size-8 items-center justify-center rounded-full border text-sm",
                  s.done
                    ? "border-status-good bg-status-good text-white"
                    : i === visibleIndex
                      ? "border-primary text-primary"
                      : "border-border text-muted-foreground",
                )}
                aria-current={i === visibleIndex ? "step" : undefined}
              >
                {s.done ? <Check className="size-4" aria-hidden /> : <Icon className="size-4" aria-hidden />}
              </span>
              <span className="sr-only">
                {t(`steps.${s.id}.title`)} —{" "}
                {s.done ? t(`steps.${s.id}.done`) : t(`steps.${s.id}.pending`)}
              </span>
            </li>
          );
        })}
      </ol>
      <p className="text-center text-xs text-muted-foreground">
        {t("stepOf", { current: visibleIndex + 1, total: steps.length })}
      </p>

      <Card>
        <CardHeader>
          <CardTitle>{t(`steps.${current.id}.title`)}</CardTitle>
          <CardDescription>{t(`steps.${current.id}.description`)}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {current.id === "business" ? (
            <BusinessStep
              initialDescription={snapshot.state.businessDescription}
              initialProfile={snapshot.state.businessProfile}
              initialWebsiteUrl={snapshot.state.websiteUrl}
              showPerConversation={Boolean(
                snapshot.plan?.is_business &&
                  snapshot.plan.enforcement_enabled,
              )}
              planMaxPerConversation={
                snapshot.plan?.plan_max_per_conversation ?? 10
              }
              initialMaxPerConversation={
                snapshot.plan?.max_per_conversation_override ??
                snapshot.plan?.plan_max_per_conversation ??
                10
              }
              onCompleted={(state) => {
                setAdvanced(steps.length - 1);
                onBusinessCompleted?.(state);
              }}
            />
          ) : current.id === "templates" ? (
            <TemplatesStep
              initialCatalog={templatesCatalog}
              initialSelected={templatesInitialSelected}
              whatsappConnected={snapshot.detected.whatsapp}
              onCompleted={onTemplatesCompleted}
            />
          ) : current.id === "vertical" ? (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {VERTICALS.map((v) => {
                  const Icon = VERTICAL_ICONS[v];
                  const isSelected = selected === v;
                  return (
                    <button
                      key={v}
                      type="button"
                      onClick={() => setSelected(v)}
                      aria-pressed={isSelected}
                      className={cn(
                        "flex flex-col gap-1 rounded-xl border p-4 text-left transition-colors",
                        isSelected
                          ? "border-primary bg-primary/5"
                          : "border-border hover:border-primary/40",
                      )}
                    >
                      <span className="flex items-center gap-2 text-sm font-medium text-foreground">
                        <Icon className="size-4 text-primary" aria-hidden />
                        {t(`verticals.${v}.name`)}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {t(`verticals.${v}.description`)}
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="space-y-2">
                <Label htmlFor="onboarding-business-name">
                  {t("steps.vertical.businessNameLabel")}
                </Label>
                <Input
                  id="onboarding-business-name"
                  value={businessName}
                  placeholder={t("steps.vertical.businessNamePlaceholder")}
                  onChange={(e) => setBusinessName(e.target.value)}
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">
                  {selected ? t(`verticals.${selected}.name`) : t("steps.vertical.pending")}
                </span>
                <Button
                  disabled={selected === null || confirming}
                  onClick={() => selected && onConfirm(selected, businessName)}
                >
                  {confirming
                    ? t("steps.vertical.confirming")
                    : t("steps.vertical.confirm")}
                </Button>
              </div>
            </>
          ) : (
            <>
              <p
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs",
                  current.done
                    ? "border-status-good/40 bg-status-good/10 text-status-good"
                    : "border-border text-muted-foreground",
                )}
              >
                {current.done ? (
                  <Check className="size-3" aria-hidden />
                ) : null}
                {current.done
                  ? t(`steps.${current.id}.done`)
                  : t(`steps.${current.id}.pending`)}
              </p>
              <div className="flex items-center justify-between gap-2">
                <Link
                  href={STEP_HREFS[current.id]}
                  className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
                >
                  {t(`steps.${current.id}.action`)}
                </Link>
                <Button
                  variant="outline"
                  onClick={() => setAdvanced(visibleIndex + 1)}
                  disabled={visibleIndex >= steps.length - 1}
                >
                  {t("continue")}
                </Button>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      <div className="flex justify-center">
        <Button variant="ghost" size="sm" onClick={onSkip} disabled={skipping}>
          {skipping ? t("skipping") : t("skip")}
        </Button>
      </div>
    </div>
  );
}

/** Rama de carga fallida del contenedor. Componente propio (no inline)
 *  para que el copy literal ("Reintentar") sea testeable con
 *  renderToStaticMarkup, sin efectos ni jsdom (K2c FIX 4). */
export function OnboardingLoadError({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  const t = useTranslations("Onboarding");
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-16">
      <p role="alert" className="text-sm text-destructive">
        {message}
      </p>
      <Button variant="outline" size="sm" onClick={onRetry}>
        {t("retry")}
      </Button>
    </div>
  );
}

export function OnboardingWizard() {
  const t = useTranslations("Onboarding");
  const [snapshot, setSnapshot] = useState<OnboardingSnapshot | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [skipping, setSkipping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [partial, setPartial] = useState(false);
  const [businessUnlocked, setBusinessUnlocked] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const next = await fetchOnboarding();
      setSnapshot(next);
      setError(null);
      return true;
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t("loadFailed"),
      );
      return false;
    }
  }, [t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // El usuario conecta WhatsApp/Wompi en otra pantalla y vuelve:
  // la detección en vivo se refresca al recuperar la pestaña.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refresh]);

  const handleConfirm = useCallback(
    async (vertical: Vertical, businessName: string) => {
      setConfirming(true);
      setError(null);
      // Best-effort por contrato: confirmVertical absorbe los fallos
      // de clone/seed y los reporta en errors. L4: si la cuenta ya
      // tenía confirmada ESTA vertical, el clonado se omite para no
      // duplicar el flow (POST /api/flows inserta un draft por llamada).
      const result = await confirmVertical({
        vertical,
        businessName,
        alreadyConfirmed: snapshot?.state.vertical === vertical,
        ...makeVerticalConfirmActions(),
      });
      setPartial(result.errors.length > 0);
      // Recién confirmada la vertical: ofrecer "Tu negocio" (opcional).
      if (result.completed) setBusinessUnlocked(true);
      await refresh();
      setConfirming(false);
    },
    [refresh, snapshot?.state.vertical],
  );

  const handleSkip = useCallback(async () => {
    setSkipping(true);
    setError(null);
    try {
      await skipOnboarding();
      setBusinessUnlocked(false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("skipFailed"));
    } finally {
      setSkipping(false);
    }
  }, [refresh, t]);

  const handleBusinessCompleted = useCallback(
    async (nextState: OnboardingState | undefined) => {
      if (nextState) {
        setSnapshot((prev) =>
          prev ? { ...prev, state: nextState } : prev,
        );
      }
      setBusinessUnlocked(false);
      await refresh();
    },
    [refresh],
  );

  const handleTemplatesCompleted = useCallback(async () => {
    await refresh();
  }, [refresh]);

  if (!snapshot) {
    if (error) {
      return (
        <OnboardingLoadError message={error} onRetry={() => void refresh()} />
      );
    }
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-16">
        <div className="size-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    );
  }

  return (
    <WizardBody
      snapshot={snapshot}
      confirming={confirming}
      skipping={skipping}
      error={error}
      partial={partial}
      businessUnlocked={businessUnlocked}
      onConfirm={(vertical, businessName) =>
        void handleConfirm(vertical, businessName)
      }
      onSkip={() => void handleSkip()}
      onBusinessCompleted={(state) => void handleBusinessCompleted(state)}
      onTemplatesCompleted={() => void handleTemplatesCompleted()}
    />
  );
}
