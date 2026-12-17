"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { format } from "date-fns";
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Download,
  FileText,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";

import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/hooks/use-auth";
import { hasMinRole } from "@/lib/auth/roles";
import { getDateLocale } from "@/i18n/date-locale";
import {
  PARSER_DOC_TYPE_VALUES,
  PARSER_POLL_INTERVAL_MS,
  ParserApiError,
  approveParserDocument,
  getParserDocument,
  parserDocumentFileUrl,
  parserErrorMessage,
  retryParserDocument,
  updateParserDocument,
  type CanonicalDocument,
  type CanonicalLine,
  type CanonicalTax,
  type ParserDocType,
  type ParserDocumentDetail,
  type ParserDocumentLineRow,
  type ParserDocumentRow,
  type ParserInputKind,
  type ValidationReport,
} from "@/lib/parser/client";
import { isCanonicalReceipt } from "@/lib/parser/types";
import { cn } from "@/lib/utils";

import { ParserStatusBadge } from "./documents-view";

const VALIDATION_CODES = new Set<string>([
  "arithmetic_line_sum",
  "arithmetic_tax_exclusive",
  "arithmetic_tax_inclusive",
  "arithmetic_payable",
  "line_tax_mismatch",
  "missing_cufe",
  "invalid_cufe",
  "missing_supplier",
  "missing_customer",
  "missing_lines",
  "too_many_lines",
  "missing_total",
  "missing_reference",
  "invalid_amount",
  "invalid_nit",
  "invalid_date",
  "invalid_currency",
  "llm_invalid_json",
  "llm_missing_fields",
  "duplicate_cufe",
  "pdf_no_text",
  "xml_unsafe",
  "xml_invalid",
  "xml_unsupported_root",
  "zip_invalid",
  "zip_limit",
  "zip_unsafe_path",
  "zip_encrypted",
  "zip_unsupported",
  "zip_no_xml",
  "zip_multiple_xml_unsupported",
  "extraction_failed",
  "ai_unavailable",
  "ai_vision_unavailable",
  "parser_cap_reached",
  "export_too_large",
  "lease_expired",
  "too_large",
  "unsupported_type",
  "empty",
  "storage_error",
  "invalid_path",
]);

function validationMessageKey(code: string): string {
  return VALIDATION_CODES.has(code)
    ? `validation.${code}`
    : "validation.unknown";
}

