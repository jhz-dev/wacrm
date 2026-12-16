"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Download, FileSpreadsheet, Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  PARSER_DOC_TYPE_VALUES,
  ParserApiError,
  createParserExport,
  parserErrorMessage,
  type ParserDocType,
  type ParserExportDto,
  type ParserExportFormat,
  type ParserStatus,
} from "@/lib/parser/client";
import { cn } from "@/lib/utils";

const EXPORTABLE_STATUSES: readonly ParserStatus[] = [
  "parsed",
  "approved",
  "exported",
];

const selectClass =
  "h-8 w-full rounded-lg border border-input bg-background px-2.5 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30";

export interface ExportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialFrom?: string;
  initialTo?: string;
  initialDocType?: ParserDocType | "";
  onCreated?: (result: ParserExportDto) => void;
}

export function ExportDialog({
  open,
  onOpenChange,
  initialFrom = "",
  initialTo = "",
  initialDocType = "",
  onCreated,
}: ExportDialogProps) {
  const t = useTranslations("Parser");
  const [format, setFormat] = useState<ParserExportFormat>("xlsx");
  const [from, setFrom] = useState(initialFrom);
  const [to, setTo] = useState(initialTo);
  const [docType, setDocType] = useState<ParserDocType | "">(initialDocType);
  const [status, setStatus] = useState<ParserStatus | "">("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ParserExportDto | null>(null);

  useEffect(() => {
    if (!open) return;
    setFormat("xlsx");
    setFrom(initialFrom);
    setTo(initialTo);
    setDocType(initialDocType);
    setStatus("");
    setCreating(false);
    setError("");
    setResult(null);
  }, [open, initialFrom, initialTo, initialDocType]);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setCreating(true);
    try {
      const created = await createParserExport({
        format,
        filters: {
          ...(from ? { from } : {}),
          ...(to ? { to } : {}),
          ...(docType ? { doc_type: [docType] } : {}),
          ...(status ? { status: [status] } : {}),
        },
      });
      setResult(created);
      onCreated?.(created);
      if (typeof window !== "undefined") {
        const link = document.createElement("a");
        link.href = created.download_url;
        link.download = created.file_name;
        link.rel = "noopener";
        document.body.appendChild(link);
        link.click();
        link.remove();
      }
    } catch (err) {
      if (err instanceof ParserApiError && err.code === "export_too_large") {
        setError(t("export.tooLarge"));
      } else {
        setError(parserErrorMessage(err, t("export.error")));
      }
    } finally {
      setCreating(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next: boolean) => {
        if (!creating) onOpenChange(next);
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto border-border bg-popover sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {t("export.dialogTitle")}
          </DialogTitle>
          <DialogDescription>{t("export.dialogDescription")}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-foreground">
              {t("export.format")}
            </legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {(["xlsx", "csv"] as const).map((value) => {
                const active = format === value;
                return (
                  <label
                    key={value}
                    className={cn(
                      "flex cursor-pointer items-start gap-2 rounded-lg border p-3 transition-colors",
                      active
                        ? "border-primary bg-primary/5"
                        : "border-border hover:bg-muted/50",
                    )}
                  >
                    <input
                      type="radio"
                      name="parser-export-format"
                      value={value}
                      checked={active}
                      onChange={() => setFormat(value)}
                      className="mt-0.5 accent-primary"
                    />
                    <span className="space-y-0.5">
                      <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                        <FileSpreadsheet className="h-3.5 w-3.5 text-muted-foreground" />
                        {value === "xlsx"
                          ? t("export.xlsx")
                          : t("export.csv")}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {value === "xlsx"
                          ? t("export.xlsxHint")
                          : t("export.csvHint")}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>

          <p className="text-xs text-muted-foreground">
            {t("export.eligibleHint")}
          </p>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="parser-export-from">{t("export.dateFrom")}</Label>
              <Input
                id="parser-export-from"
                type="date"
                value={from}
                onChange={(event) => setFrom(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="parser-export-to">{t("export.dateTo")}</Label>
              <Input
                id="parser-export-to"
                type="date"
                value={to}
                onChange={(event) => setTo(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="parser-export-doc-type">
                {t("export.docType")}
              </Label>
              <select
                id="parser-export-doc-type"
                value={docType}
                onChange={(event) =>
                  setDocType(event.target.value as ParserDocType | "")
                }
                className={selectClass}
              >
                <option value="">{t("export.docTypeAny")}</option>
                {PARSER_DOC_TYPE_VALUES.map((value) => (
                  <option key={value} value={value}>
                    {t(`type.${value}`)}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="parser-export-status">{t("export.status")}</Label>
              <select
                id="parser-export-status"
                value={status}
                onChange={(event) =>
                  setStatus(event.target.value as ParserStatus | "")
                }
                className={selectClass}
              >
                <option value="">{t("export.statusAny")}</option>
                {EXPORTABLE_STATUSES.map((value) => (
                  <option key={value} value={value}>
                    {t(`status.${value}`)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {error ? (
            <p
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {error}
            </p>
          ) : null}

          {result ? (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300"
            >
              <span>
                {t("export.success")} · {result.file_name}
              </span>
              <a
                href={result.download_url}
                download={result.file_name}
                className="inline-flex items-center gap-1 font-medium underline underline-offset-2"
              >
                <Download className="h-3.5 w-3.5" />
                {t("export.download")}
              </a>
            </div>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={creating}
            >
              {t("export.cancel")}
            </Button>
            <Button type="submit" disabled={creating}>
              {creating ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {t("export.creating")}
                </>
              ) : (
                t("export.submit")
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
