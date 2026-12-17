"use client";

// ============================================================
// Inbox CollectionsPanel — manual transfer / Bre-B flow.
//
// Rendered inside CollectionsPanel only when both the
// `payments.bank_transfer` entitlement and the
// `payments_bank_transfer_enabled` flag are on. Keeps the existing
// Wompi link flow untouched. Lists bank accounts, lets the admin pick
// one (default preselected), creates a manual payment request with
// amount/concept (pesos → cents via pesosToCents) and shows the
// instructions + contact request history.
// ============================================================

import { useCallback, useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Check, Copy, Landmark, X } from "lucide-react";
import { toast } from "sonner";

import { useFeatureFlag, useFeature } from "@/components/providers/feature-flags-provider";
import { Button } from "@/components/ui/button";
import { pesosToCents } from "@/lib/collections/amounts";
import { useAuth } from "@/hooks/use-auth";
import type { BankAccountDto } from "@/lib/payments/validation";
import type { Contact, Deal } from "@/types";

type ManualRequestStatus =
  | "pending"
  | "confirmed"
  | "rejected"
  | "expired"
  | "cancelled";

export interface ManualPaymentRequestItem {
  id: string;
  accountId?: string;
  contactId?: string | null;
  status: ManualRequestStatus;
  amountCents: number;
  currency?: string;
  concept: string;
  bankAccountSnapshot?: { label?: string; bankName?: string } | null;
  sentAt?: string | null;
  createdAt?: string;
}

export interface ManualPaymentPrefill {
  amount: string;
  dealId: string | null;
  concept: string;
}

export interface ManualReceiptStatusItem {
  id: string;
  paymentRequestId: string;
  status: string;
  createdAt?: string;
}

/** Latest receipt status per payment request (API returns newest first). */
export function latestReceiptStatusByRequest(
  receipts: readonly ManualReceiptStatusItem[],
): Record<string, string> {
  const sorted = [...receipts].sort((a, b) =>
    String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")),
  );
  const out: Record<string, string> = {};
  for (const receipt of sorted) {
    if (!receipt.paymentRequestId) continue;
    if (!out[receipt.paymentRequestId]) {
      out[receipt.paymentRequestId] = receipt.status;
    }
  }
  return out;
}

function receiptStatusCopyKey(status: string): string | null {
  switch (status) {
    case "processing":
      return "receiptStatusProcessing";
    case "needs_review":
      return "receiptStatusNeedsReview";
    case "failed":
      return "receiptStatusFailed";
    case "confirmed":
      return "receiptStatusConfirmed";
    case "rejected":
      return "receiptStatusRejected";
    default:
      return null;
  }
}

export function buildManualPaymentPrefill(
  deals: Deal[],
  displayName: string,
): ManualPaymentPrefill {
  const openDeal = deals.find((deal) => (deal.status ?? "open") === "open");
  return {
    amount: openDeal
      ? String(Math.max(0, Math.round(Number(openDeal.value) || 0)))
      : "",
    dealId: openDeal?.id ?? null,
    concept: displayName.trim().slice(0, 100),
  };
}

function formatAmount(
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
    return `${(amountCents / 100).toLocaleString(locale)} COP`;
  }
}

