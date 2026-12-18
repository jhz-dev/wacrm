/**
 * Pure helpers for the curated WhatsApp template catalog and onboarding
 * template selection. No server-only imports so both API routes and the
 * onboarding client component can share the mapping and validation.
 */

import type { TemplateButton, TemplateSampleValues } from '@/types';
import type { TemplatePayload } from './template-validators';

export const TEMPLATE_LANGUAGES = ['es_CO', 'en_US', 'pt_BR', 'ko'] as const;
export type TemplateLanguage = (typeof TEMPLATE_LANGUAGES)[number];

export const MAX_TEMPLATE_CATALOG_SELECTION = 10;
export const TEMPLATE_CATALOG_SLUG_REGEX = /^[a-z0-9_]+$/;

/**
 * UI locale -> Meta template language.
 * es -> es_CO, en -> en_US, pt -> pt_BR, ko -> ko; unknown/empty falls
 * back to es_CO (the primary product locale).
 */
export function localeToTemplateLanguage(
  locale: string | null | undefined,
): TemplateLanguage {
  const base = (locale ?? '').trim().toLowerCase().split(/[-_]/)[0];
  switch (base) {
    case 'en':
      return 'en_US';
    case 'pt':
      return 'pt_BR';
    case 'ko':
      return 'ko';
    case 'es':
    default:
      return 'es_CO';
  }
}

export interface TemplateCatalogRow {
  id?: string;
  slug: string;
  name: string;
  category: 'Marketing' | 'Utility';
  language: string;
  sort_order?: number;
  is_active?: boolean;
  header_type: 'text' | null;
  header_content: string | null;
  body_text: string;
  footer_text: string | null;
  buttons: TemplateButton[] | null;
  sample_values: TemplateSampleValues | null;
}

export interface CatalogAccountTemplateSummary {
  id: string;
  status: string | null;
  meta_template_id: string | null;
  rejection_reason: string | null;
  submission_error: string | null;
}

export interface TemplateCatalogItem extends TemplateCatalogRow {
  account_template: CatalogAccountTemplateSummary | null;
}

export interface TemplateCatalogResponse {
  locale: string;
  language: TemplateLanguage;
  templates: TemplateCatalogItem[];
  /** Account-specific AI suggestions persisted during onboarding. */
  suggestions?: TemplateSuggestionItem[];
  can_submit: boolean;
}

export interface TemplateSuggestionItem {
  slug: string;
  name: string;
  title: string;
  description: string;
  category: 'Marketing' | 'Utility';
  language: string;
  body_text: string;
  sample_values: TemplateSampleValues;
}

export interface TemplateSuggestionsState {
  generatedAt: string;
  language: string;
  sourceHash: string;
  items: TemplateSuggestionItem[];
}

export interface TemplateSuggestionsResponse {
  source: 'ai' | 'cached' | 'fallback';
  suggestions: TemplateSuggestionItem[];
  reason?: 'ai_unavailable' | 'no_context' | 'generation_failed';
}

export const MAX_TEMPLATE_SUGGESTIONS = 4;
const SUGGESTION_TITLE_MAX = 100;
const SUGGESTION_DESCRIPTION_MAX = 400;
const SUGGESTION_NAME_MAX = 80;
const SUGGESTION_SAMPLE_MAX = 160;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Tolerant normalization of AI template suggestions stored in
 * accounts.onboarding_state (shape, caps and language only — full
 * Meta payload validation happens server-side before submit).
 */
