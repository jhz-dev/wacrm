"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, Save } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  DianApiError,
  dianErrorMessage,
  dianLineFormFromRow,
  dianWithholdingFormFromRates,
  emptyDianLineForm,
  previewDianInvoice,
  updateDianInvoiceDraft,
  type DianInvoiceItemRow,
  type DianInvoiceRow,
  type DianInvoiceWithItems,
  type DianLineForm,
  type DianWithholdingFormValues,
} from "@/lib/dian/client";

import { InvoiceItemsEditor } from "./invoice-items-editor";

export interface InvoiceDraftEditorProps {
  invoice: DianInvoiceRow;
  items: DianInvoiceItemRow[];
  contactId: string | null;
  canWrite: boolean;
  onSaved: (result: DianInvoiceWithItems) => void | Promise<void>;
}

export function InvoiceDraftEditor({
  invoice,
  items,
  contactId,
  canWrite,
  onSaved,
}: InvoiceDraftEditorProps) {
  const t = useTranslations("Dian");
  const [issueDate, setIssueDate] = useState(invoice.issue_date);
  const [notes, setNotes] = useState(invoice.notes ?? "");
  const [lines, setLines] = useState<DianLineForm[]>(() => {
    if (items.length === 0) return [emptyDianLineForm()];
    return items.map((item) => dianLineFormFromRow(item));
  });
  const [withholdings, setWithholdings] =
    useState<DianWithholdingFormValues>(() =>
      dianWithholdingFormFromRates(invoice.withholding_rates),
    );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function handleSave() {
    if (!canWrite || saving) return;
    setError("");
    const preview = previewDianInvoice(lines, withholdings);
    if (!preview.ok) {
      setError(
        dianErrorMessage(
          new DianApiError(400, preview.code, ""),
          t,
          t("invoices.detail.saveError"),
        ),
      );
      return;
    }
    setSaving(true);
    try {
      const result = await updateDianInvoiceDraft(invoice.id, {
        contactId: contactId ?? null,
        issueDate,
        notes: notes.trim() === "" ? null : notes.trim(),
        items: preview.items,
        withholdingRates: preview.rates,
      });
      toast.success(t("invoices.detail.savedToast"));
      await onSaved(result);
    } catch (err) {
      setError(dianErrorMessage(err, t, t("invoices.detail.saveError")));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="space-y-4 rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">
          {t("invoices.detail.editTitle")}
        </h2>
      </div>

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {error}
        </div>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="dian-draft-issue-date">
            {t("invoices.detail.issueDate")}
          </Label>
          <Input
            id="dian-draft-issue-date"
            type="date"
            value={issueDate}
            disabled={!canWrite}
            onChange={(event) => setIssueDate(event.target.value)}
          />
        </div>
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor="dian-draft-notes">{t("invoices.detail.notes")}</Label>
          <Textarea
            id="dian-draft-notes"
            value={notes}
            maxLength={1000}
            disabled={!canWrite}
            placeholder={t("invoices.create.notesPlaceholder")}
            onChange={(event) => setNotes(event.target.value)}
          />
        </div>
      </div>

      <InvoiceItemsEditor
        lines={lines}
        withholdings={withholdings}
        onChangeLines={setLines}
        onChangeWithholdings={setWithholdings}
        disabled={!canWrite}
      />

      {canWrite ? (
        <div className="flex justify-end">
          <Button
            type="button"
            size="sm"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            {saving
              ? t("invoices.detail.saving")
              : t("invoices.detail.save")}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