export function ManualPaymentRequestsList({
  requests,
  onCancel,
  cancellingId = null,
  canCancel = true,
  receiptStatusByRequestId = {},
}: {
  requests: ManualPaymentRequestItem[];
  onCancel: (id: string) => void | Promise<void>;
  cancellingId?: string | null;
  canCancel?: boolean;
  receiptStatusByRequestId?: Record<string, string>;
}) {
  const t = useTranslations("Collections.manual");
  const locale = useLocale();
  if (requests.length === 0) return null;

  const statusLabel = (status: string): string => {
    switch (status) {
      case "pending":
        return t("statusPending");
      case "confirmed":
        return t("statusConfirmed");
      case "rejected":
        return t("statusRejected");
      case "expired":
        return t("statusExpired");
      case "cancelled":
        return t("statusCancelled");
      default:
        return status;
    }
  };

  return (
    <div className="mt-2 space-y-1.5">
      <p className="px-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
        {t("requestsTitle")}
      </p>
      {requests.map((request) => {
        const pending = request.status === "pending";
        const label =
          request.bankAccountSnapshot?.label ??
          request.bankAccountSnapshot?.bankName ??
          "";
        const receiptStatus = receiptStatusByRequestId[request.id];
        const receiptCopyKey = receiptStatus
          ? receiptStatusCopyKey(receiptStatus)
          : null;
        return (
          <div
            key={request.id}
            className="rounded-lg bg-muted px-2.5 py-2 text-xs"
            data-request-status={request.status}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate font-medium text-foreground">
                {request.concept}
              </span>
              <span className="shrink-0 text-muted-foreground">
                {formatAmount(request.amountCents, request.currency, locale)}
              </span>
            </div>
            <div className="mt-1 flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-[11px] text-muted-foreground">
                <span className="font-medium">{statusLabel(request.status)}</span>
                {label ? ` · ${label}` : ""}
                {" · "}
                {request.sentAt ? t("sent") : t("notSentShort")}
              </span>
              {pending && canCancel ? (
                <button
                  type="button"
                  onClick={() => void onCancel(request.id)}
                  disabled={cancellingId === request.id}
                  className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-red-400 transition-colors hover:bg-background hover:text-red-300 disabled:opacity-50"
                >
                  {cancellingId === request.id
                    ? t("cancelling")
                    : t("cancelRequest")}
                </button>
              ) : null}
            </div>
            {receiptStatus ? (
              <div
                className="mt-1 truncate text-[11px] text-muted-foreground"
                data-receipt-status={receiptStatus}
              >
                {t("receiptLabel")}:{" "}
                {receiptCopyKey ? t(receiptCopyKey) : receiptStatus}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function ManualPaymentPanel({
  contact,
  deals,
  conversationId,
}: {
  contact: Contact | null;
  deals: Deal[];
  conversationId: string | null;
}) {
  const t = useTranslations("Collections.manual");
  const enabled = useFeature("payments.bank_transfer");
  const flagOn = useFeatureFlag("payments_bank_transfer_enabled");
  const visible = enabled && flagOn;
  const receiptFeature = useFeature("payments.receipt_review");
  const receiptFlag = useFeatureFlag("payments_receipt_review_enabled");
  const receiptReviewEnabled = receiptFeature && receiptFlag;
  const { accountId } = useAuth();

  const [accounts, setAccounts] = useState<BankAccountDto[]>([]);
  const [accountsLoading, setAccountsLoading] = useState(true);
  const [requests, setRequests] = useState<ManualPaymentRequestItem[]>([]);
  const [receipts, setReceipts] = useState<ManualReceiptStatusItem[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [amount, setAmount] = useState("");
  const [concept, setConcept] = useState("");
  const [dealId, setDealId] = useState<string | null>(null);
  const [bankAccountId, setBankAccountId] = useState<string>("");
  const [requestId, setRequestId] = useState<string | null>(null);
  const [result, setResult] = useState<{
    id: string;
    sent: boolean;
    instructionsText: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const contactId = contact?.id ?? null;

  const loadAccounts = useCallback(async () => {
    setAccountsLoading(true);
    try {
      const res = await fetch("/api/payments/bank-accounts");
      const data = (await res.json().catch(() => null)) as
        | { accounts?: BankAccountDto[] }
        | null;
      if (res.ok && Array.isArray(data?.accounts)) {
        setAccounts(data.accounts);
        const preferred =
          data.accounts.find((account) => account.isDefault) ??
          data.accounts[0];
        setBankAccountId((current) =>
          current && data.accounts?.some((a) => a.id === current)
            ? current
            : (preferred?.id ?? ""),
        );
      } else {
        setAccounts([]);
      }
    } catch {
      setAccounts([]);
    } finally {
      setAccountsLoading(false);
    }
  }, []);

  const loadRequests = useCallback(async () => {
    if (!contactId) return;
    try {
      const res = await fetch(
        `/api/payments/manual-requests?contactId=${encodeURIComponent(contactId)}&limit=50`,
      );
      const data = (await res.json().catch(() => null)) as
        | { requests?: ManualPaymentRequestItem[] }
        | null;
      if (res.ok && Array.isArray(data?.requests)) {
        setRequests(data.requests);
      }
    } catch {
      // Best-effort history; a network error never breaks the form.
    }
  }, [contactId]);

  const loadReceipts = useCallback(async () => {
    if (!contactId) return;
    try {
      const res = await fetch(
        `/api/payments/receipts?contact_id=${encodeURIComponent(contactId)}&limit=50`,
      );
      const data = (await res.json().catch(() => null)) as
        | { receipts?: Array<Record<string, unknown>> }
        | null;
      if (res.ok && Array.isArray(data?.receipts)) {
        setReceipts(
          data.receipts
            .map((row) => ({
              id: typeof row.id === "string" ? row.id : "",
              paymentRequestId:
                typeof row.paymentRequestId === "string"
                  ? row.paymentRequestId
                  : "",
              status: typeof row.status === "string" ? row.status : "",
              createdAt: typeof row.createdAt === "string" ? row.createdAt : "",
            }))
            .filter((row) => row.id && row.paymentRequestId && row.status),
        );
      }
    } catch {
      // Best-effort receipt state; never breaks the payment request form.
    }
  }, [contactId]);

  useEffect(() => {
    if (!visible || !accountId) return;
    void loadAccounts();
  }, [visible, accountId, loadAccounts]);

  useEffect(() => {
    if (!visible || !contactId) return;
    void loadRequests();
  }, [visible, contactId, loadRequests]);

  useEffect(() => {
    if (!visible || !receiptReviewEnabled || !contactId) return;
    void loadReceipts();
  }, [visible, receiptReviewEnabled, contactId, loadReceipts]);

  if (!visible || !contact) return null;

  const displayName = contact.name?.trim() || contact.phone || contact.id;

  const handleOpen = () => {
    const prefill = buildManualPaymentPrefill(deals, displayName);
    setAmount(prefill.amount);
    setConcept(prefill.concept);
    setDealId(prefill.dealId);
    setRequestId(crypto.randomUUID());
    setResult(null);
    setCopied(false);
    setOpen(true);
  };

  const handleSubmit = async () => {
    const cents = pesosToCents(amount);
    if (cents === null) {
      toast.error(t("invalidAmount"));
      return;
    }
    const safeConcept = concept.trim().slice(0, 100);
    if (!safeConcept) {
      toast.error(t("createFailed"));
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/payments/manual-requests", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contactId: contact.id,
          conversationId: conversationId ?? undefined,
          dealId: dealId ?? undefined,
          bankAccountId: bankAccountId || undefined,
          amountCents: cents,
          concept: safeConcept,
          requestId: requestId ?? undefined,
        }),
      });
      const data = (await res.json().catch(() => null)) as
        | {
            request?: { id: string };
            sent?: boolean;
            instructionsText?: string;
            error?: string;
          }
        | null;
      if (
        !res.ok ||
        !data?.request?.id ||
        typeof data.instructionsText !== "string"
      ) {
        toast.error(data?.error || t("createFailed"));
        return;
      }
      const sent = data.sent === true;
      setResult({
        id: data.request.id,
        sent,
        instructionsText: data.instructionsText,
      });
      setOpen(false);
      toast.success(sent ? t("sentToChat") : t("created"));
      void loadRequests();
      if (receiptReviewEnabled) void loadReceipts();
    } catch {
      toast.error(t("createFailed"));
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async () => {
    if (!result) return;
    await navigator.clipboard.writeText(result.instructionsText);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleCancelRequest = async (id: string) => {
    setCancellingId(id);
    try {
      const res = await fetch(`/api/payments/manual-requests/${id}/cancel`, {
        method: "POST",
      });
      const data = (await res.json().catch(() => null)) as
        | { request?: ManualPaymentRequestItem; error?: string }
        | null;
      if (!res.ok) {
        toast.error(data?.error || t("cancelFailed"));
        return;
      }
      setRequests((prev) =>
        prev.map((item) =>
          item.id === id
            ? {
                ...item,
                status: "cancelled",
              }
            : item,
        ),
      );
      if (result?.id === id) setResult(null);
      toast.success(t("requestCancelled"));
    } catch {
      toast.error(t("cancelFailed"));
    } finally {
      setCancellingId(null);
    }
  };

  return (
    <div className="mt-3 border-t border-border pt-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 px-1 text-xs font-medium uppercase tracking-wider text-muted-foreground">
          <Landmark className="h-3 w-3" />
          {t("title")}
        </div>
        {!open && accounts.length > 0 ? (
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs"
            onClick={handleOpen}
          >
            {t("open")}
          </Button>
        ) : null}
      </div>

      {receiptReviewEnabled ? (
        <a
          href="/pagos"
          className="mt-2 inline-flex items-center gap-1 px-1 text-xs font-medium text-primary underline"
          data-receipt-review-link
        >
          {t("receiptReviewLink")}
        </a>
      ) : null}

      {accountsLoading ? (
        <p className="mt-2 px-1 text-xs text-muted-foreground">{t("loading")}</p>
      ) : null}

      {!accountsLoading && accounts.length === 0 ? (
        <div className="mt-2 rounded-lg bg-muted px-2.5 py-2 text-xs text-muted-foreground">
          <p>{t("noAccounts")}</p>
          <a
            href="/settings/payments"
            className="mt-1 inline-block text-primary underline"
          >
            {t("goToSettings")}
          </a>
        </div>
      ) : null}

      {open && accounts.length > 0 ? (
        <div className="mt-2 space-y-2 rounded-lg bg-muted p-3">
          <label className="block">
            <span className="text-xs text-muted-foreground">
              {t("accountLabel")}
            </span>
            <select
              value={bankAccountId}
              onChange={(e) => setBankAccountId(e.target.value)}
              className="mt-1 w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground outline-none focus:border-primary/50"
            >
              {accounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.label} · {account.bankName}
                  {account.isDefault ? ` (${t("defaultBadge")})` : ""}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="text-xs text-muted-foreground">
              {t("amountLabel")}
            </span>
            <input
              type="text"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="90.000"
              autoFocus
              className="mt-1 w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground outline-none focus:border-primary/50"
            />
          </label>
          <label className="block">
            <span className="text-xs text-muted-foreground">
              {t("conceptLabel")}
            </span>
            <input
              type="text"
              value={concept}
              onChange={(e) => setConcept(e.target.value)}
              placeholder={t("conceptPlaceholder")}
              className="mt-1 w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground outline-none focus:border-primary/50"
            />
          </label>
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              onClick={() => setOpen(false)}
              disabled={busy}
            >
              <X className="mr-1 h-3 w-3" />
              {t("cancel")}
            </Button>
            <Button
              size="sm"
              className="h-7 bg-primary px-2 text-xs hover:bg-primary/90"
              onClick={() => void handleSubmit()}
              disabled={busy || !amount || !bankAccountId}
            >
              {busy ? t("creating") : t("submit")}
            </Button>
          </div>
        </div>
      ) : null}

      {result ? (
        <div className="mt-2 rounded-lg bg-muted p-3">
          {!result.sent ? (
            <p className="text-xs text-amber-500">{t("notSent")}</p>
          ) : null}
          <pre className="mt-1 whitespace-pre-wrap break-words text-xs text-foreground">
            {result.instructionsText}
          </pre>
          {!result.sent ? (
            <div className="mt-1 flex justify-end">
              <button
                type="button"
                onClick={() => void handleCopy()}
                aria-label={t("copy")}
                title={t("copy")}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-primary hover:bg-background"
              >
                {copied ? (
                  <Check className="h-3 w-3" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                {t("copy")}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <ManualPaymentRequestsList
        requests={requests.slice(0, 5)}
        onCancel={handleCancelRequest}
        cancellingId={cancellingId}
        receiptStatusByRequestId={latestReceiptStatusByRequest(receipts)}
      />
    </div>
  );
}
