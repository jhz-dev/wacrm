"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { format } from "date-fns";
import {
  FileText,
  Loader2,
  Plus,
  ReceiptText,
  RefreshCw,
  Settings,
} from "lucide-react";
import { toast } from "sonner";

import { Button, buttonVariants } from "@/components/ui/button";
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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useAuth } from "@/hooks/use-auth";
import { hasMinRole } from "@/lib/auth/roles";
import {
  DIAN_INVOICE_STATUSES,
  DIAN_POLL_INTERVAL_MS,
  DianApiError,
  createDianInvoiceDraft,
  dianErrorMessage,
  dianInvoiceNumberDisplay,
  dianShortCufe,
  emptyDianLineForm,
  emptyDianWithholdingFormValues,
  formatCOP,
  generateDianIdempotencyKey,
  getDianContactProfile,
  hasPendingDianInvoices,
  listDianInvoices,
  previewDianInvoice,
  type DianContactProfileRow,
  type DianDocumentType,
  type DianInvoiceRow,
  type DianInvoiceStatus,
  type DianLineForm,
  type DianWithholdingFormValues,
} from "@/lib/dian/client";
import { getDateLocale } from "@/i18n/date-locale";
import { createClient } from "@/lib/supabase/client";
import { cn } from "@/lib/utils";

import { ContactPicker, type DianContactOption } from "./contact-picker";
import {
  ContactProfileForm,
  ContactProfileSummary,
} from "./contact-profile-form";
import { dianSelectClass, DianInvoiceStatusBadge } from "./dian-badges";
import { InvoiceItemsEditor } from "./invoice-items-editor";

const PAGE_LIMIT = 25;