function formatDateTime(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return format(date, "PP p", { locale: getDateLocale(locale) });
  } catch {
    return iso;
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatCost(
  usd: number | null,
  cop: number | null,
  locale: string,
): string | null {
  const parts: string[] = [];
  if (usd !== null && Number.isFinite(Number(usd))) {
    parts.push(
      `USD ${new Intl.NumberFormat(locale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 6,
      }).format(Number(usd))}`,
    );
  }
  if (cop !== null && Number.isFinite(Number(cop))) {
    parts.push(
      `COP ${new Intl.NumberFormat(locale, {
        minimumFractionDigits: 0,
        maximumFractionDigits: 2,
      }).format(Number(cop))}`,
    );
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

const selectClass =
  "h-8 w-full rounded-lg border border-input bg-background px-2.5 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30";

const EMPTY_PARTY: NonNullable<CanonicalDocument["supplier"]> = {
  name: null,
  id_type: null,
  id_number: null,
  check_digit: null,
  address: null,
  city: null,
  department: null,
  country: null,
  tax_level_code: null,
  tax_scheme: null,
};

function emptyLine(index: number): CanonicalLine {
  return {
    line_number: index + 1,
    description: "",
    item_code: null,
    unit_code: null,
    quantity: "1",
    unit_price: "0",
    discount_amount: "0.00",
    charge_amount: "0.00",
    tax_base: "0.00",
    tax_rate: "0",
    tax_amount: "0.00",
    withholding_amount: "0.00",
    line_total: "0.00",
    tax_code: null,
    taxes: [],
  };
}

function emptyTax(): CanonicalTax {
  return { code: null, name: null, rate: "0", base: "0.00", amount: "0.00" };
}

export function ValidationIssues({
  validation,
}: {
  validation: ValidationReport | null;
}) {
  const t = useTranslations("Parser");
  const issues = validation?.issues ?? [];
  if (issues.length === 0) {
    return (
      <p className="flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
        <CheckCircle2 className="h-3.5 w-3.5" />
        {t("detail.noIssues")}
      </p>
    );
  }
  return (
    <section aria-label={t("detail.issuesTitle")} className="space-y-2">
      <h3 className="text-sm font-medium text-foreground">
        {t("detail.issuesTitle")}
      </h3>
      <ul className="space-y-1">
        {issues.map((issue, index) => (
          <li
            key={`${issue.code}-${index}`}
            className={cn(
              "flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-xs",
              issue.severity === "error"
                ? "border-destructive/30 bg-destructive/10 text-destructive"
                : issue.severity === "warning"
                  ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                  : "border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300",
            )}
          >
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1">
              {t(validationMessageKey(issue.code))}
            </span>
            {issue.field ? (
              <span className="font-mono text-[10px] opacity-70">
                {issue.field}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

function isPdfKind(kind: ParserInputKind, mime: string | null): boolean {
  return kind === "pdf" || mime === "application/pdf";
}

function isImageKind(kind: ParserInputKind, mime: string | null): boolean {
  return kind === "image" || Boolean(mime?.startsWith("image/"));
}

export function OriginalViewer({
  fileUrl,
  filename,
  kind,
  mime,
}: {
  fileUrl: string;
  filename: string;
  kind: ParserInputKind;
  mime: string | null;
}) {
  const t = useTranslations("Parser");
  const [rawText, setRawText] = useState<string | null>(null);
  const [rawLoading, setRawLoading] = useState(false);
  const [rawError, setRawError] = useState(false);

  async function loadRaw() {
    setRawLoading(true);
    setRawError(false);
    try {
      const res = await fetch(fileUrl, { cache: "no-store" });
      if (!res.ok) throw new Error();
      const text = await res.text();
      setRawText(text.slice(0, 20_000));
    } catch {
      setRawError(true);
    } finally {
      setRawLoading(false);
    }
  }

  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <FileText className="h-4 w-4 text-muted-foreground" />
          {t("detail.original")}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          {kind === "xml" ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => void loadRaw()}
              disabled={rawLoading}
            >
              {rawLoading ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : null}
              {rawLoading ? t("detail.rawLoading") : t("detail.viewRaw")}
            </Button>
          ) : null}
          <a
            href={fileUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(buttonVariants({ variant: "outline", size: "xs" }))}
          >
            <Download className="h-3 w-3" />
            {t("detail.download")}
          </a>
        </div>
      </div>

      {isImageKind(kind, mime) ? (
        <img
          src={fileUrl}
          alt={filename}
          className="max-h-[70vh] w-full rounded-lg border border-border bg-muted/30 object-contain"
        />
      ) : isPdfKind(kind, mime) ? (
        <iframe
          src={fileUrl}
          title={filename}
          className="h-[70vh] w-full rounded-lg border border-border bg-background"
        />
      ) : (
        <div className="flex flex-col items-center rounded-lg border border-dashed border-border bg-muted/20 px-4 py-8 text-center">
          <FileText className="h-8 w-8 text-muted-foreground" />
          <p className="mt-2 text-xs text-muted-foreground">
            {t("detail.noPreview")}
          </p>
        </div>
      )}

      {rawError ? (
        <p role="alert" className="text-xs text-destructive">
          {t("detail.rawError")}
        </p>
      ) : null}
      {rawText !== null ? (
        <pre className="max-h-80 overflow-auto rounded-lg border border-border bg-muted/30 p-3 text-[11px] whitespace-pre-wrap text-foreground">
          {rawText}
        </pre>
      ) : null}
    </section>
  );
}

interface TaxListEditorProps {
  title: string;
  addLabel: string;
  items: CanonicalTax[];
  editable: boolean;
  onChange: (items: CanonicalTax[]) => void;
}

function TaxListEditor({
  title,
  addLabel,
  items,
  editable,
  onChange,
}: TaxListEditorProps) {
  const t = useTranslations("Parser");
  function updateItem(index: number, patch: Partial<CanonicalTax>) {
    onChange(items.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  }
  function removeItem(index: number) {
    onChange(items.filter((_, i) => i !== index));
  }
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-semibold text-foreground">{title}</h4>
        {editable ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => onChange([...items, emptyTax()])}
          >
            <Plus className="h-3 w-3" />
            {addLabel}
          </Button>
        ) : null}
      </div>
      {items.length === 0 ? (
        <p className="text-xs text-muted-foreground">—</p>
      ) : (
        <div className="space-y-2">
          {items.map((item, index) => (
            <div
              key={index}
              className="grid gap-2 rounded-lg border border-border p-2 sm:grid-cols-5"
            >
              <Input
                aria-label={`${t("detail.fields.taxCode")} ${index + 1}`}
                value={item.code ?? ""}
                disabled={!editable}
                onChange={(event) =>
                  updateItem(index, {
                    code: event.target.value || null,
                  })
                }
                placeholder={t("detail.fields.taxCode")}
              />
              <Input
                aria-label={`${t("detail.fields.taxName")} ${index + 1}`}
                value={item.name ?? ""}
                disabled={!editable}
                onChange={(event) =>
                  updateItem(index, {
                    name: event.target.value || null,
                  })
                }
                placeholder={t("detail.fields.taxName")}
              />
              <Input
                aria-label={`${t("detail.fields.taxRate")} ${index + 1}`}
                inputMode="decimal"
                value={item.rate ?? ""}
                disabled={!editable}
                onChange={(event) =>
                  updateItem(index, {
                    rate: event.target.value || null,
                  })
                }
                placeholder={t("detail.fields.taxRate")}
              />
              <Input
                aria-label={`${t("detail.fields.taxBase")} ${index + 1}`}
                inputMode="decimal"
                value={item.base ?? ""}
                disabled={!editable}
                onChange={(event) =>
                  updateItem(index, {
                    base: event.target.value || null,
                  })
                }
                placeholder={t("detail.fields.taxBase")}
              />
              <div className="flex items-center gap-1">
                <Input
                  aria-label={`${t("detail.fields.taxAmount")} ${index + 1}`}
                  inputMode="decimal"
                  value={item.amount}
                  disabled={!editable}
                  onChange={(event) =>
                    updateItem(index, { amount: event.target.value })
                  }
                  placeholder={t("detail.fields.taxAmount")}
                />
                {editable ? (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={t("detail.lines.removeLine")}
                    onClick={() => removeItem(index)}
                  >
                    <Trash2 className="h-3 w-3" />
                  </Button>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export interface DocumentDetailContentProps {
  document: ParserDocumentRow;
  lines: ParserDocumentLineRow[];
  fileUrl: string;
  canWrite: boolean;
  onChanged: () => void | Promise<void>;
}

export function DocumentDetailContent({
  document,
  fileUrl,
  canWrite,
  onChanged,
}: DocumentDetailContentProps) {
  const t = useTranslations("Parser");
  const locale = useLocale();
  const [draft, setDraft] = useState<CanonicalDocument | null>(
    document.extracted && !isCanonicalReceipt(document.extracted)
      ? document.extracted
      : null,
  );
  const [reviewNote, setReviewNote] = useState(document.review_note ?? "");
  const [saving, setSaving] = useState(false);
  const [approving, setApproving] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [actionError, setActionError] = useState("");
  const [saved, setSaved] = useState(false);

  const editableStatus =
    document.status === "needs_review" || document.status === "parsed";
  const canEdit = canWrite && editableStatus && draft !== null;
  const fileName =
    document.original_filename?.trim() || `document-${document.id.slice(0, 8)}`;
  const costLabel = formatCost(
    document.cost_usd,
    document.cost_cop,
    locale,
  );

  function updateDraft(
    updater: (current: CanonicalDocument) => CanonicalDocument,
  ) {
    setDraft((current) => (current ? updater(current) : current));
    setSaved(false);
  }

  function updateParty(
    partyKind: "supplier" | "customer",
    field: keyof NonNullable<CanonicalDocument["supplier"]>,
    value: string,
  ) {
    updateDraft((current) => {
      const existing = current[partyKind] ?? EMPTY_PARTY;
      return {
        ...current,
        [partyKind]: {
          ...existing,
          [field]: value === "" ? null : value,
        },
      };
    });
  }

  function updateTotals(
    field: keyof CanonicalDocument["totals"],
    value: string,
  ) {
    updateDraft((current) => ({
      ...current,
      totals: { ...current.totals, [field]: value },
    }));
  }

  function updateLine(index: number, patch: Partial<CanonicalLine>) {
    updateDraft((current) => ({
      ...current,
      lines: current.lines.map((line, i) =>
        i === index ? { ...line, ...patch } : line,
      ),
    }));
  }

  function addLine() {
    updateDraft((current) => ({
      ...current,
      lines: [...current.lines, emptyLine(current.lines.length)],
    }));
  }

  function removeLine(index: number) {
    updateDraft((current) => ({
      ...current,
      lines: current.lines
        .filter((_, i) => i !== index)
        .map((line, i) => ({ ...line, line_number: i + 1 })),
    }));
  }

  async function handleSave() {
    if (!canEdit || !draft || saving) return;
    setSaving(true);
    setActionError("");
    setSaved(false);
    try {
      await updateParserDocument(document.id, {
        extracted: draft as unknown as Record<string, unknown>,
        lines: draft.lines as unknown[],
        review_note: reviewNote.trim() ? reviewNote.trim() : null,
      });
      setSaved(true);
      toast.success(t("detail.saved"));
      await onChanged();
    } catch (err) {
      setActionError(parserErrorMessage(err, t("detail.saveError")));
    } finally {
      setSaving(false);
    }
  }

  async function handleApprove() {
    if (!canWrite || approving) return;
    const issueCount = document.validation?.issues.length ?? 0;
    if (
      issueCount > 0 &&
      typeof window !== "undefined" &&
      !window.confirm(t("detail.approveConfirmWithIssues"))
    ) {
      return;
    }
    setApproving(true);
    setActionError("");
    try {
      await approveParserDocument(
        document.id,
        reviewNote.trim() ? reviewNote.trim() : null,
      );
      toast.success(t("detail.approved"));
      await onChanged();
    } catch (err) {
      setActionError(parserErrorMessage(err, t("detail.approveError")));
    } finally {
      setApproving(false);
    }
  }

  async function handleRetry() {
    if (!canWrite || retrying) return;
    if (
      typeof window !== "undefined" &&
      !window.confirm(t("detail.retryConfirm"))
    ) {
      return;
    }
    setRetrying(true);
    setActionError("");
    try {
      await retryParserDocument(document.id);
      toast.success(t("detail.retrySuccess"));
      await onChanged();
    } catch (err) {
      setActionError(parserErrorMessage(err, t("detail.retryError")));
    } finally {
      setRetrying(false);
    }
  }

  const methodLabel =
    document.extraction_method === "xml"
      ? t("detail.methodXml")
      : document.extraction_method === "llm_text"
        ? t("detail.methodLlmText")
        : document.extraction_method === "llm_vision"
          ? t("detail.methodLlmVision")
          : null;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Link
            href="/documentos"
            className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {t("detail.back")}
          </Link>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <h1 className="truncate text-xl font-bold tracking-tight text-foreground">
              {fileName}
            </h1>
            <ParserStatusBadge status={document.status} />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canWrite && document.status === "failed" ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => void handleRetry()}
              disabled={retrying}
            >
              {retrying ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RotateCcw className="h-3.5 w-3.5" />
              )}
              {t("detail.retry")}
            </Button>
          ) : null}
          {canWrite && editableStatus ? (
            <Button
              size="sm"
              onClick={() => void handleApprove()}
              disabled={approving}
            >
              {approving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="h-3.5 w-3.5" />
              )}
              {approving ? t("detail.approving") : t("detail.approve")}
            </Button>
          ) : null}
        </div>
      </div>

      {!canWrite ? (
        <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {t("detail.readOnly")}
        </p>
      ) : !editableStatus ? (
        <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {t("detail.statusNote")}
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

      <div className="grid gap-5 lg:grid-cols-2">
        <div className="space-y-4">
          <OriginalViewer
            fileUrl={fileUrl}
            filename={fileName}
            kind={document.input_kind}
            mime={document.detected_mime ?? document.declared_mime}
          />

          <section className="rounded-xl border border-border bg-card p-4">
            <h2 className="text-sm font-semibold text-foreground">
              {t("detail.metadata")}
            </h2>
            <dl className="mt-3 grid gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
              <div>
                <dt className="text-muted-foreground">
                  {t("detail.kind")}
                </dt>
                <dd className="text-foreground">
                  {t(`kind.${document.input_kind}`)}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">
                  {t("detail.source")}
                </dt>
                <dd className="text-foreground">
                  {t(`channel.${document.source_channel}`)}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">
                  {t("detail.size")}
                </dt>
                <dd className="text-foreground">
                  {formatBytes(document.size_bytes)}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">
                  {t("detail.createdAt")}
                </dt>
                <dd className="text-foreground">
                  {formatDateTime(document.created_at, locale)}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">
                  {t("detail.updatedAt")}
                </dt>
                <dd className="text-foreground">
                  {formatDateTime(document.updated_at, locale)}
                </dd>
              </div>
              {methodLabel ? (
                <div>
                  <dt className="text-muted-foreground">
                    {t("detail.extractionMethod")}
                  </dt>
                  <dd className="text-foreground">{methodLabel}</dd>
                </div>
              ) : null}
              {document.provider ? (
                <div>
                  <dt className="text-muted-foreground">
                    {t("detail.provider")}
                  </dt>
                  <dd className="text-foreground">{document.provider}</dd>
                </div>
              ) : null}
              {document.model ? (
                <div>
                  <dt className="text-muted-foreground">
                    {t("detail.model")}
                  </dt>
                  <dd className="break-all text-foreground">
                    {document.model}
                  </dd>
                </div>
              ) : null}
              {costLabel ? (
                <div>
                  <dt className="text-muted-foreground">
                    {t("detail.cost")}
                  </dt>
                  <dd className="text-foreground">{costLabel}</dd>
                </div>
              ) : null}
              <div>
                <dt className="text-muted-foreground">
                  {t("detail.attempts")}
                </dt>
                <dd className="text-foreground">{document.attempts}</dd>
              </div>
            </dl>
            {document.error_code ? (
              <div className="mt-3 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                <p className="font-medium">{t("detail.error")}</p>
                <p className="mt-0.5">
                  {t(validationMessageKey(document.error_code))}
                </p>
                <p className="mt-0.5 font-mono text-[10px] opacity-70">
                  {document.error_code}
                </p>
              </div>
            ) : null}
            {!canEdit && document.review_note ? (
              <div className="mt-3 text-xs">
                <p className="text-muted-foreground">
                  {t("detail.reviewNote")}
                </p>
                <p className="mt-0.5 whitespace-pre-wrap text-foreground">
                  {document.review_note}
                </p>
              </div>
            ) : null}
          </section>
        </div>

        <div className="space-y-4">
          <section className="rounded-xl border border-border bg-card p-4">
            <h2 className="text-sm font-semibold text-foreground">
              {t("detail.review")}
            </h2>
            <div className="mt-3">
              <ValidationIssues validation={document.validation} />
            </div>
          </section>

          {draft === null ? (
            <section className="rounded-xl border border-dashed border-border bg-card p-4 text-sm text-muted-foreground">
              {t("detail.noExtraction")}
            </section>
          ) : (
            <section className="space-y-4 rounded-xl border border-border bg-card p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-foreground">
                  {t("detail.fields.title")}
                </h2>
                {canEdit ? (
                  <Button
                    size="sm"
                    onClick={() => void handleSave()}
                    disabled={saving}
                  >
                    {saving ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Save className="h-3.5 w-3.5" />
                    )}
                    {saving ? t("detail.saving") : t("detail.save")}
                  </Button>
                ) : null}
              </div>
              {saved ? (
                <p className="text-xs text-emerald-700 dark:text-emerald-300">
                  {t("detail.saved")}
                </p>
              ) : null}

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="parser-field-doc-type">
                    {t("detail.fields.documentType")}
                  </Label>
                  <select
                    id="parser-field-doc-type"
                    value={draft.document_type}
                    disabled={!canEdit}
                    onChange={(event) =>
                      updateDraft((current) => ({
                        ...current,
                        document_type: event.target.value as ParserDocType,
                      }))
                    }
                    className={selectClass}
                  >
                    {PARSER_DOC_TYPE_VALUES.map((value) => (
                      <option key={value} value={value}>
                        {t(`type.${value}`)}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="parser-field-issue-date">
                    {t("detail.fields.issueDate")}
                  </Label>
                  <Input
                    id="parser-field-issue-date"
                    type="date"
                    value={draft.issue_date ?? ""}
                    disabled={!canEdit}
                    onChange={(event) =>
                      updateDraft((current) => ({
                        ...current,
                        issue_date: event.target.value || null,
                      }))
                    }
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="parser-field-prefix">
                    {t("detail.fields.prefix")}
                  </Label>
                  <Input
                    id="parser-field-prefix"
                    value={draft.prefix ?? ""}
                    disabled={!canEdit}
                    onChange={(event) =>
                      updateDraft((current) => ({
                        ...current,
                        prefix: event.target.value || null,
                      }))
                    }
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="parser-field-number">
                    {t("detail.fields.number")}
                  </Label>
                  <Input
                    id="parser-field-number"
                    value={draft.number ?? ""}
                    disabled={!canEdit}
                    onChange={(event) =>
                      updateDraft((current) => ({
                        ...current,
                        number: event.target.value || null,
                      }))
                    }
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="parser-field-currency">
                    {t("detail.fields.currency")}
                  </Label>
                  <Input
                    id="parser-field-currency"
                    value={draft.currency ?? ""}
                    maxLength={3}
                    disabled={!canEdit}
                    onChange={(event) =>
                      updateDraft((current) => ({
                        ...current,
                        currency: event.target.value.toUpperCase() || null,
                      }))
                    }
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="parser-field-cufe">
                    {t("detail.fields.cufe")}
                  </Label>
                  <Input
                    id="parser-field-cufe"
                    value={draft.cufe ?? ""}
                    disabled={!canEdit}
                    onChange={(event) =>
                      updateDraft((current) => ({
                        ...current,
                        cufe: event.target.value || null,
                      }))
                    }
                  />
                </div>
              </div>

              <div className="space-y-2 border-t border-border pt-3">
                <h3 className="text-xs font-semibold text-foreground">
                  {t("detail.fields.supplier")}
                </h3>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="parser-field-supplier-name">
                      {t("detail.fields.supplierName")}
                    </Label>
                    <Input
                      id="parser-field-supplier-name"
                      value={draft.supplier?.name ?? ""}
                      disabled={!canEdit}
                      onChange={(event) =>
                        updateParty("supplier", "name", event.target.value)
                      }
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="parser-field-supplier-id-type">
                      {t("detail.fields.supplierIdType")}
                    </Label>
                    <Input
                      id="parser-field-supplier-id-type"
                      value={draft.supplier?.id_type ?? ""}
                      disabled={!canEdit}
                      onChange={(event) =>
                        updateParty("supplier", "id_type", event.target.value)
                      }
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="parser-field-supplier-id-number">
                      {t("detail.fields.supplierIdNumber")}
                    </Label>
                    <Input
                      id="parser-field-supplier-id-number"
                      value={draft.supplier?.id_number ?? ""}
                      disabled={!canEdit}
                      onChange={(event) =>
                        updateParty(
                          "supplier",
                          "id_number",
                          event.target.value,
                        )
                      }
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="parser-field-supplier-dv">
                      {t("detail.fields.supplierCheckDigit")}
                    </Label>
                    <Input
                      id="parser-field-supplier-dv"
                      value={draft.supplier?.check_digit ?? ""}
                      maxLength={4}
                      disabled={!canEdit}
                      onChange={(event) =>
                        updateParty(
                          "supplier",
                          "check_digit",
                          event.target.value,
                        )
                      }
                    />
                  </div>
                </div>
              </div>

              <div className="space-y-2 border-t border-border pt-3">
                <h3 className="text-xs font-semibold text-foreground">
                  {t("detail.fields.customer")}
                </h3>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="parser-field-customer-name">
                      {t("detail.fields.customerName")}
                    </Label>
                    <Input
                      id="parser-field-customer-name"
                      value={draft.customer?.name ?? ""}
                      disabled={!canEdit}
                      onChange={(event) =>
                        updateParty("customer", "name", event.target.value)
                      }
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="parser-field-customer-id-type">
                      {t("detail.fields.customerIdType")}
                    </Label>
                    <Input
                      id="parser-field-customer-id-type"
                      value={draft.customer?.id_type ?? ""}
                      disabled={!canEdit}
                      onChange={(event) =>
                        updateParty("customer", "id_type", event.target.value)
                      }
                    />
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor="parser-field-customer-id-number">
                      {t("detail.fields.customerIdNumber")}
                    </Label>
                    <Input
                      id="parser-field-customer-id-number"
                      value={draft.customer?.id_number ?? ""}
                      disabled={!canEdit}
                      onChange={(event) =>
                        updateParty(
                          "customer",
                          "id_number",
                          event.target.value,
                        )
                      }
                    />
                  </div>
                </div>
              </div>

              <div className="space-y-2 border-t border-border pt-3">
                <h3 className="text-xs font-semibold text-foreground">
                  {t("detail.fields.totals")}
                </h3>
                <div className="grid gap-3 sm:grid-cols-2">
                  {(
                    [
                      ["line_extension", "lineExtension"],
                      ["tax_exclusive", "taxExclusive"],
                      ["tax_inclusive", "taxInclusive"],
                      ["allowance_total", "allowanceTotal"],
                      ["charge_total", "chargeTotal"],
                      ["prepaid_amount", "prepaidAmount"],
                      ["payable_amount", "payableAmount"],
                    ] as const
                  ).map(([field, labelKey]) => (
                    <div key={field} className="space-y-1">
                      <Label htmlFor={`parser-field-${field}`}>
                        {t(`detail.fields.${labelKey}`)}
                      </Label>
                      <Input
                        id={`parser-field-${field}`}
                        inputMode="decimal"
                        value={draft.totals[field] ?? ""}
                        disabled={!canEdit}
                        onChange={(event) =>
                          updateTotals(field, event.target.value)
                        }
                      />
                    </div>
                  ))}
                </div>
              </div>

              <div className="border-t border-border pt-3">
                <TaxListEditor
                  title={t("detail.fields.taxes")}
                  addLabel={t("detail.fields.addTax")}
                  items={draft.taxes}
                  editable={canEdit}
                  onChange={(taxes) =>
                    updateDraft((current) => ({ ...current, taxes }))
                  }
                />
              </div>

              <div className="border-t border-border pt-3">
                <TaxListEditor
                  title={t("detail.fields.withholdings")}
                  addLabel={t("detail.fields.addWithholding")}
                  items={draft.withholdings}
                  editable={canEdit}
                  onChange={(withholdings) =>
                    updateDraft((current) => ({ ...current, withholdings }))
                  }
                />
              </div>

              <div className="space-y-2 border-t border-border pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-foreground">
                    {t("detail.lines.title")}
                  </h3>
                  {canEdit ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={addLine}
                    >
                      <Plus className="h-3 w-3" />
                      {t("detail.lines.addLine")}
                    </Button>
                  ) : null}
                </div>
                {draft.lines.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {t("detail.lines.empty")}
                  </p>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t("detail.lines.number")}</TableHead>
                        <TableHead>{t("detail.lines.description")}</TableHead>
                        <TableHead>{t("detail.lines.quantity")}</TableHead>
                        <TableHead>{t("detail.lines.unitPrice")}</TableHead>
                        <TableHead>{t("detail.lines.discount")}</TableHead>
                        <TableHead>{t("detail.lines.taxBase")}</TableHead>
                        <TableHead>{t("detail.lines.taxRate")}</TableHead>
                        <TableHead>{t("detail.lines.taxAmount")}</TableHead>
                        <TableHead>{t("detail.lines.lineTotal")}</TableHead>
                        {canEdit ? <TableHead /> : null}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {draft.lines.map((line, index) => (
                        <TableRow key={index}>
                          <TableCell className="text-xs text-muted-foreground">
                            {index + 1}
                          </TableCell>
                          <TableCell className="min-w-40">
                            <Input
                              aria-label={`${t("detail.lines.description")} ${index + 1}`}
                              value={line.description}
                              disabled={!canEdit}
                              onChange={(event) =>
                                updateLine(index, {
                                  description: event.target.value,
                                })
                              }
                            />
                          </TableCell>
                          <TableCell className="min-w-20">
                            <Input
                              aria-label={`${t("detail.lines.quantity")} ${index + 1}`}
                              inputMode="decimal"
                              value={line.quantity}
                              disabled={!canEdit}
                              onChange={(event) =>
                                updateLine(index, {
                                  quantity: event.target.value,
                                })
                              }
                            />
                          </TableCell>
                          <TableCell className="min-w-24">
                            <Input
                              aria-label={`${t("detail.lines.unitPrice")} ${index + 1}`}
                              inputMode="decimal"
                              value={line.unit_price}
                              disabled={!canEdit}
                              onChange={(event) =>
                                updateLine(index, {
                                  unit_price: event.target.value,
                                })
                              }
                            />
                          </TableCell>
                          <TableCell className="min-w-20">
                            <Input
                              aria-label={`${t("detail.lines.discount")} ${index + 1}`}
                              inputMode="decimal"
                              value={line.discount_amount}
                              disabled={!canEdit}
                              onChange={(event) =>
                                updateLine(index, {
                                  discount_amount: event.target.value,
                                })
                              }
                            />
                          </TableCell>
                          <TableCell className="min-w-24">
                            <Input
                              aria-label={`${t("detail.lines.taxBase")} ${index + 1}`}
                              inputMode="decimal"
                              value={line.tax_base}
                              disabled={!canEdit}
                              onChange={(event) =>
                                updateLine(index, {
                                  tax_base: event.target.value,
                                })
                              }
                            />
                          </TableCell>
                          <TableCell className="min-w-20">
                            <Input
                              aria-label={`${t("detail.lines.taxRate")} ${index + 1}`}
                              inputMode="decimal"
                              value={line.tax_rate}
                              disabled={!canEdit}
                              onChange={(event) =>
                                updateLine(index, {
                                  tax_rate: event.target.value,
                                })
                              }
                            />
                          </TableCell>
                          <TableCell className="min-w-24">
                            <Input
                              aria-label={`${t("detail.lines.taxAmount")} ${index + 1}`}
                              inputMode="decimal"
                              value={line.tax_amount}
                              disabled={!canEdit}
                              onChange={(event) =>
                                updateLine(index, {
                                  tax_amount: event.target.value,
                                })
                              }
                            />
                          </TableCell>
                          <TableCell className="min-w-24">
                            <Input
                              aria-label={`${t("detail.lines.lineTotal")} ${index + 1}`}
                              inputMode="decimal"
                              value={line.line_total}
                              disabled={!canEdit}
                              onChange={(event) =>
                                updateLine(index, {
                                  line_total: event.target.value,
                                })
                              }
                            />
                          </TableCell>
                          {canEdit ? (
                            <TableCell>
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                aria-label={t("detail.lines.removeLine")}
                                onClick={() => removeLine(index)}
                              >
                                <Trash2 className="h-3 w-3" />
                              </Button>
                            </TableCell>
                          ) : null}
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </div>

              {canEdit ? (
                <>
                  <div className="space-y-1 border-t border-border pt-3">
                    <Label htmlFor="parser-field-review-note">
                      {t("detail.reviewNote")}
                    </Label>
                    <Textarea
                      id="parser-field-review-note"
                      value={reviewNote}
                      maxLength={1000}
                      placeholder={t("detail.reviewNotePlaceholder")}
                      onChange={(event) => setReviewNote(event.target.value)}
                    />
                  </div>
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      onClick={() => void handleSave()}
                      disabled={saving}
                    >
                      {saving ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Save className="h-3.5 w-3.5" />
                      )}
                      {saving ? t("detail.saving") : t("detail.save")}
                    </Button>
                  </div>
                </>
              ) : canWrite && editableStatus ? (
                <div className="space-y-1 border-t border-border pt-3">
                  <Label htmlFor="parser-field-review-note">
                    {t("detail.reviewNote")}
                  </Label>
                  <Textarea
                    id="parser-field-review-note"
                    value={reviewNote}
                    maxLength={1000}
                    placeholder={t("detail.reviewNotePlaceholder")}
                    onChange={(event) => setReviewNote(event.target.value)}
                  />
                </div>
              ) : null}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

export function DocumentDetailView({ id }: { id: string }) {
  const t = useTranslations("Parser");
  const { accountRole, profileLoading } = useAuth();
  const canWrite =
    !profileLoading && accountRole ? hasMinRole(accountRole, "agent") : false;

  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "error"; notFound: boolean }
    | { status: "ready"; data: ParserDocumentDetail }
  >({ status: "loading" });
  const requestSeq = useRef(0);

  const load = useCallback((): Promise<void> => {
    const seq = ++requestSeq.current;
    return getParserDocument(id).then(
      (detail) => {
        if (seq !== requestSeq.current) return;
        setState({ status: "ready", data: detail });
      },
      (err: unknown) => {
        if (seq !== requestSeq.current) return;
        if (err instanceof ParserApiError && err.status === 404) {
          setState({ status: "error", notFound: true });
        } else {
          setState({ status: "error", notFound: false });
        }
      },
    );
  }, [id]);

  useEffect(() => {
    void load();
    return () => {
      requestSeq.current += 1;
    };
  }, [load]);

  const doc = state.status === "ready" ? state.data.document : null;
  const pending = doc
    ? doc.status === "queued" || doc.status === "processing"
    : false;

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
    const interval = window.setInterval(tick, PARSER_POLL_INTERVAL_MS);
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
          href="/documentos"
          className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          {t("detail.back")}
        </Link>
        <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t("detail.loading")}
        </div>
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div className="space-y-3">
        <Link
          href="/documentos"
          className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          {t("detail.back")}
        </Link>
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          <span>
            {state.notFound ? t("detail.notFound") : t("detail.loadError")}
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
              {t("detail.retryLoad")}
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <DocumentDetailContent
      key={`${state.data.document.id}:${state.data.document.updated_at}`}
      document={state.data.document}
      lines={state.data.lines}
      fileUrl={state.data.file_url || parserDocumentFileUrl(id)}
      canWrite={canWrite}
      onChanged={() => load()}
    />
  );
}
