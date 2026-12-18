"use client";

// ============================================================
// /pagos — "Pagos por confirmar" receipt review view.
//
// Gated client-side by `payments.receipt_review` AND the
// `payments_receipt_review_enabled` flag (off → unavailable state, no
// fetch) and by the `collections` plan module. Lists receipts pending
// review (processing/needs_review/failed by default) with request +
// extracted fields, match badge, authenticated file preview and
// admin+ confirm/reject actions with optional note/reason. All PII
// stays in the UI; nothing is logged to the console.
// ============================================================

import { useCallback, useEffect, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import {
  Check,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import { toast } from "sonner";

import {
  ModuleGateLoading,
  RequireModule,
} from "@/components/auth/require-module";
import {
  useFeature,
  useFeatureFlag,
  useFeatureFlags,
} from "@/components/providers/feature-flags-provider";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/hooks/use-auth";
import { hasMinRole } from "@/lib/auth/roles";
import { cn } from "@/lib/utils";

export interface ReceiptExtractedView {
  amount: string | null;
  currency: string | null;
  paid_at: string | null;
  reference: string | null;
  sender_name: string | null;
  recipient_name: string | null;
  recipient_account_last4: string | null;
  bank_name: string | null;
}

export interface ReceiptMatchView {
  amount_matches: boolean;
  expected_amount_cents: number;
  extracted_amount_cents: number | null;
  delta_cents: number | null;
}

export interface ReceiptRequestSummaryView {
  id: string;
  concept: string;
  amountCents: number;
  currency: string;
  status: string;
  expiresAt: string;
  dealId: string | null;
  contactId: string | null;
  conversationId: string | null;
}

export interface ReceiptDtoView {
  id: string;
  accountId: string;
  paymentRequestId: string;
  parserDocumentId: string | null;
  contactId: string | null;
  conversationId: string | null;
  messageId: string | null;
  status: "processing" | "needs_review" | "failed" | "confirmed" | "rejected";
  extracted: ReceiptExtractedView | null;
  match: ReceiptMatchView | null;
  reviewedByUserId: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  createdAt: string;
  updatedAt: string;
  contactName: string | null;
  detectedMime: string | null;
  originalFilename: string | null;
  fileAvailable: boolean;
  request: ReceiptRequestSummaryView | null;
}

export type ReceiptFilterMode = "pending" | "all";

export function receiptsQueryFor(mode: ReceiptFilterMode): string {
  if (mode === "all") return "limit=100";
  return "status=processing,needs_review,failed&limit=100";
}

export function matchBadgeKey(
  match: ReceiptMatchView | null,
): "matches" | "mismatch" | "noAmount" {
  if (!match) return "noAmount";
  if (match.amount_matches) return "matches";
  if (match.extracted_amount_cents === null) return "noAmount";
  return "mismatch";
}

export function formatReceiptAmount(
  amountCents: number,
  currency: string | null | undefined,
  locale: string,
): string {
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: currency || "COP",
      maximumFractionDigits: 0,
    }).format(amountCents / 100);
  } catch {
    return `${(amountCents / 100).toLocaleString(locale)} ${currency || "COP"}`;
  }
}

export function formatExtractedAmount(
  amount: string | null,
  currency: string | null,
  locale: string,
): string {
  if (!amount) return "";
  const [whole, frac = ""] = amount.split(".");
  const numeric = Number(whole);
  if (!Number.isFinite(numeric)) return amount;
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: currency || "COP",
      maximumFractionDigits: frac.replace(/0+$/, "") ? 2 : 0,
    }).format(numeric + (Number(frac) || 0) / 100);
  } catch {
    return `${amount} ${currency || "COP"}`;
  }
}

export function formatReceiptDate(iso: string | null, locale: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "America/Bogota",
    }).format(date);
  } catch {
    return iso;
  }
}

export function ReceiptsUnavailable() {
  const t = useTranslations("Payments.receipts");
  return (
    <section className="mx-auto flex max-w-lg flex-col items-center rounded-xl border border-dashed border-border bg-card px-6 py-12 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <ShieldAlert className="h-5 w-5" />
      </div>
      <h1 className="mt-4 text-xl font-semibold text-foreground">
        {t("unavailableTitle")}
      </h1>
      <p className="mt-2 text-sm text-muted-foreground">
        {t("unavailableDescription")}
      </p>
    </section>
  );
}

export function ReceiptsUpgradeFallback() {
  const t = useTranslations("Payments.receipts");
  return (
    <section className="mx-auto flex max-w-lg flex-col items-center rounded-xl border border-dashed border-border bg-card px-6 py-12 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary">
        <Sparkles className="h-5 w-5" />
      </div>
      <h1 className="mt-4 text-xl font-semibold text-foreground">
        {t("upgradeTitle")}
      </h1>
      <p className="mt-2 text-sm text-muted-foreground">
        {t("upgradeDescription")}
      </p>
      <Link
        href="/settings/billing"
        className={cn(buttonVariants({ variant: "default" }), "mt-5")}
      >
        {t("upgradeCta")}
      </Link>
    </section>
  );
}

