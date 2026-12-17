import { NextResponse } from 'next/server'
import {
  ForbiddenError,
  UnauthorizedError,
  toErrorResponse,
} from '@/lib/auth/account'
import { submitTemplatePayload } from '@/lib/whatsapp/template-submit'
import {
  readTemplatePayload,
  requireTemplateAdmin,
} from '@/lib/whatsapp/template-route-helpers'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * Submit a template to Meta for approval AND persist it locally.
 *
 * Auth → fetch whatsapp_config → validate → (DRY_RUN short-circuit) →
 * POST to Meta → insert the local row, or update the caller's own
 * unsubmitted DRAFT, with
 * status, meta_template_id, sample_values, last_submitted_at.
 *
 * The submission logic lives in lib/whatsapp/template-submit so the
 * onboarding bulk route reuses the same engine. This route preserves
 * the HTTP contract (200/400/409/429/502/500).
 *
 * On the Meta side this is a one-way trip — a row can only be
 * submitted; editing or deleting requires hsm_id and lives in PR 4.
 */
export async function POST(request: Request) {
  try {
    // Admin-only, checked before Meta is called: RLS can't undo a submission.
    const auth = await requireTemplateAdmin()
    if (!auth.ok) return auth.response
    const { supabase, accountId, userId } = auth.ctx

    const body = await readTemplatePayload(request)
    if (!body.ok) return body.response
    const payload = body.payload

    const result = await submitTemplatePayload({
      supabase,
      accountId,
      userId,
      payload,
    })

    switch (result.kind) {
      case 'validation_error':
      case 'header_error':
        return NextResponse.json({ error: result.message }, { status: 400 })
      case 'credentials_error':
        return result.response
      case 'lookup_error':
        return NextResponse.json(
          { error: t('templates.submitFailed') },
          { status: 500 },
        )
      case 'already_exists':
        return NextResponse.json(
          {
            error: t('templates.alreadyExists', {
              name: payload.name,
              language: payload.language,
            }),
          },
          { status: 409 },
        )
      case 'meta_error':
        return NextResponse.json(
          { error: result.message },
          { status: result.rateLimited ? 429 : 502 },
        )
      case 'save_error':
        return NextResponse.json(
          {
            error: t('templates.submittedSaveFailed', {
              message: result.message,
            }),
            meta_template_id: result.metaTemplateId,
          },
          { status: 500 },
        )
      case 'submitted':
        return NextResponse.json({
          success: true,
          template: result.template,
          dry_run: result.dryRun,
        })
    }
  } catch (error) {
    // Auth failures map to 401/403. Handled before the generic branch
    // below, which surfaces `error.message` as a 500 — reporting "you
    // aren't an admin" as a template submission failure would send the
    // user chasing the wrong problem.
    if (
      error instanceof UnauthorizedError ||
      error instanceof ForbiddenError
    ) {
      return toErrorResponse(error)
    }
    console.error('Error submitting template:', error)
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : t('templates.submitFailed'),
      },
      { status: 500 },
    )
  }
}
