// ============================================================
// reconcile — rama BYOA del webhook de Wompi (T3B.4, M4 cobranza).
//
// Los links de pago se crean con las claves DEL CLIENTE
// (/api/wompi/payment-links, 065/067), así que sus eventos se
// firman con el `webhook_secret_enc` de ESA cuenta, no con el
// WOMPI_WEBHOOK_SECRET de Chatteo. El flujo (la verificación de
// firma vive en la ruta, ANTES de cualquier efecto):
//
//   1. `extractPaymentLinkId` + `findPaymentLinkByGatewayId`:
//      lookup GLOBAL (service role, sin filtro de cuenta inicial)
//      por `gateway_link_id` — la fila identifica la cuenta dueña.
//      `gateway_link_id` es UNIQUE por cuenta (066); si aparecieran
//      dos filas (imposible entre merchants distintos de Wompi),
//      maybeSingle devuelve error y el evento cae al flujo de
//      suscripción, donde falla la firma → fail-closed.
//   2. `processByoaEvent`: idempotencia con el MISMO ledger
//      `wompi_events` del flujo de suscripción (event_id derivado,
//      upsert ignoreDuplicates) y procesamiento con try/catch —
//      un evento roto de una cuenta NUNCA afecta a otros.
//   3. APPROVED → transición condicional `open → paid` (UPDATE con
//      .eq('status','open'): `paid` es TERMINAL, espejo de las
//      invoices) y recién sobre la transición ganadora corren los
//      efectos: deal → 'won', metering, WhatsApp al pagador y
//      alerta in-app al negocio. Cada efecto es best-effort y
//      aislado: ninguno revierte el pago ya acreditado.
//   4. DECLINED/VOIDED/ERROR/FAILED → el link SIGUE open (quien
//      decide el reintento es el humano) con log estructurado.
//      VOIDED sobre un link ya pagado → log CRÍTICO: `paid` no se
//      pisa (espejo de la regla de invoice voidada del flujo de
//      suscripciones); requiere revisión manual. APPROVED sobre un
//      estado terminal NO-paid (canceled/expired) → log CRÍTICO +
//      notificación in-app `payment_link_late_paid` al owner: plata
//      entrando sobre un link que el negocio ya cerró, no se pierde
//      en silencio (requiere reembolso o reapertura manual).
//
// Runbook (T6.4) — dos marcas greppables para re-proceso manual:
//   - `LEDGER_INSERT_FAILED`: el INSERT a wompi_events falló y el
//     evento NO quedó registrado en NINGÚN lado; el log CRÍTICO
//     lleva el payload mínimo (eventId, paymentLinkId, accountId,
//     linkId, txnStatus) para re-procesarlo a mano.
//   - processed_at NULL en wompi_events: el evento SÍ está en el
//     ledger pero el procesamiento falló a mitad (p.ej. error de DB
//     en el UPDATE open→paid — las re-entregas las bloquea la
//     deduplicación del ledger, así que la única vía es el runbook).
//
// Decisiones:
//   - Deal → 'won': es el estado terminal existente del pipeline
//     (DealStatus 'open'|'won'|'lost', deal-form.tsx); si entró
//     plata real, el negocio se ganó — se pisa cualquier estado
//     previo y NO se toca stage_id (la etapa es organización
//     visual del tablero, el status es la verdad del dinero).
//   - Confirmación al pagador: texto ES hardcodeado (precedente
//     AUDIO_STT_FAILURE_REPLY en src/lib/ai/defaults.ts) — es un
//     mensaje saliente al cliente final colombiano (COP-only),
//     independiente del locale de build del panel.
//   - Alerta al negocio: in-app vía `notifications` (tipo
//     'payment_link_paid', migración 068) al owner, molde
//     notifyOwner de renewals.ts. El WhatsApp "al negocio" NO se
//     implementa: las conversaciones son con contactos y no existe
//     un número destino del negocio configurado — skip silencioso
//     por diseño, la alerta in-app cubre el aviso.
// ============================================================

import { supabaseAdmin } from '@/lib/billing/admin-client';
import { incrementUsage } from '@/lib/billing/usage';
import { cancelCollectionReminders } from '@/lib/collections/reminders';
import { formatCop } from '@/lib/currency';
import { getT } from '@/lib/i18n/translate';
import { confirmAppointmentFromDeposit } from '@/lib/scheduling/deposits';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';

import type { WompiEventEnvelope } from './types';

type Db = ReturnType<typeof supabaseAdmin>;

