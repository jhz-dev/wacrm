"use client";

import { useTranslations } from "next-intl";
import { Plus, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  DIAN_TAX_TYPES,
  dianErrorKey,
  emptyDianLineForm,
  formatCOP,
  previewDianInvoice,
  type DianLineForm,
  type DianTaxType,
  type DianWithholdingFormValues,
} from "@/lib/dian/client";
import { cn } from "@/lib/utils";

import { dianSelectClass } from "./dian-badges";

const IVA_RATE_OPTIONS = ["19", "5", "0"] as const;

export function DianTotalsPreview({
  lines,
  withholdings,
}: {
  lines: readonly DianLineForm[];
  withholdings: DianWithholdingFormValues;
}) {
  const t = useTranslations("Dian");
  const preview = previewDianInvoice(lines, withholdings);
  if (!preview.ok) {
    const key = dianErrorKey(preview.code);
    return (
      <div
        role="status"
        className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
      >
        {t("invoices.preview.error")}:{" "}
        {key ? t(key) : t("invoices.preview.errorGeneric")}
      </div>
    );
  }
  const totals = preview.totals;
  return (
    <div className="space-y-1 rounded-lg border border-border bg-muted/30 p-3 text-xs">
      <div className="flex items-center justify-between gap-3">
        <span className="text-muted-foreground">{t("invoices.totals.subtotal")}</span>
        <span className="tabular-nums text-foreground">
          {formatCOP(totals.subtotalCents)}
        </span>
      </div>
      {totals.discountsCents > 0 ? (
        <div className="flex items-center justify-between gap-3">
          <span className="text-muted-foreground">
            {t("invoices.totals.discounts")}
          </span>
          <span className="tabular-nums text-foreground">
            {formatCOP(totals.discountsCents)}
          </span>
        </div>
      ) : null}
      <div className="flex items-center justify-between gap-3">
        <span className="text-muted-foreground">{t("invoices.totals.iva")}</span>
        <span className="tabular-nums text-foreground">
          {formatCOP(totals.ivaCents)}
        </span>
      </div>
      {totals.incCents > 0 ? (
        <div className="flex items-center justify-between gap-3">
          <span className="text-muted-foreground">{t("invoices.totals.inc")}</span>
          <span className="tabular-nums text-foreground">
            {formatCOP(totals.incCents)}
          </span>
        </div>
      ) : null}
      {totals.icaCents > 0 ? (
        <div className="flex items-center justify-between gap-3">
          <span className="text-muted-foreground">{t("invoices.totals.ica")}</span>
          <span className="tabular-nums text-foreground">
            {formatCOP(totals.icaCents)}
          </span>
        </div>
      ) : null}
      {totals.withholdingTotalCents > 0 ? (
        <div className="flex items-center justify-between gap-3">
          <span className="text-muted-foreground">
            {t("invoices.totals.withholdings")}
          </span>
          <span className="tabular-nums text-foreground">
            - {formatCOP(totals.withholdingTotalCents)}
          </span>
        </div>
      ) : null}
      <div className="mt-1 flex items-center justify-between gap-3 border-t border-border pt-1.5 text-sm font-semibold">
        <span className="text-foreground">{t("invoices.totals.total")}</span>
        <span className="tabular-nums text-foreground">
          {formatCOP(totals.totalCents)}
        </span>
      </div>
      <p className="pt-1 text-[11px] text-muted-foreground">
        {t("invoices.preview.serverNote")}
      </p>
    </div>
  );
}

export interface InvoiceItemsEditorProps {
  lines: DianLineForm[];
  withholdings: DianWithholdingFormValues;
  onChangeLines: (lines: DianLineForm[]) => void;
  onChangeWithholdings: (values: DianWithholdingFormValues) => void;
  disabled?: boolean;
}