export function normalizeTemplateSuggestionsState(
  raw: unknown,
): TemplateSuggestionsState | undefined {
  if (!isRecord(raw)) return undefined;
  const generatedAt =
    typeof raw.generatedAt === 'string' && raw.generatedAt.trim().length <= 64
      ? raw.generatedAt.trim()
      : null;
  const language =
    typeof raw.language === 'string' &&
    (TEMPLATE_LANGUAGES as readonly string[]).includes(raw.language)
      ? raw.language
      : null;
  const sourceHash =
    typeof raw.sourceHash === 'string' &&
    raw.sourceHash.trim().length > 0 &&
    raw.sourceHash.trim().length <= 80
      ? raw.sourceHash.trim()
      : null;
  if (!generatedAt || !language || !sourceHash) return undefined;
  if (!Array.isArray(raw.items)) return undefined;

  const items: TemplateSuggestionItem[] = [];
  const seen = new Set<string>();
  for (const rawItem of raw.items) {
    if (items.length >= MAX_TEMPLATE_SUGGESTIONS) break;
    if (!isRecord(rawItem)) continue;
    const name = typeof rawItem.name === 'string' ? rawItem.name.trim() : '';
    if (
      !name ||
      name.length > SUGGESTION_NAME_MAX ||
      !TEMPLATE_CATALOG_SLUG_REGEX.test(name) ||
      seen.has(name)
    ) {
      continue;
    }
    const title =
      typeof rawItem.title === 'string' ? rawItem.title.trim() : '';
    const description =
      typeof rawItem.description === 'string'
        ? rawItem.description.trim()
        : '';
    const category = rawItem.category === 'Marketing' ? 'Marketing' : rawItem.category === 'Utility' ? 'Utility' : null;
    const bodyText =
      typeof rawItem.body_text === 'string' ? rawItem.body_text.trim() : '';
    const sampleValues = isRecord(rawItem.sample_values)
      ? rawItem.sample_values
      : null;
    const bodySamples = Array.isArray(sampleValues?.body)
      ? sampleValues.body
      : null;
    if (
      !title ||
      title.length > SUGGESTION_TITLE_MAX ||
      !description ||
      description.length > SUGGESTION_DESCRIPTION_MAX ||
      !category ||
      !bodyText ||
      bodyText.length > 1024 ||
      !bodySamples ||
      bodySamples.length > 6
    ) {
      continue;
    }
    const samples = bodySamples.map((sample) =>
      typeof sample === 'string' ? sample.trim() : '',
    );
    if (
      samples.some(
        (sample) =>
          sample.length === 0 || sample.length > SUGGESTION_SAMPLE_MAX,
      )
    ) {
      continue;
    }
    seen.add(name);
    items.push({
      slug: name,
      name,
      title,
      description,
      category,
      language,
      body_text: bodyText,
      sample_values: { body: samples },
    });
  }

  return { generatedAt, language, sourceHash, items };
}

/** Convert a stored AI suggestion into the shared submit payload. */
export function templateSuggestionToPayload(
  item: TemplateSuggestionItem,
): TemplatePayload {
  return {
    name: item.name,
    category: item.category,
    language: item.language,
    body_text: item.body_text,
    sample_values: item.sample_values,
  };
}

export interface TemplateSubmissionResult {
  slug: string;
  ok: boolean;
  status: 'submitted' | 'already_exists' | 'failed' | 'skipped';
  template?: {
    id: string;
    status: string | null;
    meta_template_id: string | null;
  };
  error?: string;
}

export interface TemplateSubmissionResponse {
  results: TemplateSubmissionResult[];
  dry_run?: boolean;
}

/** Convert a catalog row into the TemplatePayload consumed by the submit engine. */
export function catalogRowToTemplatePayload(
  row: TemplateCatalogRow | TemplateCatalogItem,
): TemplatePayload {
  return {
    name: row.name,
    category: row.category,
    language: row.language,
    ...(row.header_type ? { header_type: row.header_type } : {}),
    ...(row.header_content ? { header_content: row.header_content } : {}),
    body_text: row.body_text,
    ...(row.footer_text ? { footer_text: row.footer_text } : {}),
    ...(row.buttons && row.buttons.length > 0 ? { buttons: row.buttons } : {}),
    sample_values: row.sample_values ?? {},
  };
}

export type CatalogSelectionError =
  | 'invalid_body'
  | 'empty'
  | 'too_many'
  | 'invalid_slug';

export type CatalogSelectionValidation =
  | { ok: true; slugs: string[] }
  | { ok: false; code: CatalogSelectionError };

/** Validate and dedupe a bulk submission slug selection. */
export function validateCatalogSelection(
  rawSlugs: unknown,
): CatalogSelectionValidation {
  if (!Array.isArray(rawSlugs)) return { ok: false, code: 'invalid_body' };
  if (rawSlugs.length === 0) return { ok: false, code: 'empty' };
  if (rawSlugs.length > MAX_TEMPLATE_CATALOG_SELECTION) {
    return { ok: false, code: 'too_many' };
  }
  const seen = new Set<string>();
  const slugs: string[] = [];
  for (const raw of rawSlugs) {
    if (typeof raw !== 'string' || !TEMPLATE_CATALOG_SLUG_REGEX.test(raw)) {
      return { ok: false, code: 'invalid_slug' };
    }
    if (seen.has(raw)) continue;
    seen.add(raw);
    slugs.push(raw);
  }
  return { ok: true, slugs };
}

/** Fill positional {{N}} placeholders with the catalog sample values for preview. */
export function renderTemplatePreview(
  bodyText: string,
  sampleValues: TemplateSampleValues | null | undefined,
): string {
  const values = sampleValues?.body ?? [];
  return bodyText.replace(/\{\{(\d+)\}\}/g, (match, rawIndex: string) => {
    const index = Number(rawIndex) - 1;
    const value = Number.isInteger(index) ? values[index] : undefined;
    return typeof value === 'string' && value.trim().length > 0 ? value : match;
  });
}