const t = getT('Collections.webhook');

/** Fila del ledger BYOA (065/066/067) con lo que necesita la
 *  reconciliación: cuenta dueña, anclas CRM y estado terminal. */
export interface ByoaLinkRow {
  id: string;
  account_id: string;
  contact_id: string | null;
  deal_id: string | null;
  appointment_id?: string | null;
  gateway_link_id: string;
  name: string;
  amount_cents: number;
  currency: string;
  status: string;
}

const LINK_COLUMNS =
  'id, account_id, contact_id, deal_id, appointment_id, gateway_link_id, name, amount_cents, currency, status';

/** `event.data.transaction.payment_link_id` cuando existe (los
 *  eventos de suscripción no lo traen). */
export function extractPaymentLinkId(event: WompiEventEnvelope): string | null {
  const txn = (
    event.data as { transaction?: { payment_link_id?: unknown } } | undefined
  )?.transaction;
  const id = txn?.payment_link_id;
  return typeof id === 'string' && id.trim() ? id : null;
}

/**
 * Lookup GLOBAL por gateway_link_id (service role, sin filtro de
 * cuenta): la fila DEVUELVE la cuenta dueña. Error o sin fila →
 * null (el caller cae al flujo de suscripción existente, donde la
 * firma BYOA no valida → fail-closed). Un throw del driver tampoco
 * puede reventar el POST: se loguea CRÍTICO y se devuelve null.
 */
export async function findPaymentLinkByGatewayId(
  db: Db,
  gatewayLinkId: string
): Promise<ByoaLinkRow | null> {
  try {
    const { data, error } = await db
      .from('payment_links')
      .select(LINK_COLUMNS)
      .eq('gateway_link_id', gatewayLinkId)
      .maybeSingle();
    if (error) {
      console.error(
        `[wompi webhook][BYOA][CRÍTICO] lookup de payment_link falló (gateway_link_id=${gatewayLinkId}) — el evento cae al flujo de suscripción (fail-closed):`,
        error
      );
      return null;
    }
    return (data as ByoaLinkRow | null) ?? null;
  } catch (err) {
    console.error(
      `[wompi webhook][BYOA][CRÍTICO] lookup de payment_link lanzó (gateway_link_id=${gatewayLinkId}) — el evento cae al flujo de suscripción (fail-closed):`,
      err
    );
    return null;
  }
}

/**
 * Mensaje de confirmación al pagador. SIEMPRE en español: va al
 * cliente final del negocio colombiano (COP-only), no al usuario
 * del panel — mismo criterio que AUDIO_STT_FAILURE_REPLY (las
 * respuestas del bot a clientes no siguen el locale de build).
 */
export function paymentConfirmationEs(
  link: Pick<ByoaLinkRow, 'name' | 'amount_cents'>
): string {
  const amount = formatCop(link.amount_cents / 100);
  return `¡Confirmamos tu pago! Recibimos ${amount} por "${link.name}". ¡Gracias por tu compra.`;
}

/**
 * Capa 1 de idempotencia (compartida con el flujo de suscripción):
 * upsert al ledger `wompi_events` con ignoreDuplicates. true = el
 * evento es NUEVO y corresponde procesarlo; false = duplicado o
 * error de insert (en ambos casos NO se procesa).
 *
 * M1a (runbook T6.4): si el INSERT falla, el evento no queda
 * registrado en NINGÚN lado — log CRÍTICO con flag greppable
 * `LEDGER_INSERT_FAILED` y el contexto mínimo para re-proceso
 * manual (event_id + ids de cuenta/link + status de la txn).
 */
export async function recordEvent(
  db: Db,
  event: WompiEventEnvelope,
  eventId: string,
  context?: Record<string, unknown>
): Promise<boolean> {
  const { data: inserted, error } = await db
    .from('wompi_events')
    .upsert(
      {
        event_id: eventId,
        event: event.event,
        environment: event.environment ?? null,
        payload: event as unknown as Record<string, unknown>,
        received_at: new Date().toISOString(),
      },
      { onConflict: 'event_id', ignoreDuplicates: true }
    )
    .select('event_id');

  if (error) {
    console.error(
      '[wompi webhook][CRÍTICO][LEDGER_INSERT_FAILED] evento NO registrado en wompi_events — re-proceso manual vía runbook T6.4:',
      JSON.stringify({
        eventId,
        eventName: event.event,
        error: String((error as { message?: unknown })?.message ?? error),
        ...(context ?? {}),
      })
    );
    return false;
  }
  if (!Array.isArray(inserted) || inserted.length === 0) {
    console.log(`[wompi webhook] evento duplicado ignorado: ${eventId}`);
    return false;
  }
  return true;
}

