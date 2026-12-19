'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { useLocale, useTranslations } from 'next-intl';
import { BarChart3, Bot, Gauge, PencilLine, Sparkles } from 'lucide-react';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';
import { Button } from '@/components/ui/button';
import { getDateLocale } from '@/i18n/date-locale';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/dashboard/skeleton';
import { BarChart } from '@/components/tremor/bar-chart';
import { formatCompactNumber } from '@/lib/currency';
import { format, parseISO } from 'date-fns';

export interface AiAddonPackRemaining {
  purchase_id: string;
  pack_id: string;
  quantity: number;
  remaining: number;
  expires_at: string;
}

export interface AiQuotaInfo {
  period: string;
  plan_id: string | null;
  plan_name: string | null;
  enforcement_enabled: boolean;
  fair_use: boolean;
  renewal_period?: string;
  plan_max_per_conversation?: number | null;
  max_per_conversation_override?: number | null;
  can_override_max_per_conversation?: boolean;
  limits: {
    ai_messages_mo: number | null;
    ai_conversations_mo: number | null;
    ai_max_per_conversation: number | null;
  };
  usage: {
    ai_messages: number;
    ai_conversations: number;
    per_conversation: {
      conversation_id: string;
      replies: number;
      limit: number | null;
      remaining: number | null;
    } | null;
  };
  remaining: {
    ai_messages: number | null;
    ai_conversations: number | null;
  };
  addons?: {
    ai_conversations_remaining: number;
    active_packs: AiAddonPackRemaining[];
  };
  status: {
    messages_exhausted: boolean;
    conversations_exhausted: boolean;
    exhausted: boolean;
  };
}

export interface UsageTotals {
  calls: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost_usd: number;
  cost_cop: number;
  fallback_calls: number;
}

export interface UsageByModelRow {
  model: string;
  provider: string;
  provider_used: string | null;
  calls: number;
  tokens: number;
  cost_usd: number;
  cost_cop: number;
  fallback_calls: number;
}

interface UsageResponse {
  window_days: number;
  truncated: boolean;
  quota?: AiQuotaInfo | null;
  totals: UsageTotals;
  by_mode: {
    auto_reply: { calls: number; tokens: number };
    draft: { calls: number; tokens: number };
    template_prefill?: { calls: number; tokens: number };
  };
  by_model: UsageByModelRow[];
  daily: { date: string; tokens: number; calls: number }[];
}

function formatCostUsd(value: number, locale: string): string {
  const safe = Number.isFinite(value) ? value : 0;
  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: safe > 0 && safe < 0.01 ? 6 : 4,
    }).format(safe);
  } catch {
    return `USD ${safe.toFixed(4)}`;
  }
}

function formatCostCop(value: number, locale: string): string {
  const safe = Number.isFinite(value) ? value : 0;
  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: 'COP',
      minimumFractionDigits: 0,
      maximumFractionDigits: safe > 0 && safe < 100 ? 2 : 0,
    }).format(safe);
  } catch {
    return `COP ${safe.toFixed(2)}`;
  }
}

/**
 * Estimated cost + fallback summary for the selected usage window.
 * Hidden for legacy accounts with no cost/fallback data. Exported for
 * static render tests.
 */
export function UsageCostSummary({ totals }: { totals: UsageTotals }) {
  const t = useTranslations('Agents.usage');
  const locale = useLocale();
  const costUsd = Number(totals.cost_usd) || 0;
  const costCop = Number(totals.cost_cop) || 0;
  const fallbackCalls = totals.fallback_calls ?? 0;
  const hasCost = costUsd > 0 || costCop > 0;
  if (!hasCost && fallbackCalls <= 0) return null;

  return (
    <div className="rounded-md border border-border p-3">
      {hasCost && (
        <>
          <p className="text-xs text-muted-foreground">{t('estimatedCost')}</p>
          <p className="mt-1 text-lg font-semibold tabular-nums text-foreground">
            {formatCostCop(costCop, locale)} · {formatCostUsd(costUsd, locale)}
          </p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {t('estimatedCostHint')}
          </p>
        </>
      )}
      {fallbackCalls > 0 && (
        <p className="mt-1 text-xs text-muted-foreground">
          {t('fallbackCalls', { count: fallbackCalls })}
        </p>
      )}
    </div>
  );
}

