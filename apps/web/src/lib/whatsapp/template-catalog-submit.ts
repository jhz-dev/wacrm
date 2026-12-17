import { NextResponse } from 'next/server'

import { supabaseAdmin } from '@/lib/ai/admin-client'
import { toErrorResponse } from '@/lib/auth/account'
import { getT } from '@/lib/i18n/translate'
import {
  MAX_TEMPLATE_CATALOG_SELECTION,
  catalogRowToTemplatePayload,
  localeToTemplateLanguage,
  validateCatalogSelection,
  type TemplateCatalogRow,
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

const t = getT('Api')

const CATALOG_COLUMNS =
  'id, slug, name, category, language, header_type, header_content, body_text, footer_text, buttons, sample_values'

interface BulkTemplateBody {
  locale?: unknown
  slugs?: unknown
}

/**
 * Shared handler for submitting selected starter-catalog templates.
 *
 * Used by POST /api/whatsapp/templates/catalog/submit and the legacy
 * onboarding alias POST /api/onboarding/templates.
 *
 * Admin-only bulk submission of selected catalog templates for the
 * mapped language. Credentials are loaded once up front (unless
 * dry-run); items submit sequentially through the shared engine. Meta
 * failures are per-item and continue; a Meta 429 stops the batch and
 * marks remaining items as skipped. accountId always comes from the
 * session.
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

    const selection = validateCatalogSelection(body.slugs)
    if (!selection.ok) {
      return NextResponse.json(
        {
          error:
            selection.code === 'invalid_body'
              ? t('onboarding.templatesInvalidBody')
              : t('onboarding.templatesInvalidSelection', {
                  max: MAX_TEMPLATE_CATALOG_SELECTION,
                }),
        },
        { status: 400 },
      )
    }

    const admin = supabaseAdmin()
    const { data: catalogData, error: catalogErr } = await admin
      .from('template_catalog')
      .select(CATALOG_COLUMNS)
      .eq('language', language)
      .eq('is_active', true)
      .in('slug', selection.slugs)

    if (catalogErr) {
      console.error('[onboarding/templates] catalog read failed:', catalogErr)
      return NextResponse.json(
        { error: t('templates.catalogLoadFailed') },
        { status: 500 },
      )
    }

    const rows = (catalogData ?? []) as TemplateCatalogRow[]
    const rowBySlug = new Map(rows.map((row) => [row.slug, row]))
    if (selection.slugs.some((slug) => !rowBySlug.has(slug))) {
      return NextResponse.json(
        { error: t('onboarding.templatesNotFound') },
        { status: 400 },
      )
    }

    const dryRun = isTemplatesDryRun()
    let credentials: WabaCredentials | undefined

    if (!dryRun) {
      const creds = await loadWabaCredentials(supabase, accountId)
      if (!creds.ok) return creds.response
      credentials = { wabaId: creds.wabaId, accessToken: creds.accessToken }
    }

    const results: TemplateSubmissionResult[] = []
    let stoppedByRateLimit = false

    for (const slug of selection.slugs) {
      if (stoppedByRateLimit) {
        results.push({
          slug,
          ok: false,
          status: 'skipped',
          error: t('templates.rateLimit'),
        })
        continue
      }

      const row = rowBySlug.get(slug)
      if (!row) {
        results.push({
          slug,
          ok: false,
          status: 'failed',
          error: t('onboarding.templatesNotFound'),
        })
        continue
      }

      let result
      try {
        result = await submitTemplatePayload({
          supabase,
          accountId,
          userId,
          payload: catalogRowToTemplatePayload(row),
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

    return NextResponse.json({ results, dry_run: dryRun })
  } catch (err) {
    return toErrorResponse(err)
  }
}
