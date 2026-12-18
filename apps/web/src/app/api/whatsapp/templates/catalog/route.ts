import { NextResponse } from 'next/server'

import { supabaseAdmin } from '@/lib/ai/admin-client'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { canEditSettings } from '@/lib/auth/roles'
import { getT } from '@/lib/i18n/translate'
import { normalizeOnboardingState } from '@/lib/onboarding/state'
import {
  localeToTemplateLanguage,
  type CatalogAccountTemplateSummary,
  type TemplateCatalogItem,
  type TemplateCatalogRow,
  type TemplateSuggestionItem,
} from '@/lib/whatsapp/template-catalog'

const t = getT('Api')

const CATALOG_COLUMNS =
  'id, slug, name, category, language, sort_order, is_active, header_type, header_content, body_text, footer_text, buttons, sample_values'
const ACCOUNT_TEMPLATE_COLUMNS =
  'id, name, language, status, meta_template_id, rejection_reason, submission_error'

interface AccountTemplateRow {
  id: string
  name: string
  language: string
  status: string | null
  meta_template_id: string | null
  rejection_reason: string | null
  submission_error: string | null
}

/**
 * GET /api/whatsapp/templates/catalog?locale=<es|en|pt|ko>
 *
 * Agent+ can read the active starter catalog for the mapped language
 * together with the account's existing template statuses. The catalog
 * itself is global platform config read via service role; the account
 * statuses are read with the caller's RLS-scoped client so tenant
 * isolation stays enforced by RLS + account_id filter.
 */
export async function GET(request: Request) {
  try {
    const ctx = await requireRole('agent')
    const localeParam = new URL(request.url).searchParams.get('locale')
    const locale = localeParam?.trim() || 'es'
    const language = localeToTemplateLanguage(locale)

    const admin = supabaseAdmin()
    const { data: catalogData, error: catalogErr } = await admin
      .from('template_catalog')
      .select(CATALOG_COLUMNS)
      .eq('language', language)
      .eq('is_active', true)
      .order('sort_order', { ascending: true })
      .order('slug', { ascending: true })

    if (catalogErr) {
      console.error('[templates/catalog] catalog read failed:', catalogErr)
      return NextResponse.json(
        { error: t('templates.catalogLoadFailed') },
        { status: 500 },
      )
    }

    const rows = (catalogData ?? []) as TemplateCatalogRow[]

    let storedSuggestions: TemplateSuggestionItem[] = []
    const { data: accountRow, error: accountErr } = await ctx.supabase
      .from('accounts')
      .select('onboarding_state')
      .eq('id', ctx.accountId)
      .maybeSingle()
    if (accountErr) {
      console.warn('[templates/catalog] account state read failed')
    } else {
      const state = normalizeOnboardingState(
        (accountRow as { onboarding_state?: unknown } | null)
          ?.onboarding_state,
      )
      const suggestions = state.templateSuggestions
      if (suggestions && suggestions.language === language) {
        storedSuggestions = suggestions.items.filter(
          (item) => item.language === language,
        )
      }
    }

    let accountTemplates: AccountTemplateRow[] = []
    const names = [
      ...new Set([...rows.map((row) => row.name), ...storedSuggestions.map((item) => item.name)]),
    ]

    if (names.length > 0) {
      const { data: existing, error: existingErr } = await ctx.supabase
        .from('message_templates')
        .select(ACCOUNT_TEMPLATE_COLUMNS)
        .eq('account_id', ctx.accountId)
        .eq('language', language)
        .in('name', names)
        .order('updated_at', { ascending: false })
        .order('id', { ascending: true })

      if (existingErr) {
        console.error('[templates/catalog] account templates read failed:', existingErr)
        return NextResponse.json(
          { error: t('templates.catalogLoadFailed') },
          { status: 500 },
        )
      }
      accountTemplates = (existing ?? []) as AccountTemplateRow[]
    }

    const existingByName = new Map<string, CatalogAccountTemplateSummary>()
    for (const row of accountTemplates) {
      if (existingByName.has(row.name)) continue
      existingByName.set(row.name, {
        id: row.id,
        status: row.status ?? null,
        meta_template_id: row.meta_template_id ?? null,
        rejection_reason: row.rejection_reason ?? null,
        submission_error: row.submission_error ?? null,
      })
    }

    const templates: TemplateCatalogItem[] = rows.map((row) => ({
      slug: row.slug,
      name: row.name,
      category: row.category,
      language: row.language,
      header_type: row.header_type,
      header_content: row.header_content,
      body_text: row.body_text,
      footer_text: row.footer_text,
      buttons: row.buttons,
      sample_values: row.sample_values,
      account_template: existingByName.get(row.name) ?? null,
    }))

    const suggestions = storedSuggestions.filter(
      (item) => !existingByName.has(item.name),
    )

    return NextResponse.json({
      locale,
      language,
      templates,
      ...(suggestions.length > 0 ? { suggestions } : {}),
      can_submit: canEditSettings(ctx.role),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
