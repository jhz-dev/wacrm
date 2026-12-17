"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { format } from "date-fns";
import {
  Download,
  FileText,
  FileUp,
  Loader2,
  RefreshCw,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useAuth } from "@/hooks/use-auth";
import { hasMinRole } from "@/lib/auth/roles";
import { getDateLocale } from "@/i18n/date-locale";
import {
  PARSER_ACCEPT_ATTRIBUTE,
  PARSER_DOC_TYPE_VALUES,
  PARSER_POLL_INTERVAL_MS,
  PARSER_SOURCE_CHANNEL_VALUES,
  PARSER_STATUS_VALUES,
  deleteParserDocument,
  hasPendingParserDocuments,
  listParserDocuments,
  parserDocumentNumber,
  parserDocumentSupplier,
  parserDocumentTotal,
  parserErrorMessage,
  parserUploadErrorCode,
  retryParserDocument,
  uploadParserDocument,
  validateParserUploadFile,
  type ParserDocType,
  type ParserDocumentRow,
  type ParserSourceChannel,
  type ParserStatus,
  type ParserUploadErrorCode,
  type ParserUploadValidationCode,
} from "@/lib/parser/client";
import { cn } from "@/lib/utils";

import { ExportDialog } from "./export-dialog";

const PAGE_LIMIT = 50;

const STATUS_BADGE_CLASSES: Record<ParserStatus, string> = {
  queued: "border-border bg-muted text-muted-foreground",
  processing:
    "border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-blue-300",
  parsed:
    "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  needs_review:
    "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  approved:
    "border-green-500/40 bg-green-500/10 text-green-700 dark:text-green-300",
  exported:
    "border-teal-500/40 bg-teal-500/10 text-teal-700 dark:text-teal-300",
  failed: "border-destructive/40 bg-destructive/10 text-destructive",
};

const selectClass =
  "h-8 w-full rounded-lg border border-input bg-background px-2.5 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30";

export function ParserStatusBadge({ status }: { status: ParserStatus }) {
  const t = useTranslations("Parser");
  return (
    <Badge variant="outline" className={STATUS_BADGE_CLASSES[status]}>
      {status === "processing" ? (
        <Loader2 className="h-3 w-3 animate-spin" />
      ) : null}
      {t(`status.${status}`)}
    </Badge>
  );
}

function formatRowDate(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return format(date, "PP p", { locale: getDateLocale(locale) });
  } catch {
    return iso;
  }
}

export interface DocumentsTableProps {
  documents: ParserDocumentRow[];
  canWrite: boolean;
  canDelete: boolean;
  busyId?: string | null;
  onRetry: (doc: ParserDocumentRow) => void;
  onDelete: (doc: ParserDocumentRow) => void;
}

