"use client";

import { useLocale, useTranslations } from "next-intl";
import { format } from "date-fns";

import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { getDateLocale } from "@/i18n/date-locale";
import { formatCurrency } from "@/lib/currency";
import type { InvoicePayload, InvoiceStatus } from "./types";

// ============================================================
// Historial de facturas DE LA SUSCRIPCIÓN partrio (no la factura
// DIAN del cliente final — esa es M2, Fase 2). Montos en COP con
// el formateador canónico del repo.
// ============================================================

const STATUS_CLASS: Record<InvoiceStatus, string> = {
  open: "bg-amber-500/10 text-amber-700 dark:text-amber-500",
  paid: "bg-emerald-800/10 text-emerald-800 dark:text-emerald-500",
  failed: "bg-red-500/10 text-red-600 dark:text-red-400",
  void: "bg-muted text-muted-foreground",
};

export function BillingInvoicesTable({
  invoices,
}: {
  invoices: InvoicePayload[];
}) {
  const t = useTranslations("Billing");
  const dateLocale = getDateLocale(useLocale());

  const fmtDate = (iso: string) =>
    format(new Date(iso), "d MMM yyyy", { locale: dateLocale });

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("settings.invoicesTitle")}</CardTitle>
      </CardHeader>
      <CardContent>
        {invoices.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t("settings.invoicesEmpty")}
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("settings.colNumber")}</TableHead>
                <TableHead className="text-right">
                  {t("settings.colAmount")}
                </TableHead>
                <TableHead>{t("settings.colStatus")}</TableHead>
                <TableHead>{t("settings.colDue")}</TableHead>
                <TableHead>{t("settings.colPaid")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {invoices.map((inv) => (
                <TableRow key={inv.id}>
                  <TableCell className="font-mono text-xs">
                    {inv.number ?? "—"}
                  </TableCell>
                  <TableCell className="text-right">
                    {formatCurrency(inv.amount_cop, "COP")}
                  </TableCell>
                  <TableCell>
                    <span
                      className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_CLASS[inv.status] ?? STATUS_CLASS.void}`}
                    >
                      {t(`invoiceStatus.${inv.status}`)}
                    </span>
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {fmtDate(inv.due_date)}
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {inv.paid_at ? fmtDate(inv.paid_at) : "—"}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