/**
 * Entrada de la rama BYOA (corre en after(), firma YA verificada
 * con el secret de la cuenta dueña del link). NUNCA lanza: el 200
 * ya salió y un throw escapado mataría el callback de after() —
 * por eso el ledger (recordEvent) está DENTRO del try (T7): un
 * driver que lanza en cualquier paso queda logueado y contenido.
 * Un fallo a mitad deja processed_at NULL → runbook T6.4.
 */
export async function processByoaEvent(
  event: WompiEventEnvelope,
  eventId: string,
  link: ByoaLinkRow
): Promise<void> {
  const db = supabaseAdmin();

  try {
    const txn = (event.data as { transaction?: { status?: unknown } })
      ?.transaction;
    const isNew = await recordEvent(db, event, eventId, {
      accountId: link.account_id,
      linkId: link.id,
      paymentLinkId: link.gateway_link_id,
      txnStatus: typeof txn?.status === 'string' ? txn.status : null,
    });
    if (!isNew) return;

    if (event.event === 'transaction.updated') {
      await reconcileByoaTransaction(db, event, link);
    }
    // Otros eventos del merchant del cliente quedan en el ledger.
    await db
      .from('wompi_events')
      .update({ processed_at: new Date().toISOString() })
      .eq('event_id', eventId);
  } catch (err) {
    // processed_at queda NULL → el runbook detecta el evento. El
    // aislamiento por try/catch garantiza que un fallo de ESTA
    // cuenta no toca eventos de otras.
    console.error(
      `[wompi webhook][BYOA] procesamiento falló (link ${link.id}, cuenta ${link.account_id}):`,
      err
    );
  }
}

async function reconcileByoaTransaction(
  db: Db,
  event: WompiEventEnvelope,
  link: ByoaLinkRow
): Promise<void> {
  const txn = (event.data as { transaction?: Record<string, unknown> })
    ?.transaction;
  if (!txn) return;
  const status = typeof txn.status === 'string' ? txn.status : '';
  if (!status) return;

  if (status === 'APPROVED') {
    await approveLink(db, link, txn);
    return;
  }

  if (status === 'PENDING') return; // transitorio: el evento final llega después

  if (status === 'VOIDED' && link.status === 'paid') {
    // `paid` es TERMINAL (espejo de la invoice voidada del flujo de
    // suscripciones): entró un VOID sobre dinero ya acreditado — no
    // se pisa, requiere decisión humana (reembolso/verificación).
    console.error(
      `[wompi webhook][BYOA][CRÍTICO] VOIDED (txn ${String(txn.id)}) sobre link ${link.id} YA PAGADO (cuenta ${link.account_id}) — paid es terminal, no se modifica; requiere revisión manual`
    );
    return;
  }

  // DECLINED / VOIDED (sobre open) / ERROR / FAILED: el link SIGUE
  // open — log estructurado con la razón para soporte/runbook.
  console.warn(
    '[wompi webhook][BYOA] transacción no aprobada; el link sigue open:',
    JSON.stringify({
      linkId: link.id,
      accountId: link.account_id,
      gatewayLinkId: link.gateway_link_id,
      status,
      reason:
        typeof txn.status_message === 'string' ? txn.status_message : null,
    })
  );
}