export function DocumentsTable({
  documents,
  canWrite,
  canDelete,
  busyId = null,
  onRetry,
  onDelete,
}: DocumentsTableProps) {
  const t = useTranslations("Parser");
  const locale = useLocale();

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t("list.columns.file")}</TableHead>
          <TableHead className="hidden lg:table-cell">
            {t("list.columns.date")}
          </TableHead>
          <TableHead className="hidden md:table-cell">
            {t("list.columns.type")}
          </TableHead>
          <TableHead className="hidden xl:table-cell">
            {t("list.columns.supplier")}
          </TableHead>
          <TableHead className="hidden lg:table-cell">
            {t("list.columns.number")}
          </TableHead>
          <TableHead className="hidden lg:table-cell">
            {t("list.columns.total")}
          </TableHead>
          <TableHead>{t("list.columns.status")}</TableHead>
          <TableHead className="hidden md:table-cell">
            {t("list.columns.channel")}
          </TableHead>
          <TableHead className="text-right">
            {t("list.columns.actions")}
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {documents.map((doc) => {
          const fileName =
            doc.original_filename?.trim() ||
            `document-${doc.id.slice(0, 8)}`;
          const dateLabel = formatRowDate(doc.created_at, locale);
          const busy = busyId === doc.id;
          return (
            <TableRow key={doc.id}>
              <TableCell className="max-w-56">
                <div className="flex items-center gap-2">
                  <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0">
                    <Link
                      href={`/documentos/${doc.id}`}
                      className="block truncate text-sm font-medium text-foreground hover:underline"
                    >
                      {fileName}
                    </Link>
                    <span className="block truncate text-xs text-muted-foreground lg:hidden">
                      {dateLabel}
                    </span>
                  </div>
                </div>
              </TableCell>
              <TableCell className="hidden text-xs text-muted-foreground lg:table-cell">
                {dateLabel}
              </TableCell>
              <TableCell className="hidden md:table-cell">
                <span className="text-xs text-foreground">
                  {doc.doc_type
                    ? t(`type.${doc.doc_type}`)
                    : t("type.unknown")}
                </span>
              </TableCell>
              <TableCell className="hidden max-w-48 truncate text-xs text-foreground xl:table-cell">
                {parserDocumentSupplier(doc)}
              </TableCell>
              <TableCell className="hidden lg:table-cell">
                <span className="text-xs text-foreground">
                  {parserDocumentNumber(doc)}
                </span>
              </TableCell>
              <TableCell className="hidden lg:table-cell">
                <span className="text-xs tabular-nums text-foreground">
                  {parserDocumentTotal(doc)}
                </span>
              </TableCell>
              <TableCell>
                <ParserStatusBadge status={doc.status} />
              </TableCell>
              <TableCell className="hidden md:table-cell">
                <span className="text-xs text-muted-foreground">
                  {t(`channel.${doc.source_channel}`)}
                </span>
              </TableCell>
              <TableCell>
                <div
                  role="group"
                  aria-label={fileName}
                  className="flex justify-end gap-1"
                >
                  <Link
                    href={`/documentos/${doc.id}`}
                    className={cn(
                      buttonVariants({ variant: "outline", size: "xs" }),
                    )}
                  >
                    {t("list.view")}
                  </Link>
                  {canWrite && doc.status === "failed" ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => onRetry(doc)}
                    >
                      {busy ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <RotateCcw className="h-3 w-3" />
                      )}
                      {t("list.retry")}
                    </Button>
                  ) : null}
                  {canDelete ? (
                    <Button
                      size="xs"
                      variant="destructive"
                      disabled={busy}
                      aria-label={t("list.delete")}
                      onClick={() => onDelete(doc)}
                    >
                      <Trash2 className="h-3 w-3" />
                      {t("list.delete")}
                    </Button>
                  ) : null}
                </div>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

interface UploadItem {
  id: string;
  name: string;
  state: "uploading" | "done" | "duplicate" | "error";
  errorKey?: ParserUploadErrorCode | ParserUploadValidationCode;
}

export function DocumentsView() {
  const t = useTranslations("Parser");
  const { accountRole, profileLoading } = useAuth();
  const canWrite =
    !profileLoading && accountRole ? hasMinRole(accountRole, "agent") : false;
  const canDelete =
    !profileLoading && accountRole ? hasMinRole(accountRole, "admin") : false;

  const [documents, setDocuments] = useState<ParserDocumentRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [offset, setOffset] = useState(0);

  const [statusFilter, setStatusFilter] = useState<ParserStatus | "">("");
  const [docTypeFilter, setDocTypeFilter] = useState<ParserDocType | "">("");
  const [channelFilter, setChannelFilter] = useState<
    ParserSourceChannel | ""
  >("");
  const [fromFilter, setFromFilter] = useState("");
  const [toFilter, setToFilter] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");

  const [uploadItems, setUploadItems] = useState<UploadItem[]>([]);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);

  const requestSeq = useRef(0);

  const loadDocuments = useCallback(
    async (silent: boolean) => {
      const seq = ++requestSeq.current;
      if (!silent) setLoading(true);
      try {
        const page = await listParserDocuments({
          status: statusFilter ? [statusFilter] : undefined,
          doc_type: docTypeFilter ? [docTypeFilter] : undefined,
          source_channel: channelFilter || undefined,
          from: fromFilter || undefined,
          to: toFilter || undefined,
          q: searchQuery || undefined,
          limit: PAGE_LIMIT,
          offset,
        });
        if (seq !== requestSeq.current) return;
        setDocuments(page.documents);
        setNextOffset(page.next_offset);
        setLoadError(false);
      } catch {
        if (seq !== requestSeq.current) return;
        setLoadError(true);
        if (!silent) setDocuments([]);
      } finally {
        if (seq === requestSeq.current) setLoading(false);
      }
    },
    [
      statusFilter,
      docTypeFilter,
      channelFilter,
      fromFilter,
      toFilter,
      searchQuery,
      offset,
    ],
  );

  useEffect(() => {
    void loadDocuments(false);
    return () => {
      requestSeq.current += 1;
    };
  }, [loadDocuments]);

  const pending = hasPendingParserDocuments(documents);
  useEffect(() => {
    if (!pending) return;
    const tick = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState !== "visible"
      ) {
        return;
      }
      void loadDocuments(true);
    };
    const interval = window.setInterval(tick, PARSER_POLL_INTERVAL_MS);
    const onVisibility = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "visible"
      ) {
        void loadDocuments(true);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [pending, loadDocuments]);

  function resetPage() {
    setOffset(0);
  }

  function clearFilters() {
    setStatusFilter("");
    setDocTypeFilter("");
    setChannelFilter("");
    setFromFilter("");
    setToFilter("");
    setSearchInput("");
    setSearchQuery("");
    setOffset(0);
  }

  async function handleFiles(fileList: File[]) {
    if (!canWrite || uploadBusy || fileList.length === 0) return;
    setUploadBusy(true);
    const items: UploadItem[] = fileList.map((file, index) => ({
      id: `${Date.now()}-${index}-${file.name}`,
      name: file.name,
      state: "uploading",
    }));
    setUploadItems(items);
    let uploadedAny = false;

    for (let index = 0; index < fileList.length; index += 1) {
      const file = fileList[index];
      const check = validateParserUploadFile(file);
      if (!check.ok) {
        setUploadItems((prev) =>
          prev.map((item, i) =>
            i === index
              ? { ...item, state: "error", errorKey: check.code }
              : item,
          ),
        );
        continue;
      }
      try {
        const result = await uploadParserDocument(file);
        uploadedAny = true;
        setUploadItems((prev) =>
          prev.map((item, i) =>
            i === index
              ? {
                  ...item,
                  state: result.duplicate ? "duplicate" : "done",
                }
              : item,
          ),
        );
      } catch (err) {
        setUploadItems((prev) =>
          prev.map((item, i) =>
            i === index
              ? {
                  ...item,
                  state: "error",
                  errorKey: parserUploadErrorCode(err),
                }
              : item,
          ),
        );
      }
    }

    setUploadBusy(false);
    if (uploadedAny) {
      if (offset !== 0) setOffset(0);
      else void loadDocuments(true);
    }
  }

  async function handleRetry(doc: ParserDocumentRow) {
    if (!canWrite) return;
    setBusyId(doc.id);
    try {
      await retryParserDocument(doc.id);
      toast.success(t("list.toastRetried"));
      await loadDocuments(true);
    } catch (err) {
      toast.error(parserErrorMessage(err, t("detail.retryError")));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(doc: ParserDocumentRow) {
    if (!canDelete) return;
    if (
      typeof window !== "undefined" &&
      !window.confirm(t("list.deleteConfirm"))
    ) {
      return;
    }
    setBusyId(doc.id);
    try {
      await deleteParserDocument(doc.id);
      toast.success(t("list.toastDeleted"));
      if (documents.length === 1 && offset > 0) {
        setOffset(Math.max(0, offset - PAGE_LIMIT));
      } else {
        await loadDocuments(true);
      }
    } catch (err) {
      toast.error(parserErrorMessage(err, t("list.deleteError")));
    } finally {
      setBusyId(null);
    }
  }

  const hasActiveFilters =
    statusFilter !== "" ||
    docTypeFilter !== "" ||
    channelFilter !== "" ||
    fromFilter !== "" ||
    toFilter !== "" ||
    searchQuery !== "";
  const uploadingItem = uploadItems.find((item) => item.state === "uploading");
  const uploadCurrent = uploadingItem
    ? uploadItems.indexOf(uploadingItem) + 1
    : 1;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <FileText className="h-6 w-6 text-primary" />
            <h1 className="text-2xl font-bold tracking-tight text-foreground">
              {t("list.title")}
            </h1>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("list.subtitle")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canWrite ? (
            <Button size="sm" onClick={() => setExportOpen(true)}>
              <Download className="h-3.5 w-3.5" />
              {t("list.export")}
            </Button>
          ) : null}
        </div>
      </div>

      {!profileLoading && accountRole && !canWrite ? (
        <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {t("list.readOnly")}
        </p>
      ) : null}

      {canWrite ? (
        <section
          aria-label={t("list.upload")}
          onDragOver={(event) => {
            event.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragActive(false);
            void handleFiles(Array.from(event.dataTransfer.files ?? []));
          }}
          className={cn(
            "rounded-xl border border-dashed p-4 transition-colors",
            dragActive
              ? "border-primary bg-primary/5"
              : "border-border bg-card",
          )}
        >
          <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                <FileUp className="h-5 w-5" />
              </div>
              <div>
                <p className="text-sm font-medium text-foreground">
                  {t("list.uploadHint")}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t("list.uploadLimits")}
                </p>
              </div>
            </div>
            <label
              className={cn(
                buttonVariants({ variant: "outline", size: "sm" }),
                "cursor-pointer focus-within:ring-3 focus-within:ring-ring/50",
                uploadBusy && "pointer-events-none opacity-50",
              )}
            >
              {uploadBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <FileUp className="h-3.5 w-3.5" />
              )}
              {uploadBusy
                ? t("list.uploading", {
                    current: uploadCurrent,
                    total: uploadItems.length,
                  })
                : t("list.uploadButton")}
              <input
                type="file"
                multiple
                accept={PARSER_ACCEPT_ATTRIBUTE}
                disabled={uploadBusy}
                className="sr-only"
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  event.target.value = "";
                  void handleFiles(files);
                }}
              />
            </label>
          </div>

          {uploadItems.length > 0 ? (
            <ul
              aria-live="polite"
              className="mt-3 space-y-1 border-t border-border pt-3 text-xs"
            >
              {uploadItems.map((item) => (
                <li
                  key={item.id}
                  className={cn(
                    "flex items-center gap-2",
                    item.state === "error"
                      ? "text-destructive"
                      : "text-muted-foreground",
                  )}
                >
                  {item.state === "uploading" ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : null}
                  <span className="min-w-0 truncate">
                    {item.state === "done"
                      ? t("list.uploadResultDone", { name: item.name })
                      : item.state === "duplicate"
                        ? t("list.uploadResultDuplicate", { name: item.name })
                        : item.state === "error"
                          ? t("list.uploadResultError", {
                              name: item.name,
                              error: t(
                                `list.uploadErrors.${item.errorKey ?? "generic"}`,
                              ),
                            })
                          : t("list.uploadItemUploading", {
                              name: item.name,
                            })}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}

      <section className="space-y-3 rounded-xl border border-border bg-card p-3">
        <div className="flex flex-wrap items-end gap-2">
          <form
            className="flex min-w-48 flex-1 items-end gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              setSearchQuery(searchInput.trim());
              resetPage();
            }}
          >
            <div className="flex-1 space-y-1">
              <label
                htmlFor="parser-filter-search"
                className="block text-xs text-muted-foreground"
              >
                {t("list.filters.search")}
              </label>
              <Input
                id="parser-filter-search"
                value={searchInput}
                onChange={(event) => setSearchInput(event.target.value)}
                placeholder={t("list.filters.search")}
              />
            </div>
            <Button type="submit" size="sm" variant="outline">
              {t("list.filters.apply")}
            </Button>
          </form>
          <div className="space-y-1">
            <label
              htmlFor="parser-filter-status"
              className="block text-xs text-muted-foreground"
            >
              {t("list.filters.status")}
            </label>
            <select
              id="parser-filter-status"
              value={statusFilter}
              onChange={(event) => {
                setStatusFilter(event.target.value as ParserStatus | "");
                resetPage();
              }}
              className={cn(selectClass, "w-36")}
            >
              <option value="">{t("list.filters.all")}</option>
              {PARSER_STATUS_VALUES.map((status) => (
                <option key={status} value={status}>
                  {t(`status.${status}`)}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <label
              htmlFor="parser-filter-type"
              className="block text-xs text-muted-foreground"
            >
              {t("list.filters.type")}
            </label>
            <select
              id="parser-filter-type"
              value={docTypeFilter}
              onChange={(event) => {
                setDocTypeFilter(event.target.value as ParserDocType | "");
                resetPage();
              }}
              className={cn(selectClass, "w-40")}
            >
              <option value="">{t("list.filters.all")}</option>
              {PARSER_DOC_TYPE_VALUES.map((value) => (
                <option key={value} value={value}>
                  {t(`type.${value}`)}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <label
              htmlFor="parser-filter-channel"
              className="block text-xs text-muted-foreground"
            >
              {t("list.filters.channel")}
            </label>
            <select
              id="parser-filter-channel"
              value={channelFilter}
              onChange={(event) => {
                setChannelFilter(
                  event.target.value as ParserSourceChannel | "",
                );
                resetPage();
              }}
              className={cn(selectClass, "w-36")}
            >
              <option value="">{t("list.filters.all")}</option>
              {PARSER_SOURCE_CHANNEL_VALUES.map((value) => (
                <option key={value} value={value}>
                  {t(`channel.${value}`)}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <label
              htmlFor="parser-filter-from"
              className="block text-xs text-muted-foreground"
            >
              {t("list.filters.from")}
            </label>
            <Input
              id="parser-filter-from"
              type="date"
              value={fromFilter}
              onChange={(event) => {
                setFromFilter(event.target.value);
                resetPage();
              }}
              className="w-36"
            />
          </div>
          <div className="space-y-1">
            <label
              htmlFor="parser-filter-to"
              className="block text-xs text-muted-foreground"
            >
              {t("list.filters.to")}
            </label>
            <Input
              id="parser-filter-to"
              type="date"
              value={toFilter}
              onChange={(event) => {
                setToFilter(event.target.value);
                resetPage();
              }}
              className="w-36"
            />
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={clearFilters}
          >
            {t("list.filters.clear")}
          </Button>
        </div>

        {loadError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
          >
            <span>{t("list.loadError")}</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void loadDocuments(false)}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {t("detail.retryLoad")}
            </Button>
          </div>
        ) : loading ? (
          <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t("list.loading")}
          </div>
        ) : documents.length === 0 ? (
          <div className="flex flex-col items-center rounded-xl border border-dashed border-border px-4 py-10 text-center">
            <FileText className="h-8 w-8 text-muted-foreground" />
            <p className="mt-2 text-sm font-medium text-foreground">
              {hasActiveFilters
                ? t("list.emptyFilteredTitle")
                : t("list.emptyTitle")}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {hasActiveFilters
                ? t("list.emptyFilteredDescription")
                : t("list.emptyDescription")}
            </p>
            {hasActiveFilters ? (
              <Button
                size="sm"
                variant="outline"
                className="mt-3"
                onClick={clearFilters}
              >
                {t("list.filters.clear")}
              </Button>
            ) : null}
          </div>
        ) : (
          <>
            {pending ? (
              <p
                className="flex items-center gap-1.5 text-xs text-muted-foreground"
                aria-live="polite"
              >
                <Loader2 className="h-3 w-3 animate-spin" />
                {t("list.polling")}
              </p>
            ) : null}
            <div className="rounded-lg border border-border">
              <DocumentsTable
                documents={documents}
                canWrite={canWrite}
                canDelete={canDelete}
                busyId={busyId}
                onRetry={(doc) => void handleRetry(doc)}
                onDelete={(doc) => void handleDelete(doc)}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                {t("list.pageInfo", {
                  from: offset + 1,
                  to: offset + documents.length,
                })}
              </span>
              <div className="flex items-center gap-1">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={offset === 0}
                  onClick={() => setOffset(Math.max(0, offset - PAGE_LIMIT))}
                >
                  {t("list.prev")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={nextOffset === null}
                  onClick={() => {
                    if (nextOffset !== null) setOffset(nextOffset);
                  }}
                >
                  {t("list.next")}
                </Button>
              </div>
            </div>
          </>
        )}
      </section>

      <ExportDialog
        open={exportOpen}
        onOpenChange={setExportOpen}
        initialFrom={fromFilter}
        initialTo={toFilter}
        initialDocType={docTypeFilter}
        onCreated={() => {
          void loadDocuments(true);
        }}
      />
    </div>
  );
}
