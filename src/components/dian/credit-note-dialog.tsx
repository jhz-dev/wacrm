"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, Save } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  createDianCreditNote,
  dianErrorMessage,
  dianErrorKey,
  dianLineFormFromRow,
  dianWithholdingFormFromRates,
  emptyDianLineForm,
  formatCOP,
  generateDianIdempotencyKey,
  previewDianInvoice,
  type DianInvoiceItemRow,
  type DianInvoiceRow,
  type DianLineForm,
  type DianWithholdingFormValues,
} from "@/lib/dian/client";
import { cn } from "@/lib/utils";

import { InvoiceItemsEditor } from "./invoice-items-editor";

export interface CreditNoteContentProps {
  invoice: DianInvoiceRow;
  lines: DianLineForm[];
  withholdings: DianWithholdingFormValues;
  reason: string;
  onReasonChange: (reason: string) => void;
  onChangeLines: (lines: DianLineForm[]) => void;
  onChangeWithholdings: (values: DianWithholdingFormValues) => void;
  submitting: boolean;
  error: string;
  onCancel: () => void;
  onSubmit: () => void;
}

export function CreditNoteContent({
  invoice,
  lines,
  withholdings,
  reason,
  onReasonChange,
  onChangeLines,
  onChangeWithholdings,
  submitting,
  error,
  onCancel,
  onSubmit,
}: CreditNoteContentProps) {
  const t = useTranslations("Dian");
  const preview = previewDianInvoice(lines, withholdings);
  const reasonEmpty = reason.trim().length === 0;
  const exceeds =
    preview.ok && preview.totals.totalCents > invoice.total_cents;
  const canSubmit =
    !submitting &&
    !reasonEmpty &&
    preview.ok &&
    preview.totals.totalCents > 0 &&
    !exceeds;

  return (
    <div className="space-y-4">
      <DialogHeader>
        <DialogTitle className="text-popover-foreground">
          {t("creditNote.title")}
        </DialogTitle>
        <DialogDescription>{t("creditNote.description")}</DialogDescription>
      </DialogHeader>

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {error}
        </div>
      ) : null}

      <div className="space-y-1.5">
        <Label htmlFor="dian-credit-reason" className="text-xs">
          {t("creditNote.reasonLabel")}
        </Label>
        <Textarea
          id="dian-credit-reason"
          value={reason}
          onChange={(event) => onReasonChange(event.target.value)}
          placeholder={t("creditNote.reasonPlaceholder")}
          disabled={submitting}
          maxLength={500}
          rows={2}
        />
        {reasonEmpty ? (
          <p className="text-xs text-muted-foreground">
            {t("creditNote.reasonRequired")}
          </p>
        ) : null}
      </div>

      <div className="space-y-1.5">
        <h3 className="text-xs font-semibold text-foreground">
          {t("creditNote.itemsTitle")}
        </h3>
        <p className="text-xs text-muted-foreground">
          {t("creditNote.itemsHint")}
        </p>
        <InvoiceItemsEditor
          lines={lines}
          withholdings={withholdings}
          onChangeLines={onChangeLines}
          onChangeWithholdings={onChangeWithholdings}
          disabled={submitting}
        />
      </div>

      <dl className="space-y-1 rounded-lg border border-border bg-muted/30 p-3 text-xs">
        <div className="flex items-center justify-between gap-3">
          <dt className="text-muted-foreground">
            {t("creditNote.originalTotal")}
          </dt>
          <dd className="tabular-nums text-foreground">
            {formatCOP(invoice.total_cents)}
          </dd>
        </div>
        {preview.ok ? (
          <div className="flex items-center justify-between gap-3">
            <dt className="text-muted-foreground">
              {t("creditNote.creditTotal")}
            </dt>
            <dd
              className={cn(
                "tabular-nums",
                exceeds ? "text-destructive" : "text-foreground",
              )}
            >
              {formatCOP(preview.totals.totalCents)}
            </dd>
          </div>
        ) : null}
      </dl>

      {exceeds ? (
        <div
          role="status"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {t("creditNote.exceedsOriginal")}
        </div>
      ) : null}

      <DialogFooter className="bg-popover/50">
        <Button variant="outline" onClick={onCancel} disabled={submitting}>
          {t("creditNote.cancel")}
        </Button>
        <Button
          onClick={onSubmit}
          disabled={!canSubmit}
          data-testid="dian-credit-note-submit"
        >
          {submitting ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          {submitting
            ? t("creditNote.submitting")
            : t("creditNote.submit")}
        </Button>
      </DialogFooter>
    </div>
  );
}

export interface CreditNoteDialogProps {
  invoice: DianInvoiceRow;
  items: DianInvoiceItemRow[];
  onClose: () => void;
  onCreated: (invoice: DianInvoiceRow) => void | Promise<void>;
}

export function CreditNoteDialog({
  invoice,
  items,
  onClose,
  onCreated,
}: CreditNoteDialogProps) {
  const t = useTranslations("Dian");
  const [lines, setLines] = useState<DianLineForm[]>(() =>
    items.length > 0
      ? items.map((item) => dianLineFormFromRow(item))
      : [emptyDianLineForm()],
  );
  const [withholdings, setWithholdings] = useState<DianWithholdingFormValues>(
    () => dianWithholdingFormFromRates(invoice.withholding_rates),
  );
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit() {
    if (submitting) return;
    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      setError(t("creditNote.reasonRequired"));
      return;
    }
    const preview = previewDianInvoice(lines, withholdings);
    if (!preview.ok) {
      const key = dianErrorKey(preview.code);
      setError(key ? t(key) : t("creditNote.error"));
      return;
    }
    if (preview.totals.totalCents > invoice.total_cents) {
      setError(t("creditNote.exceedsOriginal"));
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      const result = await createDianCreditNote(invoice.id, {
        reason: trimmedReason,
        items: preview.items,
        withholdingRates: preview.rates,
        idempotencyKey: generateDianIdempotencyKey("credit-note"),
      });
      toast.success(t("creditNote.successToast"));
      await onCreated(result.invoice);
      onClose();
    } catch (err) {
      setError(dianErrorMessage(err, t, t("creditNote.error")));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next: boolean) => {
        if (!next && !submitting) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto border-border bg-popover sm:max-w-2xl">
        <CreditNoteContent
          invoice={invoice}
          lines={lines}
          withholdings={withholdings}
          reason={reason}
          onReasonChange={setReason}
          onChangeLines={setLines}
          onChangeWithholdings={setWithholdings}
          submitting={submitting}
          error={error}
          onCancel={onClose}
          onSubmit={() => void handleSubmit()}
        />
      </DialogContent>
    </Dialog>
  );
}
