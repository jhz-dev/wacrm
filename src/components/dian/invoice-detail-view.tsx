"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Loader2,
  Mail,
  MessageCircle,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  Trash2,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";

import { Button, buttonVariants } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { hasMinRole } from "@/lib/auth/roles";
import {
  DIAN_POLL_INTERVAL_MS,
  DianApiError,
  canReconcileDianInvoice,
  canRetryDianInvoice,
  cancelDianInvoice,
  createDianInvoiceDraft,
  dianErrorMessage,
  dianErrorKey,
  dianEventKey,
  dianInvoiceFileUrl,
  dianInvoiceNumberDisplay,
  dianLineFormFromRow,
  dianMicrosToQuantityString,
  dianWithholdingFormFromRates,
  deleteDianInvoiceDraft,
  emptyDianLineForm,
  formatCOP,
  generateDianIdempotencyKey,
  getDianContactProfile,
  getDianInvoice,
  hasPendingDianInvoices,
  previewDianInvoice,
  reconcileDianInvoice,
  retryDianInvoice,
  type DianContactProfileRow,
  type DianDeliveryChannel,
  type DianEventRow,
  type DianInvoiceDetail,
  type DianInvoiceItemRow,
  type DianInvoiceRow,
  type DianLineForm,
  type DianWithholdingFormValues,
} from "@/lib/dian/client";
import { createClient } from "@/lib/supabase/client";
import { cn } from "@/lib/utils";

import {
  ContactPicker,
  type DianContactOption,
} from "./contact-picker";
import {
  ContactProfileForm,
  ContactProfileSummary,
} from "./contact-profile-form";
import { ConfirmInvoiceDialog } from "./confirm-invoice-dialog";
import { CreditNoteDialog } from "./credit-note-dialog";
import {
  DianEnvironmentBadge,
  DianInvoiceStatusBadge,
} from "./dian-badges";
import { SendInvoiceDialog } from "./send-invoice-dialog";
import { formatDianDateTime } from "./format";
import { InvoiceDraftEditor } from "./invoice-draft-editor";

const STATUS_BANNER_CLASSES: Record<string, string> = {
  queued: "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200",
  submitted: "border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300",
  accepted:
    "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  rejected: "border-destructive/30 bg-destructive/10 text-destructive",
  failed: "border-destructive/30 bg-destructive/10 text-destructive",
  cancelled: "border-border bg-muted text-muted-foreground",
};

