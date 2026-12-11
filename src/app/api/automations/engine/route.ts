import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { runAutomationsForTrigger } from '@/lib/automations/engine'
import { getT } from '@/lib/i18n/translate'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import type { AutomationTriggerType } from '@/types'

const t = getT('Api.automations')

/**
 * Manual trigger for testing or for external integrations that want
 * to fire automations. Auth is required — we resolve the caller's
 * account_id and dispatch over the account's automations.
 */
export async function POST(request: Request) {
  // Firing automations sends outbound WhatsApp — a write action. Require
  // at least `agent`; a viewer must not be able to trigger sends.
  let accountId: string
  let userId: string
  try {
    const ctx = await requireRole('agent')
    accountId = ctx.accountId
    userId = ctx.userId
  } catch (err) {
    return toErrorResponse(err)
  }

  const limit = checkRateLimit(`automation-trigger:${userId}`, RATE_LIMITS.automationTrigger)
  if (!limit.success) return rateLimitResponse(limit)

  const body = await request.json().catch(() => null)
  if (!body?.trigger_type) {
    return NextResponse.json({ error: 'trigger_type required' }, { status: 400 })
  }

  // I2c FIX 1 (Ley 2300): time_based solo corre vía el drain del cron
  // (/api/automations/cron sobre automation_pending_executions, con
  // run_at dentro de la ventana legal). Aceptarlo acá ejecutaría todas
  // las time-based al instante — cobranza fuera de ventana — y doble
  // envío cuando sus pendings vencieran. Rechazo explícito, además del
  // guard defensivo en triggerMatches.
  if (body.trigger_type === 'time_based') {
    return NextResponse.json({ error: t('timeBasedRejected') }, { status: 400 })
  }

  await runAutomationsForTrigger({
    accountId,
    triggerType: body.trigger_type as AutomationTriggerType,
    contactId: body.contact_id ?? null,
    context: body.context ?? {},
  })

  return NextResponse.json({ ok: true })
}
