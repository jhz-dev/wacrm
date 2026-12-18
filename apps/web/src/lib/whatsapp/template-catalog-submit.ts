import { NextResponse } from 'next/server'

import { supabaseAdmin } from '@/lib/ai/admin-client'
import { toErrorResponse } from '@/lib/auth/account'
import { getT } from '@/lib/i18n/translate'
import {
  normalizeOnboardingState,
  withoutTemplateSuggestions,
  type OnboardingState,
} from '@/lib/onboarding/state'
import {
  MAX_TEMPLATE_CATALOG_SELECTION,
  catalogRowToTemplatePayload,
  localeToTemplateLanguage,
  templateSuggestionToPayload,
  validateCatalogSelection,
  type CatalogSelectionValidation,
  type TemplateCatalogRow,
  type TemplateSuggestionItem,
  type TemplateSubmissionResult,
} from '@/lib/whatsapp/template-catalog'
import {
  isTemplatesDryRun,
  loadWabaCredentials,
  requireTemplateAdmin,
} from '@/lib/whatsapp/template-route-helpers'
import {
  submitTemplatePayload,
  type WabaCredentials,
} from '@/lib/whatsapp/template-submit'
import type { TemplatePayload } from '@/lib/whatsapp/template-validators'

const t = getT('Api')

const CATALOG_COLUMNS =
  'id, slug, name, category, language, header_type, header_content, body_text, footer_text, buttons, sample_values'

interface BulkTemplateBody {
  locale?: unknown
  slugs?: unknown
  suggestions?: unknown
}

function parseOptionalSlugList(raw: unknown): CatalogSelectionValidation {
  if (raw === undefined) return { ok: true, slugs: [] }
  if (Array.isArray(raw) && raw.length === 0) return { ok: true, slugs: [] }
  return validateCatalogSelection(raw)
}

function selectionErrorResponse(validation: CatalogSelectionValidation) {
  if (validation.ok) return null
  return NextResponse.json(
    {
      error:
        validation.code === 'invalid_body'
          ? t('onboarding.templatesInvalidBody')
          : t('onboarding.templatesInvalidSelection', {
              max: MAX_TEMPLATE_CATALOG_SELECTION,
            }),
    },
    { status: 400 },
  )
}

interface SubmissionQueueItem {
  slug: string
  payload: TemplatePayload
  source: 'catalog' | 'suggestion'
}

/**
 * Shared handler for submitting selected starter-catalog templates and
 * account-specific AI suggestions.
 *
 * Used by POST /api/whatsapp/templates/catalog/submit and the legacy
 * onboarding alias POST /api/onboarding/templates.
 *
 * Admin-only bulk submission for the mapped language. Credentials are
 * loaded once up front (unless dry-run); items submit sequentially
 * through the shared engine. Meta failures are per-item and continue; a
 * Meta 429 stops the batch and marks remaining items as skipped.
 * accountId always comes from the session.
 */