const WINDOWS = [7, 30, 90] as const;

/**
 * Token-spend dashboard for platform/BYOK AI usage. Admin-only (spend is
 * billing-class), mirroring the `ai_usage_log` SELECT policy and the
 * `GET /api/ai/usage` route. Renders nothing for non-admins.
 */
export function AiUsageCard() {
  const t = useTranslations('Agents.usage');
  const locale = useLocale();
  const { accountId, accountRole, profileLoading } = useAuth();
  const canView = accountRole ? canEditSettings(accountRole) : false;

  const [days, setDays] = useState<number>(30);
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<UsageResponse | null>(null);
  const loadedRef = useRef<string | null>(null);

  const fetchUsage = useCallback(async (windowDays: number) => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        days: String(windowDays),
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      const res = await fetch(`/api/ai/usage?${params}`, {
        cache: 'no-store',
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        toast.error(json?.error ?? t('loadFailed'));
        setData(null);
        return;
      }
      setData(json as UsageResponse);
    } catch {
      toast.error(t('loadFailed'));
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!canView || !accountId) return;
    // Refetch on account switch or window change.
    const key = `${accountId}:${days}`;
    if (loadedRef.current === key) return;
    loadedRef.current = key;
    void fetchUsage(days);
  }, [canView, accountId, days, fetchUsage]);

  if (profileLoading || !canView) return null;

  // The category label doubles as the data key so the chart tooltip
  // shows the translated series name.
  const tokensLabel = t('tokens');
  const chartData =
    data?.daily.map((d) => ({
      day: parseISO(d.date).toLocaleDateString(locale, { month: 'short', day: 'numeric' }),
      [tokensLabel]: d.tokens,
    })) ?? [];
  const hasSpend = (data?.totals.total_tokens ?? 0) > 0;

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <BarChart3 className="h-4 w-4 text-primary" /> {t('title')}
            </CardTitle>
            <CardDescription>
              {t('description')}
            </CardDescription>
          </div>
          <Select
            value={String(days)}
            onValueChange={(v) => setDays(Number(v))}
          >
            <SelectTrigger className="w-32 flex-shrink-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {WINDOWS.map((w) => (
                <SelectItem key={w} value={String(w)}>
                  {t('window', { days: w })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        {loading || !data ? (
          <Skeleton className="h-[220px] w-full" />
        ) : (
          <AiQuotaPanel quota={data.quota ?? null} canBuyPacks={canView} />
        )}
        {loading || !data ? null : !hasSpend ? (
          <div className="flex flex-col items-center justify-center gap-2 py-10 text-center text-sm text-muted-foreground">
            <BarChart3 className="h-8 w-8 opacity-40" />
            <p>{t('empty', { days: data.window_days })}</p>
            <p className="text-xs">
              {t('emptyHint')}
            </p>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
              <Stat label={t('totalTokens')} value={formatCompactNumber(data.totals.total_tokens)} />
              <Stat label={t('llmCalls')} value={String(data.totals.calls)} />
              <Stat
                label={t('autoReply')}
                value={formatCompactNumber(data.by_mode.auto_reply.tokens)}
                icon={Bot}
              />
              <Stat
                label={t('drafts')}
                value={formatCompactNumber(data.by_mode.draft.tokens)}
                icon={PencilLine}
              />
              <Stat
                label={t('templatePrefill')}
                value={formatCompactNumber(
                  data.by_mode.template_prefill?.tokens ?? 0,
                )}
                icon={Sparkles}
              />
            </div>

            <UsageCostSummary totals={data.totals} />

            <div>
              <p className="mb-2 text-xs font-medium text-muted-foreground">
                {t('tokensPerDay')}
              </p>
              <BarChart
                data={chartData}
                index="day"
                categories={[tokensLabel]}
                colors={['violet']}
                valueFormatter={(v) => formatCompactNumber(v)}
                showLegend={false}
                yAxisWidth={48}
                className="h-[200px]"
              />
            </div>

            {data.by_model.length > 0 && (
              <div>
                <p className="mb-2 text-xs font-medium text-muted-foreground">
                  {t('byModel')}
                </p>
                <ul className="divide-y divide-border rounded-md border border-border">
                  {data.by_model.map((m) => {
                    const modelCostUsd = Number(m.cost_usd) || 0;
                    const modelCostCop = Number(m.cost_cop) || 0;
                    const hasModelCost = modelCostUsd > 0 || modelCostCop > 0;
                    return (
                      <li
                        key={`${m.provider}:${m.model}:${m.provider_used ?? ''}`}
                        className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
                      >
                        <span className="min-w-0 truncate">
                          <span className="text-foreground">{m.model}</span>{' '}
                          <span className="text-xs text-muted-foreground">
                            ({m.provider_used ?? m.provider})
                          </span>
                        </span>
                        <span className="flex flex-shrink-0 flex-col items-end gap-0.5 text-right tabular-nums text-muted-foreground">
                          <span>
                            {t('modelCalls', {
                              tokens: formatCompactNumber(m.tokens),
                              count: m.calls,
                            })}
                          </span>
                          {hasModelCost && (
                            <span className="text-[11px]">
                              {t('modelCost', {
                                costCop: formatCostCop(modelCostCop, locale),
                                costUsd: formatCostUsd(modelCostUsd, locale),
                              })}
                            </span>
                          )}
                          {(m.fallback_calls ?? 0) > 0 && (
                            <span className="text-[11px]">
                              {t('fallbackCalls', { count: m.fallback_calls })}
                            </span>
                          )}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            {data.truncated && (
              <p className="text-xs text-muted-foreground">
                {t('partialWindow')}
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function Stat({
  label,
  value,
  icon: Icon,
}: {
  label: string;
  value: string;
  icon?: typeof Bot;
}) {
  return (
    <div className="rounded-md border border-border p-3">
      <p className="flex items-center gap-1 text-xs text-muted-foreground">
        {Icon && <Icon className="h-3 w-3" />}
        {label}
      </p>
      <p className="mt-1 text-lg font-semibold tabular-nums text-foreground">
        {value}
      </p>
    </div>
  );
}

/**
 * Plan quota summary: bot replies and conversations with AI this
 * month vs the tier limits. Business renders as unlimited fair use
 * (its internal 10k message cap is not advertised as a hard limit).
 * Exportado para tests de render estático.
 */
export function AiQuotaPanel({
  quota,
  canBuyPacks = false,
}: {
  quota: AiQuotaInfo | null;
  canBuyPacks?: boolean;
}) {
  const t = useTranslations('Agents.usage');
  const locale = useLocale();
  const dateLocale = getDateLocale(locale);
  if (!quota) return null;

  const messagesLimit = quota.fair_use ? null : quota.limits.ai_messages_mo;
  const conversationsLimit = quota.limits.ai_conversations_mo;
  const perConversationLimit = quota.limits.ai_max_per_conversation;
  const messagesUsed = quota.usage.ai_messages;
  const conversationsUsed = quota.usage.ai_conversations;
  const addons = quota.addons ?? {
    ai_conversations_remaining: 0,
    active_packs: [],
  };
  // Combined bar: plan limit + remaining pack units (used already
  // includes plan + pack conversations from the snapshot).
  const combinedConversationsLimit =
    conversationsLimit === null
      ? null
      : conversationsUsed + (quota.remaining.ai_conversations ?? 0);
  // Starter/Pro have no separate monthly reply cap (derived from
  // conversations × per-conversation cap). Never render "Unlimited"
  // for them; show the bot replies used plus the per-conversation cap.
  const derivedReplyCap =
    !quota.fair_use && messagesLimit === null;

  return (
    <div className="space-y-3 rounded-md border border-border p-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <Gauge className="h-4 w-4 text-primary" /> {t('quotaTitle')}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t('quotaDescription')}
          </p>
        </div>
        {quota.status.exhausted && (
          <span className="rounded-full bg-destructive/10 px-2 py-0.5 text-[11px] font-medium text-destructive">
            {t('exhausted')}
          </span>
        )}
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        {derivedReplyCap ? (
          <div className="rounded-md border border-border/70 p-2.5">
            <p className="text-xs text-muted-foreground">{t('botReplies')}</p>
            <p className="mt-1 text-base font-semibold tabular-nums text-foreground">
              {t('botRepliesUsed', { used: messagesUsed })}
            </p>
            {perConversationLimit !== null && (
              <p className="mt-1 text-[11px] text-muted-foreground">
                {t('repliesPerConversation', {
                  limit: perConversationLimit,
                })}
              </p>
            )}
          </div>
        ) : (
          <QuotaMeter
            label={t('botReplies')}
            used={messagesUsed}
            limit={messagesLimit}
            unlimitedLabel={
              quota.fair_use ? t('fairUse') : t('unlimited')
            }
            fairUse={quota.fair_use}
            fairUseNote={t('fairUseNote')}
            usedLabel={t('usedCount', { used: messagesUsed })}
          />
        )}
        <QuotaMeter
          label={t('aiConversations')}
          used={conversationsUsed}
          limit={combinedConversationsLimit}
          unlimitedLabel={t('unlimited')}
          usedLabel={t('usedCount', { used: conversationsUsed })}
        />
      </div>

      {addons.active_packs.length > 0 && (
        <div className="rounded-md border border-border/70 p-2.5">
          <p className="text-xs font-medium text-foreground">
            {t('packConversations', {
              remaining: addons.ai_conversations_remaining,
            })}
          </p>
          <ul className="mt-1 space-y-0.5">
            {addons.active_packs.map((pack) => (
              <li
                key={pack.purchase_id}
                className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground"
              >
                <span>
                  {t('packRemaining', {
                    remaining: pack.remaining,
                    quantity: pack.quantity,
                  })}
                </span>
                <span>
                  {t('packsExpire', {
                    date: format(new Date(pack.expires_at), 'd MMM yyyy', {
                      locale: dateLocale,
                    }),
                  })}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {!derivedReplyCap && perConversationLimit !== null && (
        <p className="text-xs text-muted-foreground">
          <span className="font-medium text-foreground">
            {t('perConversation')}:
          </span>{' '}
          {t('perConversationLimit', { limit: perConversationLimit })}
        </p>
      )}

      {quota.status.conversations_exhausted && canBuyPacks && !quota.fair_use && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-600/30 bg-amber-500/10 p-2.5">
          <p className="text-xs font-medium text-foreground">
            {t('quotaExhaustedCta')}
          </p>
          <Link href="/settings/billing#addons">
            <Button size="sm">{t('buyPackCta')}</Button>
          </Link>
        </div>
      )}

      <p className="text-xs text-muted-foreground">{t('renewalNote')}</p>
    </div>
  );
}

function QuotaMeter({
  label,
  used,
  limit,
  unlimitedLabel,
  usedLabel,
  fairUse = false,
  fairUseNote,
}: {
  label: string;
  used: number;
  limit: number | null;
  unlimitedLabel: string;
  usedLabel: string;
  fairUse?: boolean;
  fairUseNote?: string;
}) {
  const t = useTranslations('Agents.usage');
  const pct =
    limit !== null && limit > 0
      ? Math.min(100, Math.round((used / limit) * 100))
      : 0;
  return (
    <div className="rounded-md border border-border/70 p-2.5">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-base font-semibold tabular-nums text-foreground">
        {limit !== null
          ? t('usedOf', { used, limit })
          : unlimitedLabel}
      </p>
      {limit === null && (
        <>
          {fairUse && fairUseNote && (
            <p className="mt-0.5 text-xs text-muted-foreground">
              {fairUseNote}
            </p>
          )}
          <p className="mt-1 text-[11px] text-muted-foreground">{usedLabel}</p>
        </>
      )}
      {limit !== null && (
        <>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary"
              style={{ width: `${pct}%` }}
            />
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">{usedLabel}</p>
        </>
      )}
    </div>
  );
}
