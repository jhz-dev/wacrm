"use client";

// ============================================================
// Onboarding "WhatsApp templates" step.
//
// The container loads GET /api/whatsapp/templates/catalog for the
// current UI locale and POST /api/onboarding/templates/suggest for
// personalized AI suggestions grounded in the business info captured in
// the previous step. The admin selects suggested/general templates and
// submits them sequentially via POST /api/whatsapp/templates/catalog/submit.
// The pure TemplatesStepBody is exported separately so it can be
// tested with renderToStaticMarkup (no jsdom).
// ============================================================

import { useEffect, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { Check, LayoutTemplate, Loader2, Sparkles } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { completeTemplatesStep } from "@/lib/onboarding/wizard";
import type { TemplateSampleValues } from "@/types";
import {
  MAX_TEMPLATE_CATALOG_SELECTION,
  renderTemplatePreview,
  validateCatalogSelection,
  type TemplateCatalogResponse,
  type TemplateSubmissionResult,
  type TemplateSuggestionItem,
} from "@/lib/whatsapp/template-catalog";

export interface TemplatesStepBodyProps {
  catalog: TemplateCatalogResponse | null;
  loading?: boolean;
  loadError?: string | null;
  forbidden?: boolean;
  whatsappConnected: boolean;
  selected: string[];
  suggestions?: TemplateSuggestionItem[];
  aiLoading?: boolean;
  aiFallback?: boolean;
  submitting?: boolean;
  results?: TemplateSubmissionResult[] | null;
  submitError?: string | null;
  marking?: boolean;
  markError?: string | null;
  onToggle: (slug: string) => void;
  onSubmit: () => void;
  onComplete: () => void;
  onSkip: () => void;
  onRetry: () => void;
}

export function TemplatesStepBody({
  catalog,
  loading = false,
  loadError = null,
  forbidden = false,
  whatsappConnected,
  selected,
  suggestions = [],
  aiLoading = false,
  aiFallback = false,
  submitting = false,
  results = null,
  submitError = null,
  marking = false,
  markError = null,
  onToggle,
  onSubmit,
  onComplete,
  onSkip,
  onRetry,
}: TemplatesStepBodyProps) {
  const t = useTranslations("Onboarding.templates");
  const canSubmit = Boolean(catalog?.can_submit) && !forbidden;
  const needsAdmin = forbidden || (catalog !== null && !catalog.can_submit);
  const submitDisabled =
    selected.length === 0 ||
    !canSubmit ||
    !whatsappConnected ||
    submitting ||
    marking ||
    loading ||
    !catalog;
  const succeeded = new Set(
    (results ?? []).filter((result) => result.ok).map((result) => result.slug),
  );

  const itemLabel = (slug: string) =>
    t.has(`items.${slug}.title`) ? t(`items.${slug}.title`) : slug;
  const itemDescription = (slug: string) =>
    t.has(`items.${slug}.description`) ? t(`items.${slug}.description`) : null;
  const categoryLabel = (category: string) =>
    t.has(`categories.${category}`) ? t(`categories.${category}`) : category;
  const statusLabel = (status: string | null) => {
    const key = status ?? "DRAFT";
    return t.has(`statuses.${key}`) ? t(`statuses.${key}`) : key;
  };
  const resultLabel = (slug: string) => {
    if (catalog?.templates.some((item) => item.slug === slug)) {
      return itemLabel(slug);
    }
    const suggestion = suggestions.find((item) => item.slug === slug);
    if (suggestion) return suggestion.title;
    return slug;
  };

  const hasContent =
    !forbidden &&
    ((catalog !== null && catalog.templates.length > 0) ||
      suggestions.length > 0);

  return (
    <div className="space-y-4">
      {loadError ? (
        <div className="flex flex-col items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3">
          <p role="alert" className="text-sm text-destructive">
            {loadError}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            {t("retry")}
          </Button>
        </div>
      ) : null}

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden />
          <span>{t("loading")}</span>
        </div>
      ) : null}

      {needsAdmin ? (
        <p
          role="status"
          className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
        >
          {t("needsAdmin")}
        </p>
      ) : null}

      {!whatsappConnected ? (
        <div className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
          <p role="status">{t("whatsappNotConnected")}</p>
          <Link
            href="/settings?tab=whatsapp"
            className="font-medium underline underline-offset-2"
          >
            {t("openWhatsappSettings")}
          </Link>
        </div>
      ) : null}

      {!forbidden && aiLoading ? (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-muted-foreground"
        >
          <Loader2 className="size-4 animate-spin text-primary" aria-hidden />
          <span>{t("aiLoading")}</span>
        </div>
      ) : null}

      {suggestions.length > 0 ? (
        <section className="space-y-3" aria-labelledby="ai-template-suggestions">
          <div>
            <h3
              id="ai-template-suggestions"
              className="flex items-center gap-1.5 text-sm font-medium text-foreground"
            >
              <Sparkles className="size-4 text-primary" aria-hidden />
              {t("aiTitle")}
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t("aiHint")}
            </p>
          </div>
          {suggestions.map((item) => {
            const done = succeeded.has(item.slug);
            return (
              <TemplateCard
                key={`suggestion-${item.slug}`}
                bodyText={item.body_text}
                sampleValues={item.sample_values}
                selected={!done && selected.includes(item.slug)}
                disabled={done || submitting || marking}
                existing={false}
                label={item.title}
                description={item.description}
                categoryLabel={categoryLabel(item.category)}
                statusLabel={done ? t("results.submitted") : null}
                previewLabel={t("previewLabel")}
                alreadyExistsLabel={t("alreadyExists")}
                onToggle={() => onToggle(item.slug)}
              />
            );
          })}
        </section>
      ) : null}

      {!forbidden && aiFallback && !aiLoading ? (
        <p role="status" className="text-xs text-muted-foreground">
          {t("aiFallback")}
        </p>
      ) : null}

      {catalog && catalog.templates.length > 0 ? (
        <section className="space-y-3">
          {suggestions.length > 0 ? (
            <h3 className="text-sm font-medium text-foreground">
              {t("generalTitle")}
            </h3>
          ) : null}
          {catalog.templates.map((item) => {
            const existing = Boolean(item.account_template);
            const done = !existing && succeeded.has(item.slug);
            return (
              <TemplateCard
                key={item.slug}
                bodyText={item.body_text}
                sampleValues={item.sample_values}
                selected={!existing && !done && selected.includes(item.slug)}
                disabled={existing || done || submitting || marking}
                existing={existing}
                label={itemLabel(item.slug)}
                description={itemDescription(item.slug)}
                categoryLabel={categoryLabel(item.category)}
                statusLabel={
                  existing
                    ? statusLabel(item.account_template?.status ?? null)
                    : done
                      ? t("results.submitted")
                      : null
                }
                previewLabel={t("previewLabel")}
                alreadyExistsLabel={t("alreadyExists")}
                onToggle={() => onToggle(item.slug)}
              />
            );
          })}
        </section>
      ) : null}

      {catalog &&
      catalog.templates.length === 0 &&
      suggestions.length === 0 &&
      !aiLoading ? (
        <p className="text-sm text-muted-foreground">{t("empty")}</p>
      ) : null}

      {hasContent ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{t("selectedCount", { count: selected.length })}</span>
            <span>
              {t("limitHint", { max: MAX_TEMPLATE_CATALOG_SELECTION })}
            </span>
          </div>

          {submitError ? (
            <p role="alert" className="text-sm text-destructive">
              {submitError}
            </p>
          ) : null}

          {results && results.length > 0 ? (
            <div className="space-y-2 rounded-md border border-border p-3">
              <h3 className="text-sm font-medium text-foreground">
                {t("resultsTitle")}
              </h3>
              <ul className="space-y-1.5">
                {results.map((result) => (
                  <li
                    key={result.slug}
                    className="flex flex-wrap items-start justify-between gap-2 text-xs"
                  >
                    <span className="font-medium text-foreground">
                      {resultLabel(result.slug)}
                    </span>
                    <span
                      className={cn(
                        result.ok ? "text-status-good" : "text-destructive",
                      )}
                    >
                      {t(`results.${result.status}`)}
                      {result.error ? `: ${result.error}` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              onClick={onSubmit}
              disabled={submitDisabled}
            >
              {submitting ? t("submitting") : t("submit")}
            </Button>
          </div>
        </>
      ) : null}

      {markError ? (
        <p role="alert" className="text-sm text-destructive">
          {markError}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onSkip}
          disabled={submitting || marking}
        >
          {t("skipStep")}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={onComplete}
          disabled={submitting || marking}
        >
          {marking ? t("continuing") : t("continue")}
        </Button>
      </div>
    </div>
  );
}

function TemplateCard({
  bodyText,
  sampleValues,
  selected,
  disabled,
  existing,
  label,
  description,
  categoryLabel,
  statusLabel,
  previewLabel,
  alreadyExistsLabel,
  onToggle,
}: {
  bodyText: string;
  sampleValues: TemplateSampleValues | null | undefined;
  selected: boolean;
  disabled: boolean;
  existing: boolean;
  label: string;
  description: string | null;
  categoryLabel: string;
  statusLabel: string | null;
  previewLabel: string;
  alreadyExistsLabel: string;
  onToggle: () => void;
}) {
  const preview = renderTemplatePreview(bodyText, sampleValues);

  return (
    <div
      className={cn(
        "rounded-xl border p-4 transition-colors",
        existing
          ? "border-border bg-muted/20 opacity-90"
          : selected
            ? "border-primary bg-primary/5"
            : "border-border hover:border-primary/40",
        disabled && !existing && "opacity-80",
      )}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-pressed={selected}
        disabled={disabled}
        className="flex w-full items-start gap-3 text-left disabled:cursor-not-allowed"
      >
        <span
          className={cn(
            "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border",
            selected
              ? "border-primary bg-primary text-primary-foreground"
              : "border-border",
          )}
          aria-hidden
        >
          {selected ? <Check className="size-3" /> : null}
        </span>
        <span className="min-w-0 flex-1 space-y-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
              <LayoutTemplate className="size-4 text-primary" aria-hidden />
              {label}
            </span>
            <span className="rounded-full border border-border px-2 py-0.5 text-[10px] text-muted-foreground">
              {categoryLabel}
            </span>
            {statusLabel ? (
              <span className="rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[10px] text-primary">
                {statusLabel}
              </span>
            ) : null}
          </span>
          {description ? (
            <span className="block text-xs text-muted-foreground">
              {description}
            </span>
          ) : null}
          {existing ? (
            <span className="block text-[11px] font-medium text-muted-foreground">
              {alreadyExistsLabel}
            </span>
          ) : null}
        </span>
      </button>

      <div className="mt-3 rounded-lg border border-border bg-background/60 p-3">
        <p className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
          {previewLabel}
        </p>
        <p className="whitespace-pre-wrap text-xs text-foreground">
          {preview}
        </p>
      </div>
    </div>
  );
}

export interface TemplatesStepProps {
  /** Preloaded catalog (used by SSR tests / previews). */
  initialCatalog?: TemplateCatalogResponse | null;
  initialSelected?: string[];
  whatsappConnected: boolean;
  onCompleted?: () => void;
}

export function TemplatesStep({
  initialCatalog = null,
  initialSelected = [],
  whatsappConnected,
  onCompleted,
}: TemplatesStepProps) {
  const t = useTranslations("Onboarding.templates");
  const locale = useLocale();

  const [catalog, setCatalog] = useState<TemplateCatalogResponse | null>(
    initialCatalog,
  );
  const [loading, setLoading] = useState<boolean>(!initialCatalog);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [selected, setSelected] = useState<string[]>(initialSelected);
  const [suggestions, setSuggestions] = useState<TemplateSuggestionItem[]>([]);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiFallback, setAiFallback] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [results, setResults] = useState<TemplateSubmissionResult[] | null>(
    null,
  );
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [marking, setMarking] = useState(false);
  const [markError, setMarkError] = useState<string | null>(null);

  useEffect(() => {
    if (initialCatalog) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setForbidden(false);

    (async () => {
      try {
        const res = await fetch(
          `/api/whatsapp/templates/catalog?locale=${encodeURIComponent(locale)}`,
        );
        if (cancelled) return;
        if (res.status === 403) {
          setForbidden(true);
          setCatalog(null);
          setLoading(false);
          return;
        }
        if (!res.ok) {
          let message = t("loadFailed");
          try {
            const body = (await res.json()) as { error?: unknown };
            if (typeof body?.error === "string" && body.error.length > 0) {
              message = body.error;
            }
          } catch {
            // non-JSON error body — keep the fallback
          }
          if (!cancelled) {
            setLoadError(message);
            setCatalog(null);
            setLoading(false);
          }
          return;
        }
        const data = (await res.json()) as TemplateCatalogResponse;
        if (!cancelled) {
          setCatalog(data);
          setLoading(false);
        }
      } catch {
        if (!cancelled) {
          setLoadError(t("loadFailed"));
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [initialCatalog, locale, reloadToken, t]);

  useEffect(() => {
    let cancelled = false;
    setAiLoading(true);
    setAiFallback(false);

    (async () => {
      try {
        const res = await fetch("/api/onboarding/templates/suggest", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ locale }),
        });
        if (cancelled) return;
        if (!res.ok) {
          setSuggestions([]);
          setAiFallback(true);
          return;
        }
        const data = (await res.json().catch(() => null)) as {
          suggestions?: unknown;
        } | null;
        const items =
          data && Array.isArray(data.suggestions)
            ? (data.suggestions as TemplateSuggestionItem[])
            : [];
        if (!cancelled) {
          setSuggestions(items);
          setAiFallback(items.length === 0);
        }
      } catch {
        if (!cancelled) {
          setSuggestions([]);
          setAiFallback(true);
        }
      } finally {
        if (!cancelled) setAiLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [locale]);

  const handleToggle = (slug: string) => {
    const catalogItem = catalog?.templates.find(
      (template) => template.slug === slug,
    );
    const suggestion = suggestions.find((item) => item.slug === slug);
    if (catalogItem?.account_template) return;
    if (!catalogItem && !suggestion) return;
    setSelected((prev) => {
      if (prev.includes(slug)) return prev.filter((s) => s !== slug);
      if (prev.length >= MAX_TEMPLATE_CATALOG_SELECTION) return prev;
      return [...prev, slug];
    });
  };

  const handleSubmit = async () => {
    const catalogSlugs = new Set(
      (catalog?.templates ?? []).map((item) => item.slug),
    );
    const suggestionNames = new Set(suggestions.map((item) => item.slug));
    const selectedSlugs = selected.filter((slug) => catalogSlugs.has(slug));
    const selectedSuggestions = selected.filter((slug) =>
      suggestionNames.has(slug),
    );
    const validation =
      selectedSlugs.length > 0
        ? validateCatalogSelection(selectedSlugs)
        : { ok: true as const, slugs: [] as string[] };
    const suggestionValidation =
      selectedSuggestions.length > 0
        ? validateCatalogSelection(selectedSuggestions)
        : { ok: true as const, slugs: [] as string[] };
    if (
      !validation.ok ||
      !suggestionValidation.ok ||
      selectedSlugs.length + selectedSuggestions.length === 0 ||
      validation.slugs.length + suggestionValidation.slugs.length >
        MAX_TEMPLATE_CATALOG_SELECTION
    ) {
      setSubmitError(t("submitFailed"));
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    setResults(null);
    try {
      const res = await fetch("/api/whatsapp/templates/catalog/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          locale,
          ...(validation.slugs.length > 0 ? { slugs: validation.slugs } : {}),
          ...(suggestionValidation.slugs.length > 0
            ? { suggestions: suggestionValidation.slugs }
            : {}),
        }),
      });
      if (!res.ok) {
        let message = t("submitFailed");
        try {
          const body = (await res.json()) as { error?: unknown };
          if (typeof body?.error === "string" && body.error.length > 0) {
            message = body.error;
          }
        } catch {
          // non-JSON error body — keep the fallback
        }
        setSubmitError(message);
        return;
      }
      const data = (await res.json().catch(() => null)) as {
        results?: unknown;
      } | null;
      if (!data || !Array.isArray(data.results)) {
        setSubmitError(t("invalidResponse"));
        return;
      }
      const nextResults = data.results as TemplateSubmissionResult[];
      setResults(nextResults);
      const failed = nextResults
        .filter((result) => !result.ok && result.status === "failed")
        .map((result) => result.slug);
      setSelected(failed);
    } catch {
      setSubmitError(t("submitFailed"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleComplete = async () => {
    setMarking(true);
    setMarkError(null);
    try {
      await completeTemplatesStep();
      onCompleted?.();
    } catch (err) {
      setMarkError(err instanceof Error ? err.message : t("completeFailed"));
    } finally {
      setMarking(false);
    }
  };

  return (
    <TemplatesStepBody
      catalog={catalog}
      loading={loading}
      loadError={loadError}
      forbidden={forbidden}
      whatsappConnected={whatsappConnected}
      selected={selected}
      suggestions={suggestions}
      aiLoading={aiLoading}
      aiFallback={aiFallback}
      submitting={submitting}
      results={results}
      submitError={submitError}
      marking={marking}
      markError={markError}
      onToggle={handleToggle}
      onSubmit={() => void handleSubmit()}
      onComplete={() => void handleComplete()}
      onSkip={() => void handleComplete()}
      onRetry={() => setReloadToken((token) => token + 1)}
    />
  );
}
