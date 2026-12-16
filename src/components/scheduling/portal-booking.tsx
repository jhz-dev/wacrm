"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle,
  Clock,
  Loader2,
  MapPin,
  RefreshCw,
  User,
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
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  SchedulingApiError,
  cancelPortalAppointment,
  fetchPortalAppointment,
  fetchPortalAvailability,
  reschedulePortalAppointment,
} from "@/lib/scheduling/client";
import { statusBadgeClass } from "@/lib/scheduling/agenda";
import { formatLocalDateTime } from "@/lib/scheduling/time";
import type {
  PortalAppointmentSummary,
  Slot,
} from "@/lib/scheduling/types";

export type PortalErrorKind =
  | "invalid"
  | "expired"
  | "notFound"
  | "unavailable"
  | "disabled"
  | "generic";

export type PortalViewMode = "view" | "reschedule" | "cancel";

export interface PortalBookingViewProps {
  summary: PortalAppointmentSummary | null;
  loadState: "loading" | "error" | "ready";
  errorKind?: PortalErrorKind | null;
  errorMessage?: string | null;
  mode?: PortalViewMode;
  slots?: Slot[];
  slotsLoading?: boolean;
  slotsError?: string | null;
  selectedSlot?: Slot | null;
  cancelReason?: string;
  submitting?: boolean;
  actionError?: string | null;
  successKey?: "successRescheduled" | "successCancelled" | null;
  onRetry?: () => void;
  onOpenReschedule?: () => void;
  onOpenCancel?: () => void;
  onBack?: () => void;
  onSelectSlot?: (slot: Slot) => void;
  onConfirmReschedule?: () => void;
  onConfirmCancel?: () => void;
  onCancelReasonChange?: (value: string) => void;
}

function portalErrorKindFromError(err: unknown): PortalErrorKind {
  if (err instanceof SchedulingApiError) {
    if (err.code === "portal_not_configured") return "unavailable";
    if (err.code === "portal_disabled") return "disabled";
    if (err.code === "token_expired" || err.status === 410) return "expired";
    if (err.code === "invalid_token" || err.status === 401) return "invalid";
    if (err.status === 404 || err.code === "not_found") return "notFound";
    if (err.status === 403) return "disabled";
    if (err.status === 503) return "unavailable";
  }
  return "generic";
}

function safeErrorMessage(err: unknown): string | null {
  if (err instanceof Error && err.message.trim() !== "") return err.message;
  return null;
}

function newRequestId(): string | undefined {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // ignore — idempotency key is optional
  }
  return undefined;
}

function formatPrice(cents: number, locale: string): string {
  const intlLocale =
    locale === "en"
      ? "en-US"
      : locale === "pt"
        ? "pt-BR"
        : locale === "ko"
          ? "ko-KR"
          : "es-CO";
  try {
    return new Intl.NumberFormat(intlLocale, {
      style: "currency",
      currency: "COP",
      maximumFractionDigits: 0,
    }).format(cents / 100);
  } catch {
    return `$${Math.round(cents / 100)}`;
  }
}

function formatPortalTime(iso: string, timezone: string): string {
  try {
    return formatLocalDateTime(new Date(iso), timezone);
  } catch {
    return iso;
  }
}

const ERROR_COPY: Record<
  Exclude<PortalErrorKind, "generic">,
  { title: string; body: string }
> = {
  invalid: {
    title: "portal.invalidTitle",
    body: "portal.invalidBody",
  },
  expired: {
    title: "portal.expiredTitle",
    body: "portal.expiredBody",
  },
  notFound: {
    title: "portal.notFoundTitle",
    body: "portal.notFoundBody",
  },
  unavailable: {
    title: "portal.unavailableTitle",
    body: "portal.unavailableBody",
  },
  disabled: {
    title: "portal.disabledTitle",
    body: "portal.disabledBody",
  },
};

function BrandHeader() {
  const t = useTranslations("Scheduling.portal");
  return (
    <header className="mb-6 flex items-center justify-between gap-3">
      <div className="flex items-center gap-2.5">
        <span className="flex size-9 items-center justify-center rounded-xl bg-primary/15 text-primary">
          <CalendarClock className="size-5" aria-hidden="true" />
        </span>
        <span className="text-sm font-semibold tracking-tight text-foreground">
          Chatteo
        </span>
      </div>
      <span className="text-[11px] text-muted-foreground">
        {t("poweredBy")}
      </span>
    </header>
  );
}