export function InvoiceItemsSummary({
  items,
}: {
  items: DianInvoiceItemRow[];
}) {
  const t = useTranslations("Dian");
  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <h2 className="text-sm font-semibold text-foreground">
        {t("invoices.detail.itemsTitle")}
      </h2>
      {items.length === 0 ? (
        <p className="mt-2 text-xs text-muted-foreground">
          {t("invoices.items.empty")}
        </p>
      ) : (
        <ul className="mt-3 space-y-2">
          {items.map((item) => (
            <li
              key={item.id || item.line_number}
              className="flex items-start justify-between gap-3 border-b border-border pb-2 text-xs last:border-b-0 last:pb-0"
            >
              <div className="min-w-0">
                <p className="text-foreground">{item.description}</p>
                <p className="mt-0.5 text-muted-foreground">
                  {dianMicrosToQuantityString(item.quantity_micros)} ×{" "}
                  {formatCOP(item.unit_price_cents)}
                  {item.discount_cents > 0
                    ? ` · ${t("invoices.totals.discounts")} ${formatCOP(item.discount_cents)}`
                    : ""}{" "}
                  · {t(`taxTypes.${item.tax_type}`)}{" "}
                  {item.tax_type === "iva" ||
                  item.tax_type === "inc" ||
                  item.tax_type === "ica"
                    ? `(${item.tax_rate_bp / 100}%)`
                    : ""}
                </p>
              </div>
              <span className="shrink-0 tabular-nums text-foreground">
                {formatCOP(item.line_total_cents)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function InvoiceTotalsSummary({
  invoice,
}: {
  invoice: DianInvoiceRow;
}) {
  const t = useTranslations("Dian");
  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <h2 className="text-sm font-semibold text-foreground">
        {t("invoices.detail.totalsTitle")}
      </h2>
      <dl className="mt-3 space-y-1 text-xs">
        <div className="flex justify-between gap-3">
          <dt className="text-muted-foreground">
            {t("invoices.totals.subtotal")}
          </dt>
          <dd className="tabular-nums text-foreground">
            {formatCOP(invoice.subtotal_cents)}
          </dd>
        </div>
        {invoice.discounts_cents > 0 ? (
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">
              {t("invoices.totals.discounts")}
            </dt>
            <dd className="tabular-nums text-foreground">
              {formatCOP(invoice.discounts_cents)}
            </dd>
          </div>
        ) : null}
        <div className="flex justify-between gap-3">
          <dt className="text-muted-foreground">
            {t("invoices.totals.iva")}
          </dt>
          <dd className="tabular-nums text-foreground">
            {formatCOP(invoice.iva_cents)}
          </dd>
        </div>
        {invoice.inc_cents > 0 ? (
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">
              {t("invoices.totals.inc")}
            </dt>
            <dd className="tabular-nums text-foreground">
              {formatCOP(invoice.inc_cents)}
            </dd>
          </div>
        ) : null}
        {invoice.ica_cents > 0 ? (
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">
              {t("invoices.totals.ica")}
            </dt>
            <dd className="tabular-nums text-foreground">
              {formatCOP(invoice.ica_cents)}
            </dd>
          </div>
        ) : null}
        {invoice.withholding_total_cents > 0 ? (
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">
              {t("invoices.totals.withholdings")}
            </dt>
            <dd className="tabular-nums text-foreground">
              - {formatCOP(invoice.withholding_total_cents)}
            </dd>
          </div>
        ) : null}
        <div className="flex justify-between gap-3 border-t border-border pt-1.5 text-sm font-semibold">
          <dt className="text-foreground">{t("invoices.totals.total")}</dt>
          <dd className="tabular-nums text-foreground">
            {formatCOP(invoice.total_cents)}
          </dd>
        </div>
      </dl>
    </section>
  );
}

export function InvoiceTimeline({ events }: { events: DianEventRow[] }) {
  const t = useTranslations("Dian");
  const locale = useLocale();
  const sorted = [...events].sort((a, b) =>
    a.created_at.localeCompare(b.created_at),
  );
  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <h2 className="text-sm font-semibold text-foreground">
        {t("invoices.detail.eventsTitle")}
      </h2>
      {sorted.length === 0 ? (
        <p className="mt-2 text-xs text-muted-foreground">
          {t("invoices.detail.noEvents")}
        </p>
      ) : (
        <ol className="mt-3 space-y-2">
          {sorted.map((event) => {
            const key = dianEventKey(event.event_type);
            const channel =
              event.payload &&
              typeof event.payload.channel === "string"
                ? event.payload.channel
                : null;
            const errorCode =
              event.payload && typeof event.payload.error_code === "string"
                ? event.payload.error_code
                : null;
            const errorKey = dianErrorKey(errorCode);
            return (
              <li
                key={event.id}
                className="flex flex-wrap items-baseline justify-between gap-2 border-l-2 border-border pl-3 text-xs"
              >
                <span className="font-medium text-foreground">
                  {key ? t(key) : event.event_type}
                  {channel === "whatsapp" || channel === "email" ? (
                    <span className="ml-1.5 font-normal text-muted-foreground">
                      ·{" "}
                      {channel === "whatsapp"
                        ? t("delivery.channelWhatsapp")
                        : t("delivery.channelEmail")}
                    </span>
                  ) : null}
                  {event.event_type === "delivery_failed" && errorCode ? (
                    <span className="ml-1.5 font-normal text-destructive">
                      · {errorKey ? t(errorKey) : errorCode}
                    </span>
                  ) : null}
                </span>
                <span className="text-muted-foreground">
                  {formatDianDateTime(event.created_at, locale)}
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

export interface InvoiceDetailContentProps {
  detail: DianInvoiceDetail;
  canWrite: boolean;
  isAdmin: boolean;
  contactId: string | null;
  contact: DianContactOption | null;
  profile: DianContactProfileRow | null;
  profileLoading: boolean;
  profileError: boolean;
  profileEditing: boolean;
  onContactSelect: (contact: DianContactOption | null) => void;
  onProfileEditingChange: (editing: boolean) => void;
  onProfileSaved: (profile: DianContactProfileRow) => void;
  onRefresh: () => void | Promise<void>;
}

export function InvoiceDetailContent({
  detail,
  canWrite,
  isAdmin,
  contactId,
  contact,
  profile,
  profileLoading,
  profileError,
  profileEditing,
  onContactSelect,
  onProfileEditingChange,
  onProfileSaved,
  onRefresh,
}: InvoiceDetailContentProps) {
  const t = useTranslations("Dian");
  const locale = useLocale();
  const router = useRouter();
  const { invoice, items, events, config } = detail;
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  const [sendChannel, setSendChannel] =
    useState<DianDeliveryChannel>("whatsapp");
  const [creditNoteOpen, setCreditNoteOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [cufeCopied, setCufeCopied] = useState(false);
  const emailConfigured = detail.delivery?.emailConfigured !== false;

  const displayNumber = dianInvoiceNumberDisplay(invoice);
  const environment = config?.environment ?? invoice.provider_environment;
  const pending = hasPendingDianInvoices([invoice]);
  const errorKey = dianErrorKey(invoice.error_code);
  const contactLabel =
    contact?.name?.trim() ||
    contact?.phone?.trim() ||
    (contactId ? `${contactId.slice(0, 8)}…` : "—");

  async function runAction(
    key: string,
    action: () => Promise<void>,
    successText: string,
  ) {
    if (busyAction) return;
    setBusyAction(key);
    setActionError("");
    try {
      await action();
      toast.success(successText);
      await onRefresh();
    } catch (err) {
      setActionError(dianErrorMessage(err, t, t("invoices.detail.actionError")));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCancelDraft() {
    if (!canWrite) return;
    if (
      typeof window !== "undefined" &&
      !window.confirm(t("invoices.detail.cancelDraftConfirm"))
    ) {
      return;
    }
    await runAction(
      "cancel",
      async () => {
        await cancelDianInvoice(invoice.id);
      },
      t("invoices.detail.cancelledToast"),
    );
  }

  async function handleDeleteDraft() {
    if (!isAdmin) return;
    if (
      typeof window !== "undefined" &&
      !window.confirm(t("invoices.detail.deleteConfirm"))
    ) {
      return;
    }
    setBusyAction("delete");
    setActionError("");
    try {
      await deleteDianInvoiceDraft(invoice.id);
      toast.success(t("invoices.detail.deleteToast"));
      router.push("/facturacion");
    } catch (err) {
      setActionError(dianErrorMessage(err, t, t("invoices.detail.actionError")));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRetry() {
    if (!canWrite || !canRetryDianInvoice(invoice, isAdmin)) return;
    await runAction(
      "retry",
      async () => {
        await retryDianInvoice(invoice.id);
      },
      t("invoices.detail.retryToast"),
    );
  }

  async function handleReconcile() {
    if (!isAdmin) return;
    await runAction(
      "reconcile",
      async () => {
        await reconcileDianInvoice(invoice.id);
      },
      t("invoices.detail.reconcileToast"),
    );
  }

  async function handleCreateCorrected() {
    if (!canWrite || busyAction) return;
    setBusyAction("corrected");
    setActionError("");
    try {
      const lines: DianLineForm[] =
        items.length > 0
          ? items.map((item) => dianLineFormFromRow(item))
          : [emptyDianLineForm()];
      const withholdings: DianWithholdingFormValues =
        dianWithholdingFormFromRates(invoice.withholding_rates);
      const preview = previewDianInvoice(lines, withholdings);
      if (!preview.ok) {
        setActionError(
          dianErrorMessage(
            new DianApiError(400, preview.code, ""),
            t,
            t("invoices.detail.actionError"),
          ),
        );
        return;
      }
      const created = await createDianInvoiceDraft({
        contactId: invoice.contact_id,
        conversationId: invoice.conversation_id,
        issueDate: new Date().toISOString().slice(0, 10),
        notes: invoice.notes,
        items: preview.items,
        withholdingRates: preview.rates,
        idempotencyKey: generateDianIdempotencyKey("corrected"),
        source: "manual",
      });
      toast.success(t("invoices.detail.correctedToast"));
      router.push(`/facturacion/${created.invoice.id}`);
    } catch (err) {
      setActionError(dianErrorMessage(err, t, t("invoices.detail.actionError")));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCopyCufe() {
    if (!invoice.cufe) return;
    try {
      if (
        typeof navigator !== "undefined" &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === "function"
      ) {
        await navigator.clipboard.writeText(invoice.cufe);
      }
      setCufeCopied(true);
      toast.success(t("invoices.detail.copiedCufe"));
    } catch {
      toast.error(t("invoices.detail.copyCufeError"));
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Link
            href="/facturacion"
            className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {t("invoices.detail.back")}
          </Link>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <h1 className="truncate text-xl font-bold tracking-tight text-foreground">
              {displayNumber ?? t("invoices.noNumber")}
            </h1>
            <DianInvoiceStatusBadge status={invoice.status} />
            {environment ? (
              <DianEnvironmentBadge environment={environment} />
            ) : null}
            <span className="text-xs text-muted-foreground">
              {t(`documentTypes.${invoice.document_type}`)}
            </span>
          </div>
          <p className="mt-1 text-sm font-medium tabular-nums text-foreground">
            {formatCOP(invoice.total_cents)}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {invoice.status === "draft" && canWrite ? (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={busyAction !== null}
                onClick={() => void handleCancelDraft()}
              >
                {busyAction === "cancel" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <XCircle className="h-3.5 w-3.5" />
                )}
                {t("invoices.detail.cancelDraft")}
              </Button>
              <Button
                size="sm"
                onClick={() => setConfirmOpen(true)}
                disabled={busyAction !== null}
              >
                <Send className="h-3.5 w-3.5" />
                {t("invoices.detail.confirmButton")}
              </Button>
            </>
          ) : null}
          {invoice.status === "draft" && isAdmin ? (
            <Button
              size="sm"
              variant="destructive"
              disabled={busyAction !== null}
              onClick={() => void handleDeleteDraft()}
            >
              {busyAction === "delete" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Trash2 className="h-3.5 w-3.5" />
              )}
              {t("invoices.detail.deleteDraft")}
            </Button>
          ) : null}
          {invoice.status === "failed" &&
          canWrite &&
          canRetryDianInvoice(invoice, isAdmin) &&
          invoice.error_code !== "submission_uncertain" ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busyAction !== null}
              onClick={() => void handleRetry()}
            >
              {busyAction === "retry" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RotateCcw className="h-3.5 w-3.5" />
              )}
              {busyAction === "retry"
                ? t("invoices.detail.retrying")
                : t("invoices.detail.retry")}
            </Button>
          ) : null}
          {(invoice.status === "submitted" ||
            (invoice.status === "failed" &&
              invoice.error_code === "submission_uncertain")) &&
          isAdmin &&
          canReconcileDianInvoice(invoice) ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busyAction !== null}
              onClick={() => void handleReconcile()}
            >
              {busyAction === "reconcile" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              {busyAction === "reconcile"
                ? t("invoices.detail.reconciling")
                : t("invoices.detail.reconcile")}
            </Button>
          ) : null}
          {invoice.status === "rejected" && canWrite ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busyAction !== null}
              onClick={() => void handleCreateCorrected()}
            >
              {busyAction === "corrected" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              {busyAction === "corrected"
                ? t("invoices.detail.creatingCorrected")
                : t("invoices.detail.createCorrected")}
            </Button>
          ) : null}
        </div>
      </div>

      {!canWrite ? (
        <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {t("invoices.detail.readOnly")}
        </p>
      ) : null}

      {actionError ? (
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {actionError}
        </div>
      ) : null}

      {invoice.status !== "draft" ? (
        <section className="rounded-xl border border-border bg-card p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">
              {t("invoices.detail.contactLabel")}
            </h2>
            <span className="text-xs text-muted-foreground">
              {t("invoices.detail.issueDate")}: {invoice.issue_date}
            </span>
          </div>
          <p className="mt-1 text-xs text-foreground">{contactLabel}</p>
          <div className="mt-2">
            <ContactProfileSummary
              profile={profile}
              fallback={t("invoices.detail.notAvailable")}
            />
          </div>
        </section>
      ) : null}

      {invoice.status === "draft" ? (
        <>
          <section className="space-y-3 rounded-xl border border-border bg-card p-4">
            <div>
              <h2 className="text-sm font-semibold text-foreground">
                {t("invoices.detail.contactLabel")}
              </h2>
              <p className="mt-1 text-xs text-muted-foreground">
                {t("invoices.create.contactHint")}
              </p>
            </div>
            <ContactPicker
              selected={
                contact ??
                (contactId ? { id: contactId, name: null, phone: null } : null)
              }
              onSelect={onContactSelect}
              disabled={!canWrite}
            />
            {contactId ? (
              profileLoading ? (
                <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  {t("contactProfile.loading")}
                </p>
              ) : profileError ? (
                <p role="alert" className="text-xs text-destructive">
                  {t("contactProfile.loadError")}
                </p>
              ) : canWrite && (profileEditing || !profile) ? (
                <ContactProfileForm
                  key={contactId}
                  contactId={contactId}
                  profile={profile}
                  canWrite={canWrite}
                  onSaved={(saved) => {
                    onProfileSaved(saved);
                    onProfileEditingChange(false);
                  }}
                  onCancel={
                    profile ? () => onProfileEditingChange(false) : undefined
                  }
                />
              ) : (
                <div className="space-y-2">
                  <ContactProfileSummary
                    profile={profile}
                    fallback={t("invoices.detail.notAvailable")}
                  />
                  {canWrite ? (
                    <div className="flex justify-end">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => onProfileEditingChange(true)}
                      >
                        {t("contactProfile.edit")}
                      </Button>
                    </div>
                  ) : null}
                </div>
              )
            ) : null}
          </section>

          <InvoiceDraftEditor
            key={`${invoice.id}:${invoice.updated_at}`}
            invoice={invoice}
            items={items}
            contactId={contactId}
            canWrite={canWrite}
            onSaved={() => onRefresh()}
          />
        </>
      ) : null}

      {invoice.status === "queued" || invoice.status === "submitted" ? (
        <div
          role="status"
          className={cn(
            "flex items-start gap-2 rounded-lg border px-3 py-2 text-xs",
            STATUS_BANNER_CLASSES[invoice.status],
          )}
        >
          <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin" />
          <div>
            <p className="font-medium">
              {invoice.status === "queued"
                ? t("invoices.detail.queuedNote")
                : t("invoices.detail.submittedNote")}
            </p>
            {pending ? (
              <p className="mt-0.5 opacity-80">{t("invoices.polling")}</p>
            ) : null}
          </div>
        </div>
      ) : null}

      {invoice.status === "accepted" ? (
        <section className="space-y-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4">
          <div className="flex flex-wrap items-center gap-2 text-sm text-emerald-800 dark:text-emerald-200">
            <Check className="h-4 w-4" />
            <span className="font-medium">{t("invoices.detail.acceptedNote")}</span>
          </div>
          {invoice.cufe ? (
            <div className="space-y-1">
              <p className="text-xs font-medium text-foreground">
                {t("invoices.detail.cufe")}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <code className="min-w-0 flex-1 break-all rounded-md border border-border bg-background px-2 py-1.5 font-mono text-[11px] text-foreground">
                  {invoice.cufe}
                </code>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => void handleCopyCufe()}
                >
                  {cufeCopied ? (
                    <Check className="h-3 w-3" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  {cufeCopied
                    ? t("invoices.detail.copiedCufe")
                    : t("invoices.detail.copyCufe")}
                </Button>
              </div>
            </div>
          ) : null}
          <div className="grid gap-2 text-xs sm:grid-cols-2">
            <div>
              <p className="text-muted-foreground">
                {t("invoices.detail.provider")}
              </p>
              <p className="text-foreground">
                {invoice.provider ?? "—"}
                {invoice.provider_environment
                  ? ` · ${t(`environments.${invoice.provider_environment}`)}`
                  : ""}
              </p>
            </div>
            <div>
              <p className="text-muted-foreground">
                {t("invoices.detail.providerDocumentId")}
              </p>
              <p className="break-all text-foreground">
                {invoice.provider_document_id ?? "—"}
              </p>
            </div>
            <div>
              <p className="text-muted-foreground">
                {t("invoices.detail.acceptedAt")}
              </p>
              <p className="text-foreground">
                {formatDianDateTime(invoice.accepted_at, locale)}
              </p>
            </div>
            <div>
              <p className="text-muted-foreground">
                {t("invoices.detail.prefixNumber")}
              </p>
              <p className="text-foreground">
                {displayNumber ?? "—"}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {invoice.xml_path ? (
              <a
                href={dianInvoiceFileUrl(invoice.id, "xml")}
                className={cn(buttonVariants({ variant: "outline", size: "xs" }))}
              >
                <Download className="h-3 w-3" />
                {t("invoices.detail.downloadXml")}
              </a>
            ) : null}
            {invoice.pdf_path ? (
              <a
                href={dianInvoiceFileUrl(invoice.id, "pdf")}
                target="_blank"
                rel="noopener noreferrer"
                className={cn(buttonVariants({ variant: "outline", size: "xs" }))}
              >
                <Download className="h-3 w-3" />
                {t("invoices.detail.downloadPdf")}
              </a>
            ) : null}
            {!invoice.xml_path && !invoice.pdf_path ? (
              <span className="text-xs text-muted-foreground">
                {t("invoices.detail.docsPending")}
              </span>
            ) : null}
            {invoice.qr_url ? (
              <a
                href={invoice.qr_url}
                target="_blank"
                rel="noopener noreferrer"
                className={cn(buttonVariants({ variant: "outline", size: "xs" }))}
              >
                <ExternalLink className="h-3 w-3" />
                {t("invoices.detail.qrLink")}
              </a>
            ) : null}
          </div>
          {canWrite ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busyAction !== null}
                onClick={() => {
                  setSendChannel("whatsapp");
                  setSendOpen(true);
                }}
              >
                <MessageCircle className="h-3 w-3" />
                {t("delivery.triggerWhatsapp")}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busyAction !== null || !emailConfigured}
                onClick={() => {
                  setSendChannel("email");
                  setSendOpen(true);
                }}
              >
                <Mail className="h-3 w-3" />
                {t("delivery.triggerEmail")}
              </Button>
              {invoice.document_type === "invoice" ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busyAction !== null}
                  onClick={() => setCreditNoteOpen(true)}
                >
                  <FileText className="h-3 w-3" />
                  {t("creditNote.trigger")}
                </Button>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {invoice.status === "rejected" ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div className="space-y-1">
            <p className="font-medium">{t("invoices.detail.rejectionTitle")}</p>
            <p>
              {errorKey ? t(errorKey) : invoice.error_message ?? invoice.error_code}
            </p>
            {invoice.error_message && errorKey ? (
              <p className="break-words opacity-80">{invoice.error_message}</p>
            ) : null}
            {invoice.rejected_at ? (
              <p className="opacity-80">
                {formatDianDateTime(invoice.rejected_at, locale)}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      {invoice.status === "failed" ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div className="space-y-1">
            {invoice.error_code === "submission_uncertain" ? (
              <>
                <p className="font-medium">
                  {t("invoices.detail.submissionUncertainTitle")}
                </p>
                <p>{t("invoices.detail.submissionUncertainDescription")}</p>
                {!isAdmin ? (
                  <p>{t("invoices.detail.submissionUncertainAdminOnly")}</p>
                ) : null}
              </>
            ) : (
              <>
                <p className="font-medium">{t("invoices.detail.failedTitle")}</p>
                <p>
                  {errorKey
                    ? t(errorKey)
                    : invoice.error_message ?? invoice.error_code}
                </p>
                {invoice.error_message && errorKey ? (
                  <p className="break-words opacity-80">{invoice.error_message}</p>
                ) : null}
              </>
            )}
          </div>
        </div>
      ) : null}

      {invoice.status === "cancelled" ? (
        <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {t("invoices.detail.cancelledNote")}
        </div>
      ) : null}

      {invoice.status !== "draft" ? (
        <div className="grid gap-4 lg:grid-cols-3">
          <div className="lg:col-span-2">
            <InvoiceItemsSummary items={items} />
          </div>
          <InvoiceTotalsSummary invoice={invoice} />
        </div>
      ) : null}

      {invoice.status !== "draft" && invoice.notes ? (
        <section className="rounded-xl border border-border bg-card p-4">
          <h2 className="text-sm font-semibold text-foreground">
            {t("invoices.detail.notes")}
          </h2>
          <p className="mt-2 whitespace-pre-wrap text-xs text-foreground">
            {invoice.notes}
          </p>
        </section>
      ) : null}

      {invoice.status !== "draft" ? (
        <InvoiceTimeline events={events} />
      ) : null}

      {invoice.status === "draft" && events.length > 0 ? (
        <InvoiceTimeline events={events} />
      ) : null}

      {confirmOpen ? (
        <ConfirmInvoiceDialog
          invoice={invoice}
          items={items}
          config={config ?? null}
          contactName={contactLabel}
          profile={profile}
          onClose={() => setConfirmOpen(false)}
          onConfirmed={() => onRefresh()}
        />
      ) : null}

      {sendOpen ? (
        <SendInvoiceDialog
          invoice={invoice}
          profile={profile}
          contactEmail={contact?.email ?? null}
          emailConfigured={emailConfigured}
          initialChannel={sendChannel}
          onClose={() => setSendOpen(false)}
          onSent={() => onRefresh()}
        />
      ) : null}

      {creditNoteOpen && invoice.document_type === "invoice" ? (
        <CreditNoteDialog
          invoice={invoice}
          items={items}
          onClose={() => setCreditNoteOpen(false)}
          onCreated={(created) => {
            router.push(`/facturacion/${created.id}`);
          }}
        />
      ) : null}
    </div>
  );
}

export function InvoiceDetailView({ id }: { id: string }) {
  const t = useTranslations("Dian");
  const router = useRouter();
  const { accountRole, profileLoading: authProfileLoading } = useAuth();
  const canWrite =
    !authProfileLoading && accountRole
      ? hasMinRole(accountRole, "agent")
      : false;
  const isAdmin =
    !authProfileLoading && accountRole
      ? hasMinRole(accountRole, "admin")
      : false;

  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "error"; notFound: boolean }
    | { status: "ready"; detail: DianInvoiceDetail }
  >({ status: "loading" });
  const [contactId, setContactId] = useState<string | null>(null);
  const [contact, setContact] = useState<DianContactOption | null>(null);
  const [profile, setProfile] = useState<DianContactProfileRow | null>(null);
  const [profileLoading, setProfileLoading] = useState(false);
  const [profileError, setProfileError] = useState(false);
  const [profileEditing, setProfileEditing] = useState(false);

  const requestSeq = useRef(0);
  const contactSeq = useRef(0);
  const contactInitialized = useRef(false);

  const loadContactData = useCallback(
    async (nextId: string | null, known?: DianContactOption) => {
      const seq = ++contactSeq.current;
      if (!nextId) {
        setContact(null);
        setProfile(null);
        setProfileLoading(false);
        setProfileError(false);
        setProfileEditing(false);
        return;
      }
      setProfileLoading(true);
      setProfileError(false);
      if (known) setContact(known);
      else setContact((prev) => (prev?.id === nextId ? prev : { id: nextId }));
      let loadedContact: DianContactOption | null = null;
      try {
        const supabase = createClient();
        const { data } = await supabase
          .from("contacts")
          .select("id, name, phone, email")
          .eq("id", nextId)
          .maybeSingle();
        if (data) {
          const row = data as {
            id: string;
            name: string | null;
            phone: string | null;
            email?: string | null;
          };
          loadedContact = {
            id: row.id,
            name: row.name,
            phone: row.phone,
            email: row.email ?? null,
          };
        }
      } catch {
        loadedContact = null;
      }
      let loadedProfile: DianContactProfileRow | null = null;
      let failed = false;
      try {
        loadedProfile = await getDianContactProfile(nextId);
      } catch {
        failed = true;
      }
      if (seq !== contactSeq.current) return;
      if (loadedContact) setContact(loadedContact);
      setProfile(loadedProfile);
      setProfileError(failed);
      setProfileEditing(loadedProfile === null && !failed);
      setProfileLoading(false);
    },
    [],
  );

  const load = useCallback((): Promise<void> => {
    const seq = ++requestSeq.current;
    return getDianInvoice(id).then(
        (detail) => {
          if (seq !== requestSeq.current) return;
          setState({ status: "ready", detail });
          if (!contactInitialized.current) {
            contactInitialized.current = true;
            setContactId(detail.invoice.contact_id);
            void loadContactData(detail.invoice.contact_id);
          }
        },
        (err: unknown) => {
          if (seq !== requestSeq.current) return;
          if (err instanceof DianApiError && err.status === 404) {
            setState({ status: "error", notFound: true });
          } else {
            setState({ status: "error", notFound: false });
          }
        },
      );
  }, [id, loadContactData]);

  useEffect(() => {
    void load();
    return () => {
      requestSeq.current += 1;
      contactSeq.current += 1;
    };
  }, [load]);

  const invoice =
    state.status === "ready" ? state.detail.invoice : null;
  const pending = invoice ? hasPendingDianInvoices([invoice]) : false;

  useEffect(() => {
    if (!pending) return;
    const tick = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState !== "visible"
      ) {
        return;
      }
      void load();
    };
    const interval = window.setInterval(tick, DIAN_POLL_INTERVAL_MS);
    const onVisibility = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "visible"
      ) {
        void load();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [pending, load]);

  if (state.status === "loading") {
    return (
      <div className="space-y-3">
        <Link
          href="/facturacion"
          className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          {t("invoices.detail.back")}
        </Link>
        <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t("invoices.detail.loading")}
        </div>
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div className="space-y-3">
        <Link
          href="/facturacion"
          className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          {t("invoices.detail.back")}
        </Link>
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          <span>
            {state.notFound
              ? t("invoices.detail.notFound")
              : t("invoices.detail.loadError")}
          </span>
          {!state.notFound ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setState({ status: "loading" });
                void load();
              }}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {t("invoices.detail.retryLoad")}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              onClick={() => router.push("/facturacion")}
            >
              {t("invoices.detail.back")}
            </Button>
          )}
        </div>
      </div>
    );
  }

  return (
    <InvoiceDetailContent
      detail={state.detail}
      canWrite={canWrite}
      isAdmin={isAdmin}
      contactId={contactId}
      contact={contact}
      profile={profile}
      profileLoading={profileLoading}
      profileError={profileError}
      profileEditing={profileEditing}
      onContactSelect={(next) => {
        contactInitialized.current = true;
        setContactId(next?.id ?? null);
        void loadContactData(next?.id ?? null, next ?? undefined);
      }}
      onProfileEditingChange={setProfileEditing}
      onProfileSaved={(saved) => {
        setProfile(saved);
        setProfileEditing(false);
      }}
      onRefresh={() => load()}
    />
  );
}