async function approveLink(
  db: Db,
  link: ByoaLinkRow,
  txn: Record<string, unknown>
): Promise<void> {
  // Capa 2 de idempotencia (guarda de estado sobre la fila leída).
  if (link.status !== 'open') {
    if (link.status === 'paid') {
      // Re-entrega o carrera NORMAL: ya acreditado, info y no-op.
      console.log(
        `[wompi webhook][BYOA] link ${link.id} ya está paid — no-op (sin doble notificación)`
      );
    } else {
      // L2: APPROVED sobre estado terminal NO-paid (canceled/expired):
      // entró plata real sobre un link que el negocio ya cerró —
      // espejo de la invoice voidada del flujo de suscripciones.
      // NO se marca paid; revisión manual (reembolso o reapertura).
      console.error(
        `[wompi webhook][BYOA][CRÍTICO] APPROVED (txn ${String(txn.id)}) sobre link ${link.id} en estado TERMINAL '${link.status}' (cuenta ${link.account_id}) — no se marca paid; requiere revisión manual (reembolso o reapertura)`
      );
      // No perder la plata en silencio: alerta in-app al owner con el
      // monto y nombre del link para que revise en Wompi (reembolso o
      // reapertura manual). Best-effort: nunca revierte ni bloquea.
      await notifyBusinessLate(db, link);
    }
    return;
  }

  const paidAt =
    typeof txn.finalized_at === 'string'
      ? txn.finalized_at
      : new Date().toISOString();

  // Transición condicional open → paid: si la fila ya no está open
  // (otra entrega ganó la carrera o un humano la cerró), el UPDATE
  // no matchea NINGUNA fila y los efectos de abajo NO corren.
  const { data: updated, error } = await db
    .from('payment_links')
    .update({ status: 'paid', paid_at: paidAt })
    .eq('id', link.id)
    .eq('status', 'open')
    .select('id');
  if (error) {
    // M1b: error de DB (NO carrera de 0 filas) — el pago no se
    // acreditó. Se relanza para que processByoaEvent NO marque
    // processed_at: la fila del ledger con processed_at NULL es la
    // marca que detecta el runbook T6.4 (las re-entregas del gateway
    // las bloquea la deduplicación del ledger).
    console.error(
      `[wompi webhook][BYOA][CRÍTICO] update open→paid falló por error de DB (link ${link.id}, cuenta ${link.account_id}) — processed_at queda NULL para el runbook T6.4:`,
      error
    );
    throw error;
  }
  if (!Array.isArray(updated) || updated.length === 0) {
    // Carrera legítima (otra entrega ya pagó entre el lookup y el
    // UPDATE): info, sin efectos — el ganador ya los corrió.
    console.log(
      `[wompi webhook][BYOA] link ${link.id} dejó de estar open entre el lookup y el update (carrera) — no se marca paid ni se notifica`
    );
    return;
  }

  // Rama de depósitos de agendamiento (S6): el link pertenece a una
  // cita. Confirma la cita de forma condicional y NO ejecuta los
  // efectos genéricos de cobranza (deal won, mensaje genérico, metering
  // payment_links). La deduplicación ya la dan el ledger y el UPDATE
  // condicional open→paid de arriba.
  if (link.appointment_id) {
    await confirmAppointmentFromDeposit(
      db,
      {
        ...link,
        appointment_id: link.appointment_id,
      },
      {
        paidAt,
        txnId: typeof txn.id === 'string' ? txn.id : null,
        now: new Date(),
      }
    );
    return;
  }

  // Efectos post-pago: cada uno aislado y best-effort — el dinero
  // YA está acreditado, nada de esto puede revertirlo ni bloquear
  // a los demás.
  await markDealWon(db, link);
  // L1: AWAIT (no fire-and-forget) — esto corre dentro de after() y
  // una promesa sin asentar puede morir cuando el callback termina.
  // incrementUsage nunca lanza por contrato, así que el await no
  // compromete el aislamiento.
  await incrementUsage(db, link.account_id, 'payment_links');
  const conversationId = await notifyPayer(db, link);
  await notifyBusiness(db, link, conversationId);
}

async function markDealWon(db: Db, link: ByoaLinkRow): Promise<void> {
  if (!link.deal_id) return;
  try {
    const { error } = await db
      .from('deals')
      .update({ status: 'won' })
      .eq('id', link.deal_id)
      .eq('account_id', link.account_id);
    if (error) {
      console.error(
        `[wompi webhook][BYOA] deal won falló (deal ${link.deal_id}, link ${link.id}):`,
        error
      );
    }
    // Pago confirmado → stop si deal won (T3B.5 FIX 2): cancelar los
    // recordatorios de cobranza programados. Corre aunque el update de
    // arriba haya fallado (el cliente YA pagó; seguir cobrando sería
    // peor). cancelCollectionReminders nunca lanza.
    await cancelCollectionReminders({
      db,
      accountId: link.account_id,
      dealId: link.deal_id,
      reason: 'deal_won',
    });
  } catch (err) {
    console.error(
      `[wompi webhook][BYOA] deal won lanzó (deal ${link.deal_id}):`,
      err
    );
  }
}

/**
 * Confirmación por WhatsApp al cliente pagador hacia la conversación
 * del contacto (el mismo core saliente del composer). Sin contacto
 * o sin conversación → skip con log (no creamos chats a espaldas
 * del agente, misma regla que el envío del link). Devuelve el
 * conversation_id usado para que la alerta in-app pueda linkear al
 * inbox; null si no se envió.
 */