function formatInvoiceDate(iso: string, locale: string): string {
  const date = new Date(`${iso.slice(0, 10)}T12:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return format(date, "PP", { locale: getDateLocale(locale) });
  } catch {
    return iso;
  }
}

export interface InvoicesTableProps {
  invoices: DianInvoiceRow[];
  contactNames?: Record<string, string>;
}

export function InvoicesTable({
  invoices,
  contactNames = {},
}: InvoicesTableProps) {
  const t = useTranslations("Dian");
  const locale = useLocale();

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t("invoices.columns.number")}</TableHead>
          <TableHead className="hidden md:table-cell">
            {t("invoices.columns.contact")}
          </TableHead>
          <TableHead className="hidden lg:table-cell">
            {t("invoices.columns.date")}
          </TableHead>
          <TableHead className="hidden md:table-cell">
            {t("invoices.columns.type")}
          </TableHead>
          <TableHead>{t("invoices.columns.total")}</TableHead>
          <TableHead>{t("invoices.columns.status")}</TableHead>
          <TableHead className="hidden xl:table-cell">
            {t("invoices.columns.cufe")}
          </TableHead>
          <TableHead className="text-right">
            {t("invoices.columns.actions")}
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {invoices.map((invoice) => {
          const display = dianInvoiceNumberDisplay(invoice);
          const contactLabel = invoice.contact_id
            ? contactNames[invoice.contact_id] ??
              `${invoice.contact_id.slice(0, 8)}…`
            : "—";
          const cufeShort = dianShortCufe(invoice.cufe);
          return (
            <TableRow key={invoice.id}>
              <TableCell>
                <div className="flex items-center gap-2">
                  <ReceiptText className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0">
                    <Link
                      href={`/facturacion/${invoice.id}`}
                      className="block truncate text-sm font-medium text-foreground hover:underline"
                    >
                      {display ?? t("invoices.noNumber")}
                    </Link>
                    <span className="block text-xs text-muted-foreground md:hidden">
                      {formatInvoiceDate(invoice.issue_date, locale)}
                    </span>
                  </div>
                </div>
              </TableCell>
              <TableCell className="hidden max-w-48 truncate text-xs text-foreground md:table-cell">
                {contactLabel}
              </TableCell>
              <TableCell className="hidden text-xs text-muted-foreground lg:table-cell">
                {formatInvoiceDate(invoice.issue_date, locale)}
              </TableCell>
              <TableCell className="hidden text-xs text-foreground md:table-cell">
                {t(`documentTypes.${invoice.document_type}`)}
              </TableCell>
              <TableCell className="text-xs tabular-nums text-foreground">
                {formatCOP(invoice.total_cents)}
              </TableCell>
              <TableCell>
                <DianInvoiceStatusBadge status={invoice.status} />
              </TableCell>
              <TableCell className="hidden max-w-36 truncate font-mono text-[11px] text-muted-foreground xl:table-cell">
                {cufeShort ?? "—"}
              </TableCell>
              <TableCell className="text-right">
                <Link
                  href={`/facturacion/${invoice.id}`}
                  className={cn(buttonVariants({ variant: "outline", size: "xs" }))}
                >
                  {t("invoices.view")}
                </Link>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

export interface NewInvoiceDialogProps {
  onClose: () => void;
  onCreated: (invoice: DianInvoiceRow) => void;
}

export function NewInvoiceDialog({
  onClose,
  onCreated,
}: NewInvoiceDialogProps) {
  const t = useTranslations("Dian");
  const [contact, setContact] = useState<DianContactOption | null>(null);
  const [profile, setProfile] = useState<DianContactProfileRow | null>(null);
  const [profileLoading, setProfileLoading] = useState(false);
  const [profileFailed, setProfileFailed] = useState(false);
  const [profileEditing, setProfileEditing] = useState(false);
  const [dealId, setDealId] = useState("");
  const [conversationId, setConversationId] = useState("");
  const [issueDate, setIssueDate] = useState(
    () => new Date().toISOString().slice(0, 10),
  );
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<DianLineForm[]>(() => [
    emptyDianLineForm(),
  ]);
  const [withholdings, setWithholdings] =
    useState<DianWithholdingFormValues>(emptyDianWithholdingFormValues);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!contact) {
      setProfile(null);
      setProfileFailed(false);
      setProfileEditing(false);
      return;
    }
    let cancelled = false;
    (async () => {
      setProfileLoading(true);
      setProfileFailed(false);
      try {
        const loaded = await getDianContactProfile(contact.id);
        if (cancelled) return;
        setProfile(loaded);
        setProfileEditing(loaded === null);
      } catch {
        if (cancelled) return;
        setProfile(null);
        setProfileFailed(true);
      } finally {
        if (!cancelled) setProfileLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [contact]);

  async function handleSaveDraft() {
    if (saving) return;
    setError("");
    if (!contact) {
      setError(t("invoices.create.contactRequired"));
      return;
    }
    const preview = previewDianInvoice(lines, withholdings);
    if (!preview.ok) {
      setError(
        dianErrorMessage(
          new DianApiError(400, preview.code, ""),
          t,
          t("invoices.create.saveError"),
        ),
      );
      return;
    }
    setSaving(true);
    try {
      const result = await createDianInvoiceDraft({
        contactId: contact.id,
        dealId: dealId.trim() === "" ? undefined : dealId.trim(),
        conversationId:
          conversationId.trim() === "" ? undefined : conversationId.trim(),
        issueDate,
        notes: notes.trim() === "" ? null : notes.trim(),
        items: preview.items,
        withholdingRates: preview.rates,
        idempotencyKey: generateDianIdempotencyKey(),
        source: "manual",
      });
      toast.success(t("invoices.create.createdToast"));
      onCreated(result.invoice);
    } catch (err) {
      setError(dianErrorMessage(err, t, t("invoices.create.saveError")));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next: boolean) => {
        if (!next && !saving) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto border-border bg-popover sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {t("invoices.create.title")}
          </DialogTitle>
          <DialogDescription>{t("invoices.create.description")}</DialogDescription>
        </DialogHeader>

        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {error}
          </div>
        ) : null}

        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label>{t("invoices.create.contact")}</Label>
            <ContactPicker
              selected={contact}
              onSelect={setContact}
              disabled={saving}
            />
          </div>

          {contact ? (
            <div className="space-y-2">
              {profileLoading ? (
                <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  {t("contactProfile.loading")}
                </p>
              ) : profileFailed ? (
                <p role="alert" className="text-xs text-destructive">
                  {t("contactProfile.loadError")}
                </p>
              ) : profileEditing || !profile ? (
                <ContactProfileForm
                  key={contact.id}
                  contactId={contact.id}
                  profile={profile}
                  canWrite={!saving}
                  onSaved={(saved) => {
                    setProfile(saved);
                    setProfileEditing(false);
                  }}
                  onCancel={
                    profile
                      ? () => setProfileEditing(false)
                      : undefined
                  }
                />
              ) : (
                <div className="space-y-2">
                  <ContactProfileSummary
                    profile={profile}
                    fallback={t("invoices.detail.notAvailable")}
                  />
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => setProfileEditing(true)}
                    >
                      {t("contactProfile.edit")}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="dian-create-issue-date">
                {t("invoices.create.issueDate")}
              </Label>
              <Input
                id="dian-create-issue-date"
                type="date"
                value={issueDate}
                onChange={(event) => setIssueDate(event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-create-deal">
                {t("invoices.create.dealId")}
              </Label>
              <Input
                id="dian-create-deal"
                value={dealId}
                placeholder={t("invoices.create.optionalPlaceholder")}
                onChange={(event) => setDealId(event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dian-create-conversation">
                {t("invoices.create.conversationId")}
              </Label>
              <Input
                id="dian-create-conversation"
                value={conversationId}
                placeholder={t("invoices.create.optionalPlaceholder")}
                onChange={(event) => setConversationId(event.target.value)}
              />
            </div>
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="dian-create-notes">
                {t("invoices.create.notes")}
              </Label>
              <Input
                id="dian-create-notes"
                value={notes}
                maxLength={1000}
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
            disabled={saving}
          />
        </div>

        <DialogFooter className="bg-popover/50">
          <Button variant="outline" onClick={onClose} disabled={saving}>
            {t("invoices.create.cancel")}
          </Button>
          <Button
            onClick={() => void handleSaveDraft()}
            disabled={saving || !contact}
          >
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Plus className="h-3.5 w-3.5" />
            )}
            {saving
              ? t("invoices.create.saving")
              : t("invoices.create.saveDraft")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function InvoicesView() {
  const t = useTranslations("Dian");
  const router = useRouter();
  const { accountRole, profileLoading } = useAuth();
  const canWrite =
    !profileLoading && accountRole ? hasMinRole(accountRole, "agent") : false;
  const isAdmin =
    !profileLoading && accountRole ? hasMinRole(accountRole, "admin") : false;

  const [invoices, setInvoices] = useState<DianInvoiceRow[]>([]);
  const [contactNames, setContactNames] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [offset, setOffset] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | null>(null);

  const [statusFilter, setStatusFilter] = useState<DianInvoiceStatus | "">("");
  const [typeFilter, setTypeFilter] = useState<DianDocumentType | "">("");
  const [fromFilter, setFromFilter] = useState("");
  const [toFilter, setToFilter] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [createOpen, setCreateOpen] = useState(false);

  const requestSeq = useRef(0);

  const loadInvoices = useCallback(
    async (silent: boolean) => {
      const seq = ++requestSeq.current;
      if (!silent) setLoading(true);
      try {
        const page = await listDianInvoices({
          status: statusFilter || undefined,
          documentType: typeFilter || undefined,
          from: fromFilter || undefined,
          to: toFilter || undefined,
          q: searchQuery || undefined,
          limit: PAGE_LIMIT,
          offset,
        });
        if (seq !== requestSeq.current) return;
        setInvoices(page.invoices);
        setNextOffset(page.next_offset);
        setLoadError(false);
      } catch {
        if (seq !== requestSeq.current) return;
        setLoadError(true);
        if (!silent) setInvoices([]);
      } finally {
        if (seq === requestSeq.current) setLoading(false);
      }
    },
    [statusFilter, typeFilter, fromFilter, toFilter, searchQuery, offset],
  );

  useEffect(() => {
    void loadInvoices(false);
    return () => {
      requestSeq.current += 1;
    };
  }, [loadInvoices]);

  useEffect(() => {
    const ids = Array.from(
      new Set(
        invoices
          .map((invoice) => invoice.contact_id)
          .filter((id): id is string => typeof id === "string" && id !== ""),
      ),
    );
    if (ids.length === 0) return;
    let cancelled = false;
    (async () => {
      try {
        const supabase = createClient();
        const { data, error } = await supabase
          .from("contacts")
          .select("id, name, phone")
          .in("id", ids);
        if (cancelled || error) return;
        const names: Record<string, string> = {};
        for (const row of (data ?? []) as Array<{
          id: string;
          name: string | null;
          phone: string | null;
        }>) {
          names[row.id] =
            row.name?.trim() || row.phone?.trim() || row.id.slice(0, 8);
        }
        if (!cancelled) setContactNames(names);
      } catch {
        // Names are cosmetic; keep short ids on failure.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [invoices]);

  const pending = hasPendingDianInvoices(invoices);
  useEffect(() => {
    if (!pending) return;
    const tick = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState !== "visible"
      ) {
        return;
      }
      void loadInvoices(true);
    };
    const interval = window.setInterval(tick, DIAN_POLL_INTERVAL_MS);
    const onVisibility = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "visible"
      ) {
        void loadInvoices(true);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [pending, loadInvoices]);

  function resetPage() {
    setOffset(0);
  }

  function clearFilters() {
    setStatusFilter("");
    setTypeFilter("");
    setFromFilter("");
    setToFilter("");
    setSearchInput("");
    setSearchQuery("");
    setOffset(0);
  }

  const hasActiveFilters =
    statusFilter !== "" ||
    typeFilter !== "" ||
    fromFilter !== "" ||
    toFilter !== "" ||
    searchQuery !== "";

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <ReceiptText className="h-6 w-6 text-primary" />
            <h1 className="text-2xl font-bold tracking-tight text-foreground">
              {t("invoices.title")}
            </h1>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("invoices.subtitle")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isAdmin ? (
            <Link
              href="/settings/dian"
              className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
            >
              <Settings className="h-3.5 w-3.5" />
              {t("invoices.settingsLink")}
            </Link>
          ) : null}
          {canWrite ? (
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <Plus className="h-3.5 w-3.5" />
              {t("invoices.newInvoice")}
            </Button>
          ) : null}
        </div>
      </div>

      {!profileLoading && accountRole && !canWrite ? (
        <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {t("invoices.readOnly")}
        </p>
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
                htmlFor="dian-filter-search"
                className="block text-xs text-muted-foreground"
              >
                {t("invoices.filters.search")}
              </label>
              <Input
                id="dian-filter-search"
                value={searchInput}
                onChange={(event) => setSearchInput(event.target.value)}
                placeholder={t("invoices.filters.searchPlaceholder")}
              />
            </div>
            <Button type="submit" size="sm" variant="outline">
              {t("invoices.filters.apply")}
            </Button>
          </form>
          <div className="space-y-1">
            <label
              htmlFor="dian-filter-status"
              className="block text-xs text-muted-foreground"
            >
              {t("invoices.filters.status")}
            </label>
            <select
              id="dian-filter-status"
              value={statusFilter}
              onChange={(event) => {
                setStatusFilter(event.target.value as DianInvoiceStatus | "");
                resetPage();
              }}
              className={cn(dianSelectClass, "h-8 w-36")}
            >
              <option value="">{t("invoices.filters.all")}</option>
              {DIAN_INVOICE_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {t(`invoiceStatus.${status}`)}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <label
              htmlFor="dian-filter-type"
              className="block text-xs text-muted-foreground"
            >
              {t("invoices.filters.type")}
            </label>
            <select
              id="dian-filter-type"
              value={typeFilter}
              onChange={(event) => {
                setTypeFilter(event.target.value as DianDocumentType | "");
                resetPage();
              }}
              className={cn(dianSelectClass, "h-8 w-36")}
            >
              <option value="">{t("invoices.filters.all")}</option>
              <option value="invoice">{t("documentTypes.invoice")}</option>
              <option value="credit_note">{t("documentTypes.credit_note")}</option>
            </select>
          </div>
          <div className="space-y-1">
            <label
              htmlFor="dian-filter-from"
              className="block text-xs text-muted-foreground"
            >
              {t("invoices.filters.from")}
            </label>
            <Input
              id="dian-filter-from"
              type="date"
              value={fromFilter}
              onChange={(event) => {
                setFromFilter(event.target.value);
                resetPage();
              }}
              className="h-8 w-36"
            />
          </div>
          <div className="space-y-1">
            <label
              htmlFor="dian-filter-to"
              className="block text-xs text-muted-foreground"
            >
              {t("invoices.filters.to")}
            </label>
            <Input
              id="dian-filter-to"
              type="date"
              value={toFilter}
              onChange={(event) => {
                setToFilter(event.target.value);
                resetPage();
              }}
              className="h-8 w-36"
            />
          </div>
          <Button type="button" size="sm" variant="ghost" onClick={clearFilters}>
            {t("invoices.filters.clear")}
          </Button>
        </div>

        {loadError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
          >
            <span>{t("invoices.loadError")}</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void loadInvoices(false)}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {t("invoices.retryLoad")}
            </Button>
          </div>
        ) : loading ? (
          <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t("invoices.loading")}
          </div>
        ) : invoices.length === 0 ? (
          <div className="flex flex-col items-center rounded-xl border border-dashed border-border px-4 py-10 text-center">
            <FileText className="h-8 w-8 text-muted-foreground" />
            <p className="mt-2 text-sm font-medium text-foreground">
              {hasActiveFilters
                ? t("invoices.emptyFilteredTitle")
                : t("invoices.emptyTitle")}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {hasActiveFilters
                ? t("invoices.emptyFilteredDescription")
                : t("invoices.emptyDescription")}
            </p>
            {hasActiveFilters ? (
              <Button
                size="sm"
                variant="outline"
                className="mt-3"
                onClick={clearFilters}
              >
                {t("invoices.filters.clear")}
              </Button>
            ) : canWrite ? (
              <Button
                size="sm"
                className="mt-3"
                onClick={() => setCreateOpen(true)}
              >
                <Plus className="h-3.5 w-3.5" />
                {t("invoices.newInvoice")}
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
                {t("invoices.polling")}
              </p>
            ) : null}
            <div className="rounded-lg border border-border">
              <InvoicesTable invoices={invoices} contactNames={contactNames} />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                {t("invoices.pageInfo", {
                  from: offset + 1,
                  to: offset + invoices.length,
                })}
              </span>
              <div className="flex items-center gap-1">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={offset === 0}
                  onClick={() => setOffset(Math.max(0, offset - PAGE_LIMIT))}
                >
                  {t("invoices.prev")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={nextOffset === null}
                  onClick={() => {
                    if (nextOffset !== null) setOffset(nextOffset);
                  }}
                >
                  {t("invoices.next")}
                </Button>
              </div>
            </div>
          </>
        )}
      </section>

      {createOpen ? (
        <NewInvoiceDialog
          onClose={() => setCreateOpen(false)}
          onCreated={(invoice) => {
            setCreateOpen(false);
            router.push(`/facturacion/${invoice.id}`);
          }}
        />
      ) : null}
    </div>
  );
}