function StateCard({
  icon,
  title,
  body,
  onRetry,
}: {
  icon: ReactNode;
  title: string;
  body: string;
  onRetry?: () => void;
}) {
  const t = useTranslations("Scheduling.portal");
  return (
    <Card className="border-border bg-card shadow-sm">
      <CardHeader className="items-center text-center">
        <div className="mb-1 flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
          {icon}
        </div>
        <CardTitle className="text-lg text-foreground">{title}</CardTitle>
        <CardDescription className="text-muted-foreground">
          {body}
        </CardDescription>
      </CardHeader>
      {onRetry ? (
        <CardContent>
          <Button
            type="button"
            variant="outline"
            className="w-full"
            onClick={onRetry}
          >
            <RefreshCw className="size-4" aria-hidden="true" />
            {t("retry")}
          </Button>
        </CardContent>
      ) : null}
    </Card>
  );
}

function DetailsRow({
  icon,
  label,
  children,
}: {
  icon: ReactNode;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex gap-2.5">
      <span className="mt-0.5 text-muted-foreground" aria-hidden="true">
        {icon}
      </span>
      <div className="min-w-0">
        <dt className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
          {label}
        </dt>
        <dd className="mt-0.5 text-sm text-foreground">{children}</dd>
      </div>
    </div>
  );
}

