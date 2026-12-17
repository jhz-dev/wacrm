"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, Send } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  confirmDianInvoice,
  dianErrorMessage,
  dianMicrosToQuantityString,
  formatCOP,
  type DianContactProfileRow,
  type DianInvoiceConfigSummary,
  type DianInvoiceItemRow,
  type DianInvoiceRow,
} from "@/lib/dian/client";
import { cn } from "@/lib/utils";

import { DianEnvironmentBadge } from "./dian-badges";

export interface ConfirmInvoiceContentProps {
  invoice: DianInvoiceRow;
  items: DianInvoiceItemRow[];
  config: DianInvoiceConfigSummary | null;
  contactName: string | null;
  profile: DianContactProfileRow | null;
  confirmed: boolean;
  onConfirmedChange: (confirmed: boolean) => void;
  onConfirm: () => void;
  onCancel: () => void;
  confirming: boolean;
  error: string;
}

export function ConfirmInvoiceContent({
  invoice,
  items,
  config,
  contactName,
  profile,
  confirmed,
  onConfirmedChange,
  onConfirm,
  onCancel,
  confirming,
  error,
}: ConfirmInvoiceContentProps) {
  const t = useTranslations("Dian");
  const environment = config?.environment ?? invoice.provider_environment;

  return (
    <div className="space-y-4">
      <DialogHeader>
        <DialogTitle className="text-popover-foreground">
          {t("invoices.confirm.title")}
        </DialogTitle>
        <DialogDescription>{t("invoices.confirm.description")}</DialogDescription>
      </DialogHeader>

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {error}
        </div>
      ) : null}

      <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-foreground">
            {t("invoices.detail.environment")}
          </span>
          {environment ? (
            <DianEnvironmentBadge environment={environment} />
          ) : (
            <span className="text-muted-foreground">
              {t("invoices.confirm.environmentUnknown")}
            </span>
          )}
        </div>
        <div>
          <p className="text-muted-foreground">{t("invoices.confirm.issuer")}</p>
          <p className="text-foreground">
            {config?.legalName ?? t("invoices.confirm.issuerUnavailable")}
            {config?.nit
              ? ` · ${config.nit}${config.dv ? `-${config.dv}` : ""}`
              : ""}
          </p>
        </div>
        <div>
          <p className="text-muted-foreground">{t("invoices.confirm.buyer")}</p>
          <p className="text-foreground">
            {contactName ?? t("invoices.confirm.buyerFallback")}
            {profile
              ? ` · ${profile.doc_type} ${profile.doc_number}${
                  profile.dv ? `-${profile.dv}` : ""
                }`
              : ""}
          </p>
        </div>
      </div>

      {environment === "prod" ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {t("invoices.confirm.prodWarning")}
        </div>
      ) : environment === "test" ? (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
          {t("invoices.confirm.testWarning")}
        </div>
      ) : null}

      <div className="max-h-56 space-y-2 overflow-y-auto rounded-lg border border-border p-3">
        <p className="text-xs font-medium text-foreground">
          {t("invoices.confirm.itemsCount", { count: items.length })}
        </p>
        <ul className="space-y-1.5">
          {items.map((item) => (
            <li
              key={item.id || item.line_number}
              className="flex items-start justify-between gap-3 text-xs"
            >
              <div className="min-w-0">
                <p className="truncate text-foreground">{item.description}</p>
                <p className="text-muted-foreground">
                  {dianMicrosToQuantityString(item.quantity_micros)} ×{" "}
                  {formatCOP(item.unit_price_cents)} ·{" "}
                  {t(`taxTypes.${item.tax_type}`)}
                </p>
              </div>
              <span className="shrink-0 tabular-nums text-foreground">
                {formatCOP(item.line_total_cents)}
              </span>
            </li>
          ))}
        </ul>
      </div>

      <dl className="space-y-1 text-xs">
        <div className="flex justify-between gap-3">
          <dt className="text-muted-foreground">
            {t("invoices.totals.subtotal")}
          </dt>
          <dd className="tabular-nums text-foreground">
            {formatCOP(invoice.subtotal_cents)}
          </dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-muted-foreground">
            {t("invoices.totals.taxes")}
          </dt>
          <dd className="tabular-nums text-foreground">
            {formatCOP(invoice.tax_total_cents)}
          </dd>
        </div>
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
        <div className="flex justify-between gap-3 border-t border-border pt-1 text-sm font-semibold">
          <dt className="text-foreground">{t("invoices.totals.total")}</dt>
          <dd className="tabular-nums text-foreground">
            {formatCOP(invoice.total_cents)}
          </dd>
        </div>
      </dl>

      <label
        className={cn(
          "flex items-start gap-2 rounded-lg border border-border p-3 text-xs text-foreground",
        )}
      >
        <Checkbox
          checked={confirmed}
          onCheckedChange={(checked) => onConfirmedChange(checked === true)}
          aria-label={t("invoices.confirm.checkbox")}
        />
        <span>{t("invoices.confirm.checkbox")}</span>
      </label>

      <DialogFooter className="bg-popover/50">
        <Button variant="outline" onClick={onCancel} disabled={confirming}>
          {t("invoices.confirm.cancel")}
        </Button>
        <Button
          onClick={onConfirm}
          disabled={!confirmed || confirming}
          data-testid="dian-confirm-submit"
        >
          {confirming ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Send className="h-3.5 w-3.5" />
          )}
          {confirming
            ? t("invoices.confirm.confirming")
            : t("invoices.confirm.confirm")}
        </Button>
      </DialogFooter>
    </div>
  );
}

export interface ConfirmInvoiceDialogProps {
  invoice: DianInvoiceRow;
  items: DianInvoiceItemRow[];
  config: DianInvoiceConfigSummary | null;
  contactName: string | null;
  profile: DianContactProfileRow | null;
  onClose: () => void;
  onConfirmed: (invoice: DianInvoiceRow) => void | Promise<void>;
}

export function ConfirmInvoiceDialog({
  invoice,
  items,
  config,
  contactName,
  profile,
  onClose,
  onConfirmed,
}: ConfirmInvoiceDialogProps) {
  const t = useTranslations("Dian");
  const [confirmed, setConfirmed] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");

  async function handleConfirm() {
    if (!confirmed || confirming) return;
    setConfirming(true);
    setError("");
    try {
      const result = await confirmDianInvoice(invoice.id);
      toast.success(t("invoices.confirm.successToast"));
      await onConfirmed(result.invoice);
      onClose();
    } catch (err) {
      setError(
        dianErrorMessage(err, t, t("invoices.confirm.error")),
      );
    } finally {
      setConfirming(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next: boolean) => {
        if (!next && !confirming) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto border-border bg-popover sm:max-w-lg">
        <ConfirmInvoiceContent
          invoice={invoice}
          items={items}
          config={config}
          contactName={contactName}
          profile={profile}
          confirmed={confirmed}
          onConfirmedChange={setConfirmed}
          onConfirm={() => void handleConfirm()}
          onCancel={onClose}
          confirming={confirming}
          error={error}
        />
      </DialogContent>
    </Dialog>
  );
}
