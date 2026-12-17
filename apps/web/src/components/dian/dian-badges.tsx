"use client";

import { useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import type {
  DianConfigStatus,
  DianEnvironment,
  DianInvoiceStatus,
} from "@/lib/dian/client";
import { cn } from "@/lib/utils";

const CONFIG_STATUS_CLASSES: Record<DianConfigStatus, string> = {
  draft: "border-border bg-muted text-muted-foreground",
  validated:
    "border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300",
  ready:
    "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  suspended: "border-destructive/40 bg-destructive/10 text-destructive",
};

const INVOICE_STATUS_CLASSES: Record<DianInvoiceStatus, string> = {
  draft: "border-border bg-muted text-muted-foreground",
  queued: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  submitted:
    "border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300",
  accepted:
    "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  rejected: "border-destructive/40 bg-destructive/10 text-destructive",
  cancelled: "border-border bg-muted text-muted-foreground",
  failed: "border-destructive/40 bg-destructive/10 text-destructive",
};

const ENV_CLASSES: Record<DianEnvironment, string> = {
  test: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  prod: "border-primary/30 bg-primary/10 text-primary",
};

export function DianConfigStatusBadge({
  status,
}: {
  status: DianConfigStatus;
}) {
  const t = useTranslations("Dian");
  return (
    <Badge variant="outline" className={CONFIG_STATUS_CLASSES[status]}>
      {t(`configStatus.${status}`)}
    </Badge>
  );
}

export function DianInvoiceStatusBadge({
  status,
}: {
  status: DianInvoiceStatus;
}) {
  const t = useTranslations("Dian");
  return (
    <Badge variant="outline" className={INVOICE_STATUS_CLASSES[status]}>
      {status === "queued" || status === "submitted" ? (
        <Loader2 className="h-3 w-3 animate-spin" />
      ) : null}
      {t(`invoiceStatus.${status}`)}
    </Badge>
  );
}

export function DianEnvironmentBadge({
  environment,
  className,
}: {
  environment: DianEnvironment;
  className?: string;
}) {
  const t = useTranslations("Dian");
  return (
    <Badge
      variant="outline"
      className={cn(ENV_CLASSES[environment], className)}
    >
      {t(`environments.${environment}`)}
    </Badge>
  );
}

export const dianSelectClass =
  "h-9 w-full rounded-lg border border-input bg-background px-2.5 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30";