export function PortalBookingView({
  summary,
  loadState,
  errorKind = null,
  errorMessage = null,
  mode = "view",
  slots = [],
  slotsLoading = false,
  slotsError = null,
  selectedSlot = null,
  cancelReason = "",
  submitting = false,
  actionError = null,
  successKey = null,
  onRetry,
  onOpenReschedule,
  onOpenCancel,
  onBack,
  onSelectSlot,
  onConfirmReschedule,
  onConfirmCancel,
  onCancelReasonChange,
}: PortalBookingViewProps) {
  const t = useTranslations("Scheduling");
  const locale = useLocale();

  if (loadState === "loading") {
    return (
      <div className="mx-auto w-full max-w-xl px-4 py-8 sm:py-12">
        <BrandHeader />
        <Card className="border-border bg-card shadow-sm">
          <CardContent
            role="status"
            className="flex flex-col items-center gap-3 py-12"
          >
            <Loader2
              className="size-6 animate-spin text-primary"
              aria-hidden="true"
            />
            <p className="text-sm text-muted-foreground">
              {t("portal.loading")}
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (loadState === "error") {
    const kind: PortalErrorKind = errorKind ?? "generic";
    const copy =
      kind === "generic"
        ? {
            title: "portal.unavailableTitle",
            body: "portal.errorGeneric",
          }
        : ERROR_COPY[kind];
    return (
      <div className="mx-auto w-full max-w-xl px-4 py-8 sm:py-12">
        <BrandHeader />
        <StateCard
          icon={<AlertTriangle className="size-5" aria-hidden="true" />}
          title={t(copy.title)}
          body={
            kind === "generic" && errorMessage
              ? errorMessage
              : t(copy.body)
          }
          onRetry={kind === "generic" ? onRetry : undefined}
        />
      </div>
    );
  }

  if (!summary) {
    return null;
  }

  const timezone = summary.timezone || "America/Bogota";
  const localStart = formatPortalTime(summary.starts_at, timezone);
  const activeStatus =
    summary.status === "held" ||
    summary.status === "pending_payment" ||
    summary.status === "confirmed";
  const showActions =
    activeStatus && (summary.can_reschedule || summary.can_cancel);
  const showPolicyBlocked =
    summary.status === "confirmed" &&
    !summary.can_reschedule &&
    !summary.can_cancel;
  const locationLabel = summary.location_text?.trim()
    ? summary.location_text.trim()
    : summary.location_mode
      ? t(`settings.services.locationModes.${summary.location_mode}`)
      : null;

  return (
    <div className="mx-auto w-full max-w-xl px-4 py-8 sm:py-12">
      <BrandHeader />

      {successKey ? (
        <div
          role="status"
          className="mb-4 flex items-start gap-2 rounded-xl border border-primary/30 bg-primary/10 px-3 py-2.5 text-sm text-foreground"
        >
          <CheckCircle
            className="mt-0.5 size-4 shrink-0 text-primary"
            aria-hidden="true"
          />
          <span>{t(`portal.${successKey}`)}</span>
        </div>
      ) : null}

      {actionError ? (
        <div
          role="alert"
          className="mb-4 flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
        >
          <AlertTriangle
            className="mt-0.5 size-4 shrink-0"
            aria-hidden="true"
          />
          <span>{actionError}</span>
        </div>
      ) : null}

      {summary.status === "pending_payment" ? (
        <div
          role="status"
          className="mb-4 flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-sm text-foreground"
        >
          <AlertTriangle
            className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-300"
            aria-hidden="true"
          />
          <div>
            <p className="font-medium">
              {t("portal.pendingPaymentTitle")}
            </p>
            <p className="text-xs text-muted-foreground">
              {summary.deposit_amount_cents !== null &&
              summary.deposit_amount_cents !== undefined
                ? t("portal.pendingPaymentBodyAmount", {
                    amount: formatPrice(
                      summary.deposit_amount_cents,
                      locale,
                    ),
                  })
                : t("portal.pendingPaymentBody")}
            </p>
          </div>
        </div>
      ) : null}

      <Card className="border-border bg-card shadow-sm">
        <CardHeader>
          <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
            {summary.business_name}
          </p>
          <div className="flex items-start justify-between gap-3">
            <CardTitle className="text-xl text-foreground">
              {summary.service_name || t("portal.title")}
            </CardTitle>
            <Badge
              variant="outline"
              className={statusBadgeClass(summary.status)}
            >
              {t(`statuses.${summary.status}`)}
            </Badge>
          </div>
          {summary.service_description ? (
            <CardDescription className="text-muted-foreground">
              {summary.service_description}
            </CardDescription>
          ) : null}
        </CardHeader>

        <CardContent className="space-y-5">
          <dl className="grid gap-4 sm:grid-cols-2">
            <DetailsRow
              icon={<Clock className="size-4" aria-hidden="true" />}
              label={t("portal.dateTimeLabel")}
            >
              <span className="block font-medium">{localStart}</span>
              <span className="text-xs text-muted-foreground">
                {t("portal.timezoneLabel", { timezone })}
              </span>
            </DetailsRow>
            <DetailsRow
              icon={<User className="size-4" aria-hidden="true" />}
              label={t("portal.staffLabel")}
            >
              {summary.staff_name}
              {summary.staff_title ? (
                <span className="block text-xs text-muted-foreground">
                  {summary.staff_title}
                </span>
              ) : null}
            </DetailsRow>
            {locationLabel ? (
              <DetailsRow
                icon={<MapPin className="size-4" aria-hidden="true" />}
                label={t("portal.locationLabel")}
              >
                {locationLabel}
              </DetailsRow>
            ) : null}
            {summary.price_cents !== null &&
            summary.price_cents !== undefined ? (
              <DetailsRow
                icon={<CalendarClock className="size-4" aria-hidden="true" />}
                label={t("portal.priceLabel")}
              >
                {formatPrice(summary.price_cents, locale)}
              </DetailsRow>
            ) : null}
            {summary.deposit_amount_cents !== null &&
            summary.deposit_amount_cents !== undefined ? (
              <DetailsRow
                icon={<CalendarClock className="size-4" aria-hidden="true" />}
                label={t("portal.depositLabel")}
              >
                {formatPrice(summary.deposit_amount_cents, locale)}
                {summary.deposit_paid
                  ? ` · ${t("portal.depositPaid")}`
                  : ` · ${t("portal.depositPending")}`}
              </DetailsRow>
            ) : null}
          </dl>

          {summary.policy_text ? (
            <div className="rounded-lg border border-border bg-muted/40 px-3 py-2.5">
              <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                {t("portal.policyLabel")}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {summary.policy_text}
              </p>
            </div>
          ) : null}

          {mode === "view" && showActions ? (
            <div className="flex flex-col gap-2 sm:flex-row">
              {summary.can_reschedule ? (
                <Button
                  type="button"
                  className="w-full sm:flex-1"
                  onClick={onOpenReschedule}
                >
                  {t("portal.reschedule")}
                </Button>
              ) : null}
              {summary.can_cancel ? (
                <Button
                  type="button"
                  variant="destructive"
                  className="w-full sm:flex-1"
                  onClick={onOpenCancel}
                >
                  {t("portal.cancel")}
                </Button>
              ) : null}
            </div>
          ) : null}

          {mode === "view" && showPolicyBlocked ? (
            <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              {t("portal.policyBlocked")}
            </p>
          ) : null}

          {mode === "reschedule" ? (
            <section
              aria-label={t("portal.confirmRescheduleTitle")}
              className="space-y-3 border-t border-border pt-4"
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-foreground">
                  {t("portal.chooseNewTime")}
                </h2>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={onBack}
                  disabled={submitting}
                >
                  {t("portal.back")}
                </Button>
              </div>

              {slotsLoading ? (
                <div
                  role="status"
                  className="flex items-center gap-2 text-xs text-muted-foreground"
                >
                  <Loader2
                    className="size-4 animate-spin"
                    aria-hidden="true"
                  />
                  {t("portal.loadingSlots")}
                </div>
              ) : slotsError ? (
                <p role="alert" className="text-xs text-destructive">
                  {slotsError}
                </p>
              ) : slots.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {t("portal.noSlots")}
                </p>
              ) : (
                <div className="max-h-72 space-y-1.5 overflow-y-auto pr-1">
                  {slots.map((slot) => {
                    const selected =
                      selectedSlot?.starts_at === slot.starts_at &&
                      selectedSlot?.staff_id === slot.staff_id;
                    return (
                      <button
                        key={`${slot.starts_at}-${slot.staff_id}`}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => onSelectSlot?.(slot)}
                        disabled={submitting}
                        className={`flex w-full items-center justify-between rounded-lg border px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                          selected
                            ? "border-primary bg-primary/10 text-foreground"
                            : "border-border bg-background text-foreground hover:bg-muted"
                        }`}
                      >
                        <span>
                          {t("portal.slotOption", {
                            date: slot.start_local,
                            staff: slot.staff_name,
                          })}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {selectedSlot ? (
                <div
                  role="region"
                  aria-label={t("portal.confirmRescheduleTitle")}
                  className="space-y-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-3"
                >
                  <p className="text-sm font-medium text-foreground">
                    {t("portal.confirmRescheduleTitle")}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {t("portal.confirmRescheduleBody", {
                      date: selectedSlot.start_local,
                      staff: selectedSlot.staff_name,
                    })}
                  </p>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Button
                      type="button"
                      className="w-full sm:flex-1"
                      onClick={onConfirmReschedule}
                      disabled={submitting}
                    >
                      {submitting ? (
                        <>
                          <Loader2
                            className="size-4 animate-spin"
                            aria-hidden="true"
                          />
                          {t("portal.rescheduling")}
                        </>
                      ) : (
                        t("portal.confirmReschedule")
                      )}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      className="w-full sm:w-auto"
                      onClick={onBack}
                      disabled={submitting}
                    >
                      {t("portal.back")}
                    </Button>
                  </div>
                </div>
              ) : null}
            </section>
          ) : null}

          {mode === "cancel" ? (
            <section
              aria-label={t("portal.confirmCancelTitle")}
              className="space-y-3 border-t border-border pt-4"
            >
              <h2 className="text-sm font-semibold text-foreground">
                {t("portal.confirmCancelTitle")}
              </h2>
              <p className="text-xs text-muted-foreground">
                {t("portal.confirmCancelBody")}
              </p>
              <div className="space-y-1.5">
                <Label htmlFor="portal-cancel-reason">
                  {t("portal.cancelReasonLabel")}
                </Label>
                <Textarea
                  id="portal-cancel-reason"
                  value={cancelReason}
                  onChange={(event) =>
                    onCancelReasonChange?.(event.target.value)
                  }
                  placeholder={t("portal.cancelReasonPlaceholder")}
                  maxLength={200}
                  rows={2}
                  disabled={submitting}
                />
              </div>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Button
                  type="button"
                  variant="destructive"
                  className="w-full sm:flex-1"
                  onClick={onConfirmCancel}
                  disabled={submitting}
                >
                  {submitting ? (
                    <>
                      <Loader2
                        className="size-4 animate-spin"
                        aria-hidden="true"
                      />
                      {t("portal.cancelling")}
                    </>
                  ) : (
                    t("portal.confirmCancel")
                  )}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="w-full sm:w-auto"
                  onClick={onBack}
                  disabled={submitting}
                >
                  {t("portal.back")}
                </Button>
              </div>
            </section>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}

export function PortalBooking({ token }: { token: string }) {
  const t = useTranslations("Scheduling.portal");
  const [summary, setSummary] = useState<PortalAppointmentSummary | null>(null);
  const [loadState, setLoadState] =
    useState<PortalBookingViewProps["loadState"]>("loading");
  const [errorKind, setErrorKind] = useState<PortalErrorKind | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [mode, setMode] = useState<PortalViewMode>("view");
  const [slots, setSlots] = useState<Slot[]>([]);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [slotsError, setSlotsError] = useState<string | null>(null);
  const [selectedSlot, setSelectedSlot] = useState<Slot | null>(null);
  const [cancelReason, setCancelReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [successKey, setSuccessKey] = useState<
    PortalBookingViewProps["successKey"]
  >(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoadState("loading");
      try {
        const data = await fetchPortalAppointment(token);
        if (cancelled) return;
        setSummary(data);
        setErrorKind(null);
        setErrorMessage(null);
        setLoadState("ready");
      } catch (err) {
        if (cancelled) return;
        setErrorKind(portalErrorKindFromError(err));
        setErrorMessage(safeErrorMessage(err));
        setSummary(null);
        setLoadState("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token, refreshTick]);

  async function openReschedule() {
    setMode("reschedule");
    setSelectedSlot(null);
    setActionError(null);
    setSlotsError(null);
    setSlots([]);
    setSlotsLoading(true);
    try {
      const response = await fetchPortalAvailability(token);
      setSlots(response.slots ?? []);
    } catch (err) {
      setSlotsError(safeErrorMessage(err) || t("slotsFailed"));
    } finally {
      setSlotsLoading(false);
    }
  }

  function openCancel() {
    setMode("cancel");
    setCancelReason("");
    setActionError(null);
  }

  function backToView() {
    setMode("view");
    setSelectedSlot(null);
    setActionError(null);
  }

  async function confirmReschedule() {
    if (!selectedSlot) return;
    setSubmitting(true);
    setActionError(null);
    try {
      await reschedulePortalAppointment(token, {
        starts_at: selectedSlot.starts_at,
        request_id: newRequestId(),
      });
      setSuccessKey("successRescheduled");
      setMode("view");
      setSelectedSlot(null);
      setRefreshTick((value) => value + 1);
    } catch (err) {
      setActionError(safeErrorMessage(err) || t("errorGeneric"));
    } finally {
      setSubmitting(false);
    }
  }

  async function confirmCancel() {
    setSubmitting(true);
    setActionError(null);
    try {
      await cancelPortalAppointment(token, {
        reason: cancelReason.trim() || null,
        request_id: newRequestId(),
      });
      setSuccessKey("successCancelled");
      setMode("view");
      setRefreshTick((value) => value + 1);
    } catch (err) {
      setActionError(safeErrorMessage(err) || t("errorGeneric"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main>
      <PortalBookingView
        summary={summary}
        loadState={loadState}
        errorKind={errorKind}
        errorMessage={errorMessage}
        mode={mode}
        slots={slots}
        slotsLoading={slotsLoading}
        slotsError={slotsError}
        selectedSlot={selectedSlot}
        cancelReason={cancelReason}
        submitting={submitting}
        actionError={actionError}
        successKey={successKey}
        onRetry={() => setRefreshTick((value) => value + 1)}
        onOpenReschedule={openReschedule}
        onOpenCancel={openCancel}
        onBack={backToView}
        onSelectSlot={setSelectedSlot}
        onConfirmReschedule={confirmReschedule}
        onConfirmCancel={confirmCancel}
        onCancelReasonChange={setCancelReason}
      />
    </main>
  );
}
