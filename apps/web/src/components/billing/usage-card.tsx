"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { CONVERSATION_QUOTA_UPGRADE_PATH } from "@/lib/billing/conversation-quota-shared";
import { BILLING_METRICS, type BillingMetric } from "@/lib/billing/types";
import type { UsagePayload } from "./types";

// ============================================================
// Uso del mes: las 5 métricas del enum (061) cero-llenadas, para
// que las cuotas sin movimiento igual se vean. Solo `conversations`
// tiene límite duro en Fase 1 (max_conversations_mo del plan); el
// resto se muestra sin barra hasta que exista cuota (E3B/E4).
// `conversations` = conversaciones del mes UTC con ≥1 inbound de
// cliente no-reacción (migración 093). Al alcanzar el límite se
// muestra aviso explícito y barra destructiva; planes ilimitados
// (límite NULL) no muestran barra ni aviso.
// ============================================================

export function BillingUsageCard({ usage }: { usage: UsagePayload }) {
  const t = useTranslations("Billing");

  const usedBy = new Map<BillingMetric, number>(
    usage.counters.map((c) => [c.metric, c.used]),
  );
  const total = usage.counters.reduce((acc, c) => acc + c.used, 0);
  const convLimit = usage.limits.max_conversations_mo;
  const convUsed = usedBy.get("conversations") ?? 0;
  const convExhausted = convLimit != null && convUsed >= convLimit;
  const broadcastsLimit = usage.limits.max_broadcasts_mo ?? null;
  const broadcastsUsed = usedBy.get("broadcasts") ?? 0;
  const broadcastsExhausted =
    broadcastsLimit != null && broadcastsUsed >= broadcastsLimit;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("settings.usageTitle")}</CardTitle>
        <CardDescription>{usage.period}</CardDescription>
        {usage.billing_interval ? (
          <p className="text-xs text-muted-foreground">
            {t("settings.usageBillingInterval", {
              interval: t(
                usage.billing_interval === "yearly"
                  ? "settings.intervalYearly"
                  : "settings.intervalMonthly",
              ),
            })}
          </p>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        {total === 0 ? (
          <p className="text-muted-foreground">{t("settings.usageEmpty")}</p>
        ) : null}
        {BILLING_METRICS.map((metric) => {
          const used = usedBy.get(metric) ?? 0;
          const isConversations = metric === "conversations";
          const isBroadcasts = metric === "broadcasts";
          const limit = isConversations
            ? convLimit
            : isBroadcasts
              ? broadcastsLimit
              : null;
          const exhausted = isConversations
            ? convExhausted
            : isBroadcasts
              ? broadcastsExhausted
              : false;
          const pct =
            limit != null && limit > 0
              ? Math.min(100, Math.round((used / limit) * 100))
              : null;
          return (
            <div key={metric} className="flex flex-col gap-1">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-muted-foreground">
                  {t(`metricNames.${metric}`)}
                </span>
                <span className="font-medium text-foreground">
                  {used}
                  {limit != null ? (
                    <span className="text-muted-foreground">
                      {" "}
                      {t("settings.ofLimit", { max: limit })}
                    </span>
                  ) : null}
                </span>
              </div>
              {pct != null ? (
                <div
                  className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                  role="progressbar"
                  aria-valuenow={pct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={
                      exhausted
                        ? "h-full rounded-full bg-destructive"
                        : "h-full rounded-full bg-primary"
                    }
                    style={{ width: `${pct}%` }}
                  />
                </div>
              ) : null}
              {isConversations ? (
                <p className="text-xs text-muted-foreground">
                  {t("settings.conversationQuotaWindowNote")}
                </p>
              ) : null}
              {exhausted ? (
                <div className="flex flex-col gap-1">
                  <p role="status" className="text-xs text-destructive">
                    {isBroadcasts
                      ? t("settings.broadcastQuotaReached")
                      : t("settings.conversationQuotaReached")}
                  </p>
                  <Link
                    href={`${CONVERSATION_QUOTA_UPGRADE_PATH}#plans`}
                    className="text-xs font-medium text-primary underline underline-offset-2 hover:text-primary/80"
                  >
                    {t("settings.conversationQuotaCta")}
                  </Link>
                </div>
              ) : null}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