function ReceiptsLoading() {
  const t = useTranslations("Payments.receipts");
  return (
    <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" />
      {t("loading")}
    </div>
  );
}

function Field({
  label,
  value,
}: {
  label: string;
  value: string | null | undefined;
}) {
  const t = useTranslations("Payments.receipts");
  return (
    <div className="min-w-0">
      <dt className="text-[11px] uppercase tracking-wider text-muted-foreground">
        {label}
      </dt>
      <dd className="truncate text-xs text-foreground">{value || t("fields.noData")}</dd>
    </div>
  );
}

export interface ReceiptCardProps {
  receipt: ReceiptDtoView;
  canReview: boolean;
  busyAction?: "confirm" | "reject" | null;
  onConfirm?: (id: string, note: string) => void | Promise<void>;
  onReject?: (id: string, reason: string) => void | Promise<void>;
}

export function ReceiptCard({
  receipt,
  canReview,
  busyAction = null,
  onConfirm,
  onReject,
}: ReceiptCardProps) {
  const t = useTranslations("Payments.receipts");
  const locale = useLocale();
  const [panel, setPanel] = useState<"confirm" | "reject" | null>(null);
  const [note, setNote] = useState("");

  const reviewable =
    receipt.status === "needs_review" || receipt.status === "failed";
  const matchKey = matchBadgeKey(receipt.match);
  const extracted = receipt.extracted;
  const request = receipt.request;
  const fileUrl = `/api/payments/receipts/${receipt.id}/file`;
  const mime = receipt.detectedMime ?? "";
  const isImage = mime.startsWith("image/");
  const isPdf = mime === "application/pdf";
  const matchClass =
    matchKey === "matches"
      ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
      : matchKey === "mismatch"
        ? "border-destructive/40 bg-destructive/10 text-destructive"
        : "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300";

  const submitConfirm = async () => {
    if (!onConfirm) return;
    await onConfirm(receipt.id, note.trim());
    setPanel(null);
    setNote("");
  };
  const submitReject = async () => {
    if (!onReject) return;
    await onReject(receipt.id, note.trim());
    setPanel(null);
    setNote("");
  };

  return (
    <Card data-receipt-id={receipt.id} data-receipt-status={receipt.status}>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <CardTitle>
              {request?.concept || t("fields.concept")}
            </CardTitle>
            <p className="mt-1 text-xs text-muted-foreground">
              {formatReceiptDate(receipt.createdAt, locale)}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {request ? (
              <Badge variant="outline" data-request-status={request.status}>
                {t(`requestStatus.${request.status as "pending"}`)}
              </Badge>
            ) : null}
            <Badge variant="outline" data-status={receipt.status}>
              {t(`status.${receipt.status}`)}
            </Badge>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field
            label={t("fields.expectedAmount")}
            value={
              request
                ? formatReceiptAmount(
                    request.amountCents,
                    request.currency,
                    locale,
                  )
                : null
            }
          />
          <Field
            label={t("fields.contact")}
            value={
              receipt.contactName ||
              (receipt.contactId ? receipt.contactId.slice(0, 8) : null)
            }
          />
          <Field
            label={t("fields.requestStatus")}
            value={
              request ? t(`requestStatus.${request.status as "pending"}`) : null
            }
          />
          <Field
            label={t("fields.receiptStatus")}
            value={t(`status.${receipt.status}`)}
          />
          <Field
            label={t("fields.extractedAmount")}
            value={
              extracted?.amount
                ? formatExtractedAmount(
                    extracted.amount,
                    extracted.currency ?? request?.currency ?? "COP",
                    locale,
                  )
                : null
            }
          />
          <Field label={t("fields.paidAt")} value={extracted?.paid_at} />
          <Field label={t("fields.reference")} value={extracted?.reference} />
          <Field label={t("fields.sender")} value={extracted?.sender_name} />
          <Field
            label={t("fields.recipient")}
            value={extracted?.recipient_name}
          />
          <Field
            label={t("fields.recipientAccount")}
            value={extracted?.recipient_account_last4}
          />
          <Field label={t("fields.bank")} value={extracted?.bank_name} />
          <Field
            label={t("fields.reviewNote")}
            value={receipt.reviewNote}
          />
        </dl>

        <div className="flex flex-wrap items-center gap-2">
          <Badge
            variant="outline"
            className={matchClass}
            data-match={matchKey}
          >
            {t(`match.${matchKey}`)}
          </Badge>
          {matchKey === "mismatch" && receipt.match?.delta_cents != null ? (
            <span className="text-xs text-muted-foreground">
              {t("match.delta")}:{" "}
              {formatReceiptAmount(
                Math.abs(receipt.match.delta_cents),
                request?.currency ?? "COP",
                locale,
              )}
            </span>
          ) : null}
        </div>

        <div className="overflow-hidden rounded-lg border border-border bg-muted/20">
          {receipt.fileAvailable && isImage ? (
            <Image
              src={fileUrl}
              alt={receipt.originalFilename ?? t("fields.receiptStatus")}
              width={960}
              height={720}
              unoptimized
              className="max-h-96 w-full object-contain"
            />
          ) : receipt.fileAvailable && isPdf ? (
            <iframe
              src={fileUrl}
              title={receipt.originalFilename ?? t("fields.receiptStatus")}
              className="h-96 w-full bg-background"
            />
          ) : receipt.fileAvailable ? (
            <div className="flex items-center justify-between gap-2 px-3 py-3 text-xs text-muted-foreground">
              <span>{t("actions.previewUnavailable")}</span>
              <a
                href={fileUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-primary underline"
              >
                <ExternalLink className="h-3 w-3" />
                {t("actions.openOriginal")}
              </a>
            </div>
          ) : (
            <div className="px-3 py-3 text-xs text-muted-foreground">
              {t("actions.previewUnavailable")}
            </div>
          )}
        </div>

        {canReview && reviewable ? (
          <div className="space-y-2">
            {panel === null ? (
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  className="h-8"
                  onClick={() => {
                    setNote("");
                    setPanel("confirm");
                  }}
                >
                  <Check className="mr-1 h-3.5 w-3.5" />
                  {t("actions.confirm")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8"
                  onClick={() => {
                    setNote("");
                    setPanel("reject");
                  }}
                >
                  <X className="mr-1 h-3.5 w-3.5" />
                  {t("actions.reject")}
                </Button>
              </div>
            ) : panel === "confirm" ? (
              <div
                className="space-y-2 rounded-lg border border-border bg-muted p-3"
                data-confirm-panel
              >
                <p className="text-sm font-medium text-foreground">
                  {t("actions.confirmTitle")}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t("actions.confirmWarning")}
                </p>
                <label className="block">
                  <span className="text-xs text-muted-foreground">
                    {t("actions.confirmNoteLabel")}
                  </span>
                  <Textarea
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder={t("actions.confirmNotePlaceholder")}
                    maxLength={1000}
                    className="mt-1 min-h-16 text-sm"
                  />
                </label>
                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-8"
                    onClick={() => setPanel(null)}
                    disabled={busyAction !== null}
                  >
                    {t("actions.cancel")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="h-8"
                    onClick={() => void submitConfirm()}
                    disabled={busyAction !== null}
                  >
                    {busyAction === "confirm" ? (
                      <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                    ) : null}
                    {busyAction === "confirm"
                      ? t("actions.confirming")
                      : t("actions.confirmSubmit")}
                  </Button>
                </div>
              </div>
            ) : (
              <div
                className="space-y-2 rounded-lg border border-border bg-muted p-3"
                data-reject-panel
              >
                <p className="text-sm font-medium text-foreground">
                  {t("actions.rejectTitle")}
                </p>
                <label className="block">
                  <span className="text-xs text-muted-foreground">
                    {t("actions.rejectReasonLabel")}
                  </span>
                  <Textarea
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder={t("actions.rejectReasonPlaceholder")}
                    maxLength={1000}
                    className="mt-1 min-h-16 text-sm"
                  />
                </label>
                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-8"
                    onClick={() => setPanel(null)}
                    disabled={busyAction !== null}
                  >
                    {t("actions.cancel")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-8"
                    onClick={() => void submitReject()}
                    disabled={busyAction !== null}
                  >
                    {busyAction === "reject" ? (
                      <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                    ) : null}
                    {busyAction === "reject"
                      ? t("actions.rejecting")
                      : t("actions.rejectSubmit")}
                  </Button>
                </div>
              </div>
            )}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function ReceiptsList({
  receipts,
  canReview,
  onConfirm,
  onReject,
  busyId = null,
  busyAction = null,
}: {
  receipts: ReceiptDtoView[];
  canReview: boolean;
  onConfirm: (id: string, note: string) => void | Promise<void>;
  onReject: (id: string, reason: string) => void | Promise<void>;
  busyId?: string | null;
  busyAction?: "confirm" | "reject" | null;
}) {
  return (
    <div className="space-y-3">
      {receipts.map((receipt) => (
        <ReceiptCard
          key={receipt.id}
          receipt={receipt}
          canReview={canReview}
          onConfirm={onConfirm}
          onReject={onReject}
          busyAction={busyId === receipt.id ? busyAction : null}
        />
      ))}
    </div>
  );
}

function PaymentReviewInner() {
  const t = useTranslations("Payments.receipts");
  const { accountRole, profileLoading } = useAuth();
  const canReview = !profileLoading && accountRole
    ? hasMinRole(accountRole, "admin")
    : false;

  const [mode, setMode] = useState<ReceiptFilterMode>("pending");
  const [receipts, setReceipts] = useState<ReceiptDtoView[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState<{
    id: string;
    action: "confirm" | "reject";
  } | null>(null);

  const load = useCallback(
    async (silent = false) => {
      if (silent) setRefreshing(true);
      else setLoading(true);
      setError(false);
      try {
        const res = await fetch(
          `/api/payments/receipts?${receiptsQueryFor(mode)}`,
          { cache: "no-store" },
        );
        const data = (await res.json().catch(() => null)) as
          | { receipts?: ReceiptDtoView[] }
          | null;
        if (!res.ok || !Array.isArray(data?.receipts)) {
          setError(true);
          return;
        }
        setReceipts(data.receipts);
      } catch {
        setError(true);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [mode],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const handleConfirm = useCallback(
    async (id: string, note: string) => {
      setBusy({ id, action: "confirm" });
      try {
        const res = await fetch(`/api/payments/receipts/${id}/confirm`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(note ? { note } : {}),
        });
        const data = (await res.json().catch(() => null)) as
          | { error?: string; confirmation_sent?: boolean }
          | null;
        if (!res.ok) {
          toast.error(data?.error || t("toasts.confirmFailed"));
          return;
        }
        toast.success(
          data?.confirmation_sent
            ? t("toasts.confirmedWithSend")
            : t("toasts.confirmed"),
        );
        await load(true);
      } catch {
        toast.error(t("toasts.confirmFailed"));
      } finally {
        setBusy(null);
      }
    },
    [load, t],
  );

  const handleReject = useCallback(
    async (id: string, reason: string) => {
      setBusy({ id, action: "reject" });
      try {
        const res = await fetch(`/api/payments/receipts/${id}/reject`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(reason ? { reason } : {}),
        });
        const data = (await res.json().catch(() => null)) as
          | { error?: string }
          | null;
        if (!res.ok) {
          toast.error(data?.error || t("toasts.rejectFailed"));
          return;
        }
        toast.success(t("toasts.rejected"));
        await load(true);
      } catch {
        toast.error(t("toasts.rejectFailed"));
      } finally {
        setBusy(null);
      }
    },
    [load, t],
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-foreground">
            {t("pageTitle")}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("pageDescription")}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant={mode === "pending" ? "default" : "outline"}
            className="h-8"
            onClick={() => setMode("pending")}
          >
            {t("filterPending")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={mode === "all" ? "default" : "outline"}
            className="h-8"
            onClick={() => setMode("all")}
          >
            {t("filterAll")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8"
            onClick={() => void load(true)}
            disabled={loading || refreshing}
          >
            <RefreshCw
              className={cn(
                "mr-1 h-3.5 w-3.5",
                refreshing && "animate-spin",
              )}
            />
            {refreshing ? t("refreshing") : t("refresh")}
          </Button>
        </div>
      </div>

      {!canReview ? (
        <p className="rounded-lg border border-border bg-muted px-3 py-2 text-xs text-muted-foreground">
          {t("reviewOnlyAdmin")}
        </p>
      ) : null}

      {loading ? (
        <ReceiptsLoading />
      ) : error ? (
        <div className="flex flex-col items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-4 text-sm text-destructive">
          <span>{t("loadError")}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8"
            onClick={() => void load()}
          >
            {t("retry")}
          </Button>
        </div>
      ) : receipts.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
          {mode === "pending" ? t("emptyPending") : t("empty")}
        </div>
      ) : (
        <ReceiptsList
          receipts={receipts}
          canReview={canReview}
          onConfirm={handleConfirm}
          onReject={handleReject}
          busyId={busy?.id ?? null}
          busyAction={busy?.action ?? null}
        />
      )}
    </div>
  );
}

export function PaymentReviewView() {
  const { loading } = useFeatureFlags();
  const feature = useFeature("payments.receipt_review");
  const flag = useFeatureFlag("payments_receipt_review_enabled");

  if (loading) return <ReceiptsLoading />;
  if (!feature || !flag) return <ReceiptsUnavailable />;

  return (
    <RequireModule
      module="collections"
      fallback={<ReceiptsUpgradeFallback />}
      loadingFallback={<ModuleGateLoading />}
    >
      <PaymentReviewInner />
    </RequireModule>
  );
}