export function InvoiceItemsEditor({
  lines,
  withholdings,
  onChangeLines,
  onChangeWithholdings,
  disabled = false,
}: InvoiceItemsEditorProps) {
  const t = useTranslations("Dian");
  const preview = previewDianInvoice(lines, withholdings);
  const lineTotals = preview.ok ? preview.lines : null;

  function updateLine(index: number, patch: Partial<DianLineForm>) {
    onChangeLines(
      lines.map((line, i) => (i === index ? { ...line, ...patch } : line)),
    );
  }

  function removeLine(index: number) {
    onChangeLines(lines.filter((_, i) => i !== index));
  }

  function addLine() {
    onChangeLines([...lines, emptyDianLineForm()]);
  }

  function handleTaxTypeChange(index: number, next: DianTaxType) {
    const rate =
      next === "iva" ? "19" : next === "exempt" || next === "excluded" ? "0" : "0";
    updateLine(index, { taxType: next, taxRatePercent: rate });
  }

  function updateWithholding(
    key: keyof DianWithholdingFormValues,
    value: string,
  ) {
    onChangeWithholdings({ ...withholdings, [key]: value });
  }

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">
            {t("invoices.items.title")}
          </h3>
          {!disabled ? (
            <Button type="button" size="xs" variant="outline" onClick={addLine}>
              <Plus className="h-3 w-3" />
              {t("invoices.items.add")}
            </Button>
          ) : null}
        </div>

        {lines.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
            {t("invoices.items.empty")}
          </p>
        ) : (
          <div className="space-y-2">
            {lines.map((line, index) => {
              const rateDisabled =
                disabled ||
                line.taxType === "exempt" ||
                line.taxType === "excluded";
              return (
                <div
                  key={line.key}
                  className="space-y-2 rounded-lg border border-border p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t("invoices.items.lineNumber", { number: index + 1 })}
                    </span>
                    {!disabled ? (
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={t("invoices.items.remove")}
                        disabled={lines.length <= 1}
                        onClick={() => removeLine(index)}
                      >
                        <Trash2 className="h-3 w-3" />
                      </Button>
                    ) : null}
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                    <div className="space-y-1 sm:col-span-2">
                      <Label
                        htmlFor={`dian-line-${line.key}-description`}
                        className="text-xs"
                      >
                        {t("invoices.items.description")}
                      </Label>
                      <Input
                        id={`dian-line-${line.key}-description`}
                        value={line.description}
                        disabled={disabled}
                        onChange={(event) =>
                          updateLine(index, { description: event.target.value })
                        }
                      />
                    </div>
                    <div className="space-y-1">
                      <Label
                        htmlFor={`dian-line-${line.key}-item-code`}
                        className="text-xs"
                      >
                        {t("invoices.items.itemCode")}
                      </Label>
                      <Input
                        id={`dian-line-${line.key}-item-code`}
                        value={line.itemCode}
                        disabled={disabled}
                        onChange={(event) =>
                          updateLine(index, { itemCode: event.target.value })
                        }
                      />
                    </div>
                    <div className="space-y-1">
                      <Label
                        htmlFor={`dian-line-${line.key}-quantity`}
                        className="text-xs"
                      >
                        {t("invoices.items.quantity")}
                      </Label>
                      <Input
                        id={`dian-line-${line.key}-quantity`}
                        value={line.quantity}
                        inputMode="decimal"
                        disabled={disabled}
                        onChange={(event) =>
                          updateLine(index, { quantity: event.target.value })
                        }
                      />
                    </div>
                    <div className="space-y-1">
                      <Label
                        htmlFor={`dian-line-${line.key}-unit-price`}
                        className="text-xs"
                      >
                        {t("invoices.items.unitPrice")}
                      </Label>
                      <Input
                        id={`dian-line-${line.key}-unit-price`}
                        value={line.unitPrice}
                        inputMode="decimal"
                        disabled={disabled}
                        onChange={(event) =>
                          updateLine(index, { unitPrice: event.target.value })
                        }
                      />
                    </div>
                    <div className="space-y-1">
                      <Label
                        htmlFor={`dian-line-${line.key}-discount`}
                        className="text-xs"
                      >
                        {t("invoices.items.discount")}
                      </Label>
                      <Input
                        id={`dian-line-${line.key}-discount`}
                        value={line.discount}
                        inputMode="decimal"
                        disabled={disabled}
                        onChange={(event) =>
                          updateLine(index, { discount: event.target.value })
                        }
                      />
                    </div>
                    <div className="space-y-1">
                      <Label
                        htmlFor={`dian-line-${line.key}-tax-type`}
                        className="text-xs"
                      >
                        {t("invoices.items.taxType")}
                      </Label>
                      <select
                        id={`dian-line-${line.key}-tax-type`}
                        value={line.taxType}
                        disabled={disabled}
                        onChange={(event) =>
                          handleTaxTypeChange(
                            index,
                            event.target.value as DianTaxType,
                          )
                        }
                        className={cn(dianSelectClass, "h-8 text-xs")}
                      >
                        {DIAN_TAX_TYPES.map((taxType) => (
                          <option key={taxType} value={taxType}>
                            {t(`taxTypes.${taxType}`)}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1">
                      <Label
                        htmlFor={`dian-line-${line.key}-tax-rate`}
                        className="text-xs"
                      >
                        {t("invoices.items.taxRate")}
                      </Label>
                      {line.taxType === "iva" ? (
                        <select
                          id={`dian-line-${line.key}-tax-rate`}
                          value={line.taxRatePercent}
                          disabled={disabled}
                          onChange={(event) =>
                            updateLine(index, {
                              taxRatePercent: event.target.value,
                            })
                          }
                          className={cn(dianSelectClass, "h-8 text-xs")}
                        >
                          {IVA_RATE_OPTIONS.map((rate) => (
                            <option key={rate} value={rate}>
                              {rate}%
                            </option>
                          ))}
                        </select>
                      ) : (
                        <Input
                          id={`dian-line-${line.key}-tax-rate`}
                          value={line.taxRatePercent}
                          inputMode="decimal"
                          disabled={rateDisabled}
                          onChange={(event) =>
                            updateLine(index, {
                              taxRatePercent: event.target.value,
                            })
                          }
                        />
                      )}
                    </div>
                  </div>
                  {lineTotals ? (
                    <p className="text-right text-xs text-muted-foreground">
                      {t("invoices.items.lineTotal")}:{" "}
                      <span className="font-medium tabular-nums text-foreground">
                        {formatCOP(lineTotals[index]?.lineTotalCents ?? 0)}
                      </span>
                    </p>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="space-y-2 rounded-lg border border-border p-3">
        <h3 className="text-sm font-semibold text-foreground">
          {t("invoices.withholdings.title")}
        </h3>
        <p className="text-xs text-muted-foreground">
          {t("invoices.withholdings.hint")}
        </p>
        <div className="grid gap-2 sm:grid-cols-3">
          <div className="space-y-1">
            <Label htmlFor="dian-withholding-income" className="text-xs">
              {t("invoices.withholdings.income")}
            </Label>
            <Input
              id="dian-withholding-income"
              value={withholdings.income}
              inputMode="decimal"
              disabled={disabled}
              onChange={(event) =>
                updateWithholding("income", event.target.value)
              }
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="dian-withholding-iva" className="text-xs">
              {t("invoices.withholdings.iva")}
            </Label>
            <Input
              id="dian-withholding-iva"
              value={withholdings.iva}
              inputMode="decimal"
              disabled={disabled}
              onChange={(event) =>
                updateWithholding("iva", event.target.value)
              }
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="dian-withholding-ica" className="text-xs">
              {t("invoices.withholdings.ica")}
            </Label>
            <Input
              id="dian-withholding-ica"
              value={withholdings.ica}
              inputMode="decimal"
              disabled={disabled}
              onChange={(event) =>
                updateWithholding("ica", event.target.value)
              }
            />
          </div>
        </div>
      </div>

      <DianTotalsPreview lines={lines} withholdings={withholdings} />
    </div>
  );
}