export async function submitCatalogTemplates(request: Request) {
  try {
    const auth = await requireTemplateAdmin()
    if (!auth.ok) return auth.response
    const { supabase, accountId, userId } = auth.ctx

    const raw = (await request.json().catch(() => null)) as unknown
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return NextResponse.json(
        { error: t('onboarding.templatesInvalidBody') },
        { status: 400 },
      )
    }
    const body = raw as BulkTemplateBody
    if (body.locale !== undefined && typeof body.locale !== 'string') {
      return NextResponse.json(
        { error: t('onboarding.templatesInvalidBody') },
        { status: 400 },
      )
    }
    const locale =
      typeof body.locale === 'string' && body.locale.trim().length > 0
        ? body.locale.trim()
        : 'es'
    const language = localeToTemplateLanguage(locale)

    const slugSelection = parseOptionalSlugList(body.slugs)
    const slugError = selectionErrorResponse(slugSelection)
    if (slugError) return slugError
    const suggestionSelection = parseOptionalSlugList(body.suggestions)
    const suggestionError = selectionErrorResponse(suggestionSelection)
    if (suggestionError) return suggestionError
    if (!slugSelection.ok || !suggestionSelection.ok) {
      return NextResponse.json(
        { error: t('onboarding.templatesInvalidBody') },
        { status: 400 },
      )
    }

    const catalogSlugs = slugSelection.slugs
    const catalogSlugSet = new Set(catalogSlugs)
    let suggestionNames = suggestionSelection.slugs.filter(
      (name) => !catalogSlugSet.has(name),
    )
    const combinedCount = new Set([...catalogSlugs, ...suggestionNames]).size
    if (combinedCount === 0) {
      return NextResponse.json(
        {
          error: t('onboarding.templatesInvalidSelection', {
            max: MAX_TEMPLATE_CATALOG_SELECTION,
          }),
        },
        { status: 400 },
      )
    }
    if (combinedCount > MAX_TEMPLATE_CATALOG_SELECTION) {
      return NextResponse.json(
        {
          error: t('onboarding.templatesInvalidSelection', {
            max: MAX_TEMPLATE_CATALOG_SELECTION,
          }),
        },
        { status: 400 },
      )
    }

    const admin = supabaseAdmin()
    const queue: SubmissionQueueItem[] = []

    if (catalogSlugs.length > 0) {
      const { data: catalogData, error: catalogErr } = await admin
        .from('template_catalog')
        .select(CATALOG_COLUMNS)
        .eq('language', language)
        .eq('is_active', true)
        .in('slug', catalogSlugs)

      if (catalogErr) {
        console.error('[onboarding/templates] catalog read failed:', catalogErr)
        return NextResponse.json(
          { error: t('templates.catalogLoadFailed') },
          { status: 500 },
        )
      }

      const rows = (catalogData ?? []) as TemplateCatalogRow[]
      const rowBySlug = new Map(rows.map((row) => [row.slug, row]))
      if (catalogSlugs.some((slug) => !rowBySlug.has(slug))) {
        return NextResponse.json(
          { error: t('onboarding.templatesNotFound') },
          { status: 400 },
        )
      }
      for (const slug of catalogSlugs) {
        const row = rowBySlug.get(slug) as TemplateCatalogRow
        queue.push({
          slug,
          payload: catalogRowToTemplatePayload(row),
          source: 'catalog',
        })
      }
    }

    let suggestionState: OnboardingState | null = null
    let suggestionItemsByName = new Map<string, TemplateSuggestionItem>()

    if (suggestionNames.length > 0) {
      const { data: accountRow, error: accountErr } = await admin
        .from('accounts')
        .select('onboarding_state')
        .eq('id', accountId)
        .maybeSingle()
      if (accountErr) {
        console.error('[onboarding/templates] account state read failed:', accountErr)
        return NextResponse.json(
          { error: t('common.internalServerError') },
          { status: 500 },
        )
      }
      const state = normalizeOnboardingState(
        (accountRow as { onboarding_state?: unknown } | null)?.onboarding_state,
      )
      suggestionState = state
      const stored = state.templateSuggestions
      if (stored && stored.language === language) {
        suggestionItemsByName = new Map(
          stored.items
            .filter((item) => item.language === language)
            .map((item) => [item.name, item]),
        )
      }
      if (suggestionNames.some((name) => !suggestionItemsByName.has(name))) {
        return NextResponse.json(
          { error: t('onboarding.templatesNotFound') },
          { status: 400 },
        )
      }
      suggestionNames = suggestionNames.filter((name) =>
        suggestionItemsByName.has(name),
      )
      for (const name of suggestionNames) {
        const item = suggestionItemsByName.get(name) as TemplateSuggestionItem
        queue.push({
          slug: name,
          payload: templateSuggestionToPayload(item),
          source: 'suggestion',
        })
      }
    }

    const dryRun = isTemplatesDryRun()
    let credentials: WabaCredentials | undefined

    if (!dryRun) {
      const creds = await loadWabaCredentials(supabase, accountId)
      if (!creds.ok) return creds.response
      credentials = { wabaId: creds.wabaId, accessToken: creds.accessToken }
    }

    const results: TemplateSubmissionResult[] = []
    const succeededSuggestions: string[] = []
    let stoppedByRateLimit = false

    for (const item of queue) {
      const { slug, payload, source } = item
      if (stoppedByRateLimit) {
        results.push({
          slug,
          ok: false,
          status: 'skipped',
          error: t('templates.rateLimit'),
        })
        continue
      }

      let result
      try {
        result = await submitTemplatePayload({
          supabase,
          accountId,
          userId,
          payload,
          credentials,
          dryRun,
        })
      } catch (err) {
        console.error('[onboarding/templates] unexpected item error:', err)
        results.push({
          slug,
          ok: false,
          status: 'failed',
          error: t('templates.submitFailed'),
        })
        continue
      }

      switch (result.kind) {
        case 'submitted': {
          const template = result.template as {
            id?: unknown
            status?: unknown
            meta_template_id?: unknown
          }
          results.push({
            slug,
            ok: true,
            status: 'submitted',
            template: {
              id: typeof template.id === 'string' ? template.id : '',
              status:
                typeof template.status === 'string' ? template.status : null,
              meta_template_id:
                typeof template.meta_template_id === 'string'
                  ? template.meta_template_id
                  : null,
            },
          })
          if (source === 'suggestion') succeededSuggestions.push(slug)
          break
        }
        case 'already_exists':
          results.push({
            slug,
            ok: true,
            status: 'already_exists',
            template: {
              id: result.template.id,
              status: result.template.status,
              meta_template_id: result.template.meta_template_id,
            },
          })
          if (source === 'suggestion') succeededSuggestions.push(slug)
          break
        case 'meta_error':
          results.push({
            slug,
            ok: false,
            status: 'failed',
            error: result.message,
          })
          if (result.rateLimited) stoppedByRateLimit = true
          break
        case 'validation_error':
        case 'lookup_error':
        case 'header_error':
          results.push({
            slug,
            ok: false,
            status: 'failed',
            error: result.message,
          })
          break
        case 'save_error':
          results.push({
            slug,
            ok: false,
            status: 'failed',
            error: t('templates.submittedSaveFailed', {
              message: result.message,
            }),
          })
          break
        case 'credentials_error':
          results.push({
            slug,
            ok: false,
            status: 'failed',
            error: t(
              result.reason === 'waba_missing'
                ? 'common.wabaIdMissing'
                : 'common.whatsappNotConfiguredConnect',
            ),
          })
          break
      }
    }

    if (suggestionState && succeededSuggestions.length > 0) {
      const nextState = withoutTemplateSuggestions(
        suggestionState,
        succeededSuggestions,
      )
      if (nextState !== suggestionState) {
        const { error: updateErr } = await admin
          .from('accounts')
          .update({ onboarding_state: nextState })
          .eq('id', accountId)
        if (updateErr) {
          console.warn(
            '[onboarding/templates] suggestion cleanup update failed:',
            updateErr.message ?? 'db_error',
          )
        }
      }
    }

    return NextResponse.json({ results, dry_run: dryRun })
  } catch (err) {
    return toErrorResponse(err)
  }
}