async function notifyPayer(db: Db, link: ByoaLinkRow): Promise<string | null> {
  if (!link.contact_id) {
    console.log(
      `[wompi webhook][BYOA] link ${link.id} sin contacto — confirmación al pagador omitida`
    );
    return null;
  }
  let conversationId: string | null = null;
  try {
    const { data: conv } = await db
      .from('conversations')
      .select('id')
      .eq('contact_id', link.contact_id)
      .eq('account_id', link.account_id)
      .maybeSingle();
    conversationId = (conv?.id as string | undefined) ?? null;
    if (!conversationId) {
      console.log(
        `[wompi webhook][BYOA] contacto ${link.contact_id} sin conversación — confirmación al pagador omitida (link ${link.id})`
      );
      return null;
    }
    await sendMessageToConversation(db, link.account_id, {
      conversationId,
      messageType: 'text',
      contentText: paymentConfirmationEs(link),
      // Sistema, no un agente: sender_id NULL (como el bot).
      senderId: null,
      // Transactional post-payment confirmation: exempt from the
      // conversation over-limit block (server-side allowlist).
      bypassConversationQuota: true,
    });
    return conversationId;
  } catch (err) {
    // Meta caído no revierte un pago acreditado ni frena la alerta
    // al negocio; log rastreable con ids (L2).
    console.error(
      `[wompi webhook][BYOA] confirmación al pagador falló:`,
      JSON.stringify({
        linkId: link.id,
        accountId: link.account_id,
        conversationId,
        error: (err as Error)?.message,
      })
    );
    return conversationId;
  }
}

/** Alerta in-app de pago tardío sobre link cancelled/expired: plata
 *  real que llegó cuando el negocio ya había cerrado el link. El link NO
 *  se marca paid; el owner decide reembolso/reapertura con este aviso. */
async function notifyBusinessLate(db: Db, link: ByoaLinkRow): Promise<void> {
  try {
    const { data: account } = await db
      .from('accounts')
      .select('owner_user_id')
      .eq('id', link.account_id)
      .maybeSingle();
    const ownerId = (account as { owner_user_id?: string } | null)
      ?.owner_user_id;
    if (!ownerId) {
      console.log(
        `[wompi webhook][BYOA] cuenta ${link.account_id} sin owner — alerta de pago tardío omitida (link ${link.id})`
      );
      return;
    }
    const amount = formatCop(link.amount_cents / 100);
    const { error } = await db.from('notifications').insert({
      account_id: link.account_id,
      user_id: ownerId,
      type: 'payment_link_late_paid',
      title: t('lateTitle'),
      body: t('lateBody', { name: link.name, amount }),
      contact_id: link.contact_id,
    });
    if (error) {
      console.error(
        `[wompi webhook][BYOA] alerta de pago tardío falló (link ${link.id}):`,
        error
      );
    }
  } catch (err) {
    console.error(
      `[wompi webhook][BYOA] alerta de pago tardío lanzó (link ${link.id}):`,
      err
    );
  }
}

/** Alerta in-app al owner del negocio (notifications, mecanismo 027;
 *  molde notifyOwner de renewals.ts). Best-effort. */
async function notifyBusiness(
  db: Db,
  link: ByoaLinkRow,
  conversationId: string | null
): Promise<void> {
  try {
    const { data: account } = await db
      .from('accounts')
      .select('owner_user_id')
      .eq('id', link.account_id)
      .maybeSingle();
    const ownerId = (account as { owner_user_id?: string } | null)
      ?.owner_user_id;
    if (!ownerId) {
      console.log(
        `[wompi webhook][BYOA] cuenta ${link.account_id} sin owner — alerta in-app omitida (link ${link.id})`
      );
      return;
    }
    const amount = formatCop(link.amount_cents / 100);
    const { error } = await db.from('notifications').insert({
      account_id: link.account_id,
      user_id: ownerId,
      type: 'payment_link_paid',
      title: t('paidTitle'),
      body: t('paidBody', { name: link.name, amount }),
      contact_id: link.contact_id,
      // Deep-link al chat del pagador desde la campana (si existe).
      conversation_id: conversationId,
    });
    if (error) {
      console.error(
        `[wompi webhook][BYOA] alerta in-app falló (link ${link.id}):`,
        error
      );
    }
  } catch (err) {
    console.error(
      `[wompi webhook][BYOA] alerta in-app lanzó (link ${link.id}):`,
      err
    );
  }
}
