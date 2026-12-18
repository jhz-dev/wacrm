import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import {
  claimPendingExecution,
  expireAwaitingReplies,
  requeueStalledExecutions,
  resumePendingExecution,
} from '@/lib/automations/engine'
import type { AutomationContext } from '@/lib/automations/engine'
import { isWithinLegalWindow, nextLegalSlot } from '@/lib/collections/schedule'

/**
 * Drain due `automation_pending_executions` rows. Meant to be hit
 * on a schedule (Vercel Cron / external pinger) — requires a shared
 * secret via the `x-cron-secret` header to match
 * `AUTOMATIONS_CRON_SECRET` (fallback `AUTOMATION_CRON_SECRET`).
 *
 * The claim step (status = 'running') serves as a simple lock so
 * overlapping invocations don't double-process rows. Best-effort
 * only; expensive SELECT ... FOR UPDATE is avoided in favor of a
 * two-step UPDATE-by-id.
 */
export async function GET(request: Request) {
  const expected =
    process.env.AUTOMATIONS_CRON_SECRET?.trim() ||
    process.env.AUTOMATION_CRON_SECRET?.trim() ||
    null
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  }
  const supplied = request.headers.get('x-cron-secret') ?? ''
  const suppliedBuf = Buffer.from(supplied)
  const expectedBuf = Buffer.from(expected)
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // Close out wait_for_reply runs whose 24h reply window lapsed. The
  // webhook already refuses to resume them; this just settles their
  // status and explains the outcome on the log.
  const expired = await expireAwaitingReplies()
  const requeued = await requeueStalledExecutions()

  const admin = supabaseAdmin()
  const now = new Date()
  const { data: due, error } = await admin
    .from('automation_pending_executions')
    .select('*')
    .eq('status', 'pending')
    .lte('run_at', now.toISOString())
    .order('run_at', { ascending: true })
    .limit(50)

  if (error) {
    console.error(
      '[automations-cron] pending executions query failed:',
      JSON.stringify({ code: error.code ?? null }),
    )
    return NextResponse.json({ error: 'internal error' }, { status: 500 })
  }
  if (!due || due.length === 0) {
    return NextResponse.json({ processed: 0, expired, requeued, deferred: 0 })
  }

  // I2c FIX 3 (Ley 2300 de 2023): el run_at de los recordatorios de
  // cobranza se ajusta a la ventana legal al PROGRAMAR, pero el cron
  // drena lo vencido cuando PUEDE. Con downtime/backlog (el cron cae un
  // viernes y vuelve el domingo) un drenaje ciego enviaría cobranza
  // fuera de ventana. Las filas de collections (marker
  // trigger_config.source='collections_reminder', 069) se REPROGRAMAN
  // al próximo slot legal en vez de drenarse; las demás automations no
  // son comunicaciones de cobranza y se drenan como siempre.
  //
  // Nota backlog: varias filas diferidas en el mismo lote comparten el
  // próximo slot (p. ej. lun 07:00) y saldrán juntas en ese drenaje —
  // la ley acota la ventana horaria, no el burst; caso raro y acotado.
  const collectionsIds = await loadCollectionsAutomationIds(admin, due)
  const withinWindow = isWithinLegalWindow(now)

  let deferred = 0
  const drainable: typeof due = []
  for (const row of due) {
    if (collectionsIds.has(row.automation_id as string) && !withinWindow) {
      // Update condicionado a status='pending': si una carrera lo cambió,
      // no pisa nada (0 filas afectadas).
      const { error: deferErr } = await admin
        .from('automation_pending_executions')
        .update({ run_at: nextLegalSlot(now).toISOString() })
        .eq('id', row.id as string)
        .eq('status', 'pending')
      if (deferErr) {
        console.error('[automations cron] defer fuera de ventana falló:', deferErr)
        continue
      }
      deferred++
      continue
    }
    drainable.push(row)
  }

  let processed = 0
  for (const row of drainable) {
    if (!(await claimPendingExecution(row.id as string))) continue

    await resumePendingExecution({
      id: row.id as string,
      automation_id: row.automation_id as string,
      // account_id is NOT NULL on automation_pending_executions
      // post-017; the engine uses it for tenant-scoped lookups.
      account_id: row.account_id as string,
      user_id: row.user_id as string,
      contact_id: (row.contact_id as string | null) ?? null,
      log_id: (row.log_id as string | null) ?? null,
      parent_step_id: (row.parent_step_id as string | null) ?? null,
      branch: (row.branch as 'yes' | 'no' | null) ?? null,
      next_step_position: row.next_step_position as number,
      parked_step_id: (row.parked_step_id as string | null) ?? null,
      context: (row.context as AutomationContext) ?? {},
    })
    processed++
  }

  return NextResponse.json({ processed, expired, requeued, deferred })
}

/**
 * Ids de las automations del lote que son recordatorios de cobranza
 * (marker trigger_config.source='collections_reminder', el mismo que
 * acota el unique index de 069). Falla ABIERTO: si el lookup revienta,
 * no se puede distinguir cobranza de lo demás y el drain continúa como
 * siempre (la ventana al programar sigue siendo el primer cinturón) —
 * frenar TODO el cron por un error transitorio castigaría a las
 * automations que no son de cobranza.
 */
async function loadCollectionsAutomationIds(
  admin: ReturnType<typeof supabaseAdmin>,
  due: Array<Record<string, unknown>>,
): Promise<Set<string>> {
  const ids = [...new Set(due.map((r) => r.automation_id as string))]
  if (ids.length === 0) return new Set()
  const { data: autos, error } = await admin
    .from('automations')
    .select('id, trigger_config')
    .in('id', ids)
  if (error) {
    console.error('[automations cron] lookup del marker collections falló:', error)
    return new Set()
  }
  const set = new Set<string>()
  for (const a of (autos ?? []) as Array<{ id: string; trigger_config: unknown }>) {
    const cfg = a.trigger_config as { source?: string } | null
    if (cfg?.source === 'collections_reminder') set.add(a.id)
  }
  return set
}
