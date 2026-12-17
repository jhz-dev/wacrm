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
  can_submit: boolean;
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
