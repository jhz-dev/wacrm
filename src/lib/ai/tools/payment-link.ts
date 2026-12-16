// ============================================================
// tools/payment-link — la tool `create_payment_link` del bot (T4.4).
//
// Definición provider-agnostic (la serialización a cada wire format
// vive en los adapters) + executor inyectado por auto-reply en
// `GenerateArgs.executeTool`. El executor es el ÚNICO punto donde el
// modelo puede tocar dinero, así que el gating es server-side y en
// profundidad:
//
//   1. name de tool (rechazo de alucinaciones — aunque el loop ya
//      filtra, la tool se defiende sola).
//   2. Validación de args con el MISMO `parseAmountCents` / tope
//      INTEGER que la ruta HTTP (los modelos mandan strings numéricos:
//      se aceptan; decimales/negativos/huge: error ES).
//   3. `account_has_module('collections')` en CADA ejecución — fail-
//      closed: sin certeza (false, error, throw) → resultado
//      {ok:false} con error ES que el modelo comunica, NUNCA crash y
//      CERO llamada a Wompi.
//   4. Idempotencia por turno: requestId = UUID determinístico de
//      (accountId, wamid del inbound — o la conversación si no hay
//      wamid —, contact, monto y concepto). El modelo repite la misma
//      llamada ⇒ MISMO requestId ⇒ el replay del core devuelve el
//      link existente sin crear otro cobro. Args distintos ⇒ otro
//      link (es otro cobro, no una repetición).
//   5. `createCollectionLink` — el core probado de la ruta M4 — con
//      sendToChat:true (el enlace llega al chat por el core del
//      composer, no por la respuesta del modelo).
//
// Contrato de errores: todo fallo ESPERABLE vuelve como
// {ok:false, error:<ES>} — el modelo lo comunica al cliente. Solo un
// bug inesperado del core propaga, y el loop de generateReply lo
// traduce a error ES con 1 reintento máx y degrade.
// ============================================================

import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'

import { hasModule } from '@/lib/billing/subscription'
import {
  createCollectionLink,
  LINK_NAME_MAX_LENGTH,
  MAX_AMOUNT_CENTS,
  parseAmountCents,
  type CollectionLinkFailure,
} from '@/lib/collections/payment-links'
import type { ToolDefinition } from '../types'

export const PAYMENT_LINK_TOOL: ToolDefinition = {
  name: 'create_payment_link',
  description:
    'Crea un enlace de pago Wompi en pesos colombianos (COP) para cobrarle al cliente de esta conversación y se lo envía automáticamente al chat. ' +
    'Úsala solo cuando el cliente quiere pagar (o acordó un pago) y el monto está claro; no la uses para cotizar ni sin confirmación del monto. ' +
    'amount_cents es el monto ENTERO en centavos de peso: 50.000 COP = 5000000. ' +
    'Cuando el resultado tenga ok:true, confirma al cliente el monto y el enlace con naturalidad. ' +
    'Cuando tenga ok:false, comunica el error con brevedad, sin tecnicismos y sin prometer que el cobro se realizó.',
  parameters: {
    type: 'object',
    properties: {
      amount_cents: {
        type: 'integer',
        description:
          'Monto entero positivo en centavos de peso colombiano (COP). Ejemplo: 50.000 COP = 5000000.',
        minimum: 1,
        maximum: MAX_AMOUNT_CENTS,
      },
      contact_id: {
        type: 'string',
        description:
          'Opcional. Id del contacto a cobrar; por defecto se usa el contacto de esta conversación.',
      },
      name: {
        type: 'string',
        description:
          'Opcional. Concepto del cobro, visible en el enlace (ej. "Abono de diciembre").',
      },
    },
    required: ['amount_cents'],
  },
}

/** Concepto por defecto cuando el modelo no lo indica (el name viaja
 *  al checkout de Wompi — debe ser legible para el cliente). */
const DEFAULT_LINK_NAME = 'Pago por WhatsApp'

/** Resultado de tool: SIEMPRE JSON-serializable, `error` en español. */
export type PaymentLinkToolResult =
  | {
      ok: true
      url: string
      /** Monto formateado COP (ej. "$ 50.000") para que el modelo lo
        *  escriba tal cual, sin matemática propia. */
      monto: string
      enviado_al_chat: boolean
    }
  | { ok: false; error: string }

/** Contexto del turno que auto-reply inyecta en el executor. */
export interface PaymentLinkToolDeps {
  /** Cliente service-role (RLS bypaseada — la autoridad de tenancy es
    *  `createCollectionLink` + el gating por módulo de arriba). */
  db: SupabaseClient
  accountId: string
  conversationId: string
  /** Contacto dueño del turno — default cuando el modelo no pasa
    *  `contact_id`. */
  contactId: string
  /** Dueño del config de WhatsApp: auditoría del mensaje saliente. */
  senderUserId: string
  /** wamid del inbound que disparó el turno: semilla de idempotencia. */
  inboundMessageId?: string | null
  /** Guard de turno obsoleto (J2 FIX 5): el MISMO `hasNewerInbound`
    *  del dispatch — si el cliente ya mandó otro mensaje, este turno
    *  no debe crear un link ni escribir al chat (el dispatch del
    *  inbound nuevo es el dueño de la respuesta). Ausente en callers
    *  sin wamid; si el check lanza, se continúa (fail-open con warn,
    *  igual que el guard del envío normal). */
  hasNewerInbound?: () => Promise<boolean>
}

/** Semilla de idempotencia: lo que identifica unívocamente "este
 *  cobro, en este turno". */
export interface PaymentLinkRequestIdSeed {
  contactId: string
  amountCents: number
  name: string
}

/**
 * requestId determinístico (UUID shape) por turno + args. Mismo wamid
 * y mismos args ⇒ mismo UUID ⇒ el UNIQUE (account_id, request_id) de
 * 067 y el replay del core devuelven SIEMPRE el mismo link: si el
 * modelo repite la tool (round extra, retry del provider) no se duplica
 * el cobro. No es crypto-seguridad: es correlación idempotente — sha256
 * del contexto del turno, formateado como UUID para la columna.
 */
export function derivePaymentLinkRequestId(
  deps: PaymentLinkToolDeps,
  seed: PaymentLinkRequestIdSeed,
): string {
  const turnKey = deps.inboundMessageId?.trim() || `conv:${deps.conversationId}`
  const material = [
    'create_payment_link',
    deps.accountId,
    turnKey,
    seed.contactId,
    seed.amountCents,
    seed.name,
  ].join('|')
  const hex = createHash('sha256').update(material).digest('hex').slice(0, 32)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

interface DealCandidate {
  id?: unknown
  title?: unknown
  status?: unknown
  expected_close_date?: unknown
  conversation_id?: unknown
  created_at?: unknown
}

function dealTimestamp(row: DealCandidate): number {
  const raw = typeof row.created_at === 'string' ? row.created_at : ''
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : 0
}

/**
 * Resuelve el deal abierto del contacto para asociar el link creado por
 * la IA (y así programar recordatorios si el deal tiene fecha).
 *
 * Preferencia determinística, SIEMPRE acotada a la cuenta + contacto:
 *   1. deals `status='open'` con `expected_close_date` presente
 *   2. título `Lead WhatsApp` (el deal de lead del bot)
 *   3. mismo `conversation_id` del turno
 *   4. más reciente por `created_at`
 *
 * Solo devuelve el id; no expone datos de otros deals al modelo. Un
 * error de DB o un fake sin query builder → null (el link se crea
 * igual, sin deal). La tenancy se revalida de todos modos en
 * createCollectionLink (deal debe pertenecer a la cuenta Y al contacto).
 */
export async function resolvePaymentLinkDealId(
  db: SupabaseClient,
  args: { accountId: string; contactId: string; conversationId: string },
): Promise<string | null> {
  try {
    const query = db
      ?.from?.('deals')
      ?.select('id, title, status, expected_close_date, conversation_id, created_at')
      ?.eq('account_id', args.accountId)
      ?.eq('contact_id', args.contactId)
      ?.eq('status', 'open')
      ?.order('created_at', { ascending: false })
      ?.limit(20)
    if (!query) return null
    const { data, error } = await query
    if (error || !Array.isArray(data)) return null
    const candidates = (data as DealCandidate[]).filter(
      (row) =>
        typeof row?.id === 'string' &&
        row.id.length > 0 &&
        row.status === 'open',
    )
    if (candidates.length === 0) return null
    const rank = (row: DealCandidate): [number, number, number, number] => [
      typeof row.expected_close_date === 'string' && row.expected_close_date
        ? 1
        : 0,
      row.title === 'Lead WhatsApp' ? 1 : 0,
      row.conversation_id === args.conversationId ? 1 : 0,
      dealTimestamp(row),
    ]
    candidates.sort((a, b) => {
      const ra = rank(a)
      const rb = rank(b)
      for (let i = 0; i < ra.length; i += 1) {
        if (ra[i] !== rb[i]) return rb[i] - ra[i]
      }
      return 0
    })
    return candidates[0].id as string
  } catch {
    return null
  }
}

/** Monto en centavos → "$ 50.000" (es-CO, sin decimales: los centavos
 *  ya vienen enteros y el peso colombiano no usa fracción en la
 *  práctica). */
export function formatCopFromCents(amountCents: number): string {
  return new Intl.NumberFormat('es-CO', {
    style: 'currency',
    currency: 'COP',
    maximumFractionDigits: 0,
  }).format(amountCents / 100)
}

/** Traducción de los fallos esperables del core a español para el
 *  modelo (que a su vez los comunica al cliente sin tecnicismos). */
function failureResult(failure: CollectionLinkFailure): PaymentLinkToolResult {
  switch (failure.status) {
    case 'not_configured':
      return {
        ok: false,
        error:
          'No pudimos crear el enlace de pago: el negocio aún no tiene Wompi conectado. ' +
          'Informa al cliente que el pago por enlace no está disponible en este momento y ofrece que una persona del equipo lo ayude.',
      }
    case 'contact_not_found':
      return {
        ok: false,
        error:
          'El contacto indicado no existe en esta cuenta, así que no se creó el enlace. ' +
          'Responde al cliente sin prometer el cobro; una persona del equipo dará seguimiento.',
      }
    case 'conversation_not_found':
      return {
        ok: false,
        error:
          'No encontramos la conversación del contacto, así que no se creó el enlace. ' +
          'Responde al cliente sin prometer el cobro.',
      }
    case 'deal_not_found':
      return {
        ok: false,
        error:
          'El negocio asociado no existe, así que no se creó el enlace. Responde al cliente sin prometer el cobro.',
      }
    case 'gateway_error':
      return {
        ok: false,
        error:
          'Wompi rechazó la creación del enlace de pago. Informa al cliente que no pudimos generarlo en este momento y que una persona del equipo dará seguimiento.',
      }
    case 'save_failed':
      return {
        ok: false,
        error:
          'No pudimos guardar el enlace de pago creado. Informa al cliente que hubo un problema y que una persona del equipo dará seguimiento; no vuelvas a intentar crear el enlace.',
      }
    case 'invalid_amount':
    case 'amount_too_large':
      return {
        ok: false,
        error:
          'El monto es inválido: debe ser un entero positivo en centavos de peso colombiano (COP), ' +
          `como máximo ${MAX_AMOUNT_CENTS}. Pide al cliente confirmar el monto correcto.`,
      }
    case 'invalid_name':
      return {
        ok: false,
        error: 'El concepto del cobro quedó vacío y no se creó el enlace. Intenta con un concepto breve.',
      }
    case 'invalid_request_id':
      return {
        ok: false,
        error:
          'No pudimos crear el enlace por un problema interno de identificación. Intenta una vez más; si vuelve a fallar, responde al cliente sin prometer el cobro.',
      }
    default:
      return {
        ok: false,
        error:
          'No pudimos crear el enlace de pago por un problema interno. Responde al cliente sin prometer el cobro.',
      }
  }
}

/**
 * Executor de la tool — firma compatible con `ExecuteToolFn` vía
 * cierre (auto-reply hace `(name, args) => executeCreatePaymentLink(deps, name, args)`).
 * Devuelve SIEMPRE un resultado JSON-serializable; los fallos
 * esperables nunca lanzan (ver header del módulo).
 */
export async function executeCreatePaymentLink(
  deps: PaymentLinkToolDeps,
  name: string,
  args: Record<string, unknown>,
): Promise<PaymentLinkToolResult> {
  if (name !== PAYMENT_LINK_TOOL.name) {
    return {
      ok: false,
      error: `La herramienta "${name}" no existe en este negocio. Responde al cliente sin usar herramientas.`,
    }
  }

  // 1) Args: mismo validador que la ruta HTTP (entero > 0, strings de
  //    dígitos aceptados) + tope INTEGER de la columna.
  const amountCents = parseAmountCents(args.amount_cents)
  if (amountCents === null) {
    return {
      ok: false,
      error:
        'El monto es inválido: amount_cents debe ser un entero positivo en centavos de peso colombiano (COP). ' +
        'Ejemplo: 50.000 COP = 5000000. Pide al cliente confirmar el monto correcto.',
    }
  }
  if (amountCents > MAX_AMOUNT_CENTS) {
    return {
      ok: false,
      error:
        'El monto supera el máximo permitido para un solo enlace de pago. ' +
        'Sugiere al cliente dividir el cobro en varios pagos.',
    }
  }

  const contactId =
    typeof args.contact_id === 'string' && args.contact_id.trim()
      ? args.contact_id.trim()
      : deps.contactId
  // J2 FIX 3: cota dura del concepto también acá (trim + slice seco),
  // aunque el core re-aplica su propio tope — la semilla de idempotencia
  // debe usar el name EFECTIVO, no el crudo del modelo.
  const linkName = (
    typeof args.name === 'string' && args.name.trim()
      ? args.name.trim()
      : DEFAULT_LINK_NAME
  ).slice(0, LINK_NAME_MAX_LENGTH)

  // 2) Gating server-side, fail-closed: sin módulo (o sin certeza) la
  //    tool no existe — error ES que el modelo comunica, cero Wompi.
  let allowed = false
  try {
    allowed = await hasModule(deps.accountId, 'collections')
  } catch (err) {
    console.error(
      '[ai tools] account_has_module lanzó en create_payment_link (fail-closed):',
      err instanceof Error ? err.message : err,
    )
  }
  if (!allowed) {
    return {
      ok: false,
      error:
        'La función de cobranza no está habilitada para este negocio, así que no puedes generar enlaces de pago. ' +
        'Informa al cliente con naturalidad que el pago por enlace no está disponible en este momento y ofrece que una persona del equipo lo ayude.',
    }
  }

  // 2b) Turno obsoleto (J2 FIX 5): si el cliente ya mandó un mensaje
  //     más nuevo, NO creamos el link ni escribimos al chat — el
  //     dispatch de ese inbound nuevo es el dueño del turno y un link
  //     fuera de orden sería ruido (o peor, un cobro que el cliente
  //     ya no espera). Fail-open con warn: si el check revienta,
  //     mismo contrato que el guard del envío normal del dispatch.
  if (deps.hasNewerInbound) {
    let stale = false
    try {
      stale = await deps.hasNewerInbound()
    } catch (err) {
      console.warn(
        '[ai tools] hasNewerInbound falló en create_payment_link (se continúa):',
        err instanceof Error ? err.message : err,
      )
    }
    if (stale) {
      return {
        ok: false,
        error:
          'El turno quedó obsoleto: el cliente envió un mensaje más nuevo y por eso NO se creó ningún enlace de pago ni se envió nada al chat. ' +
          'No menciones el enlace; responde únicamente a lo que el turno nuevo necesite.',
      }
    }
  }

  // 3) Idempotencia por turno + 4) el core probado de la ruta M4.
  const requestId = derivePaymentLinkRequestId(deps, {
    contactId,
    amountCents,
    name: linkName,
  })
  const dealId = await resolvePaymentLinkDealId(deps.db, {
    accountId: deps.accountId,
    contactId,
    conversationId: deps.conversationId,
  })

  const result = await createCollectionLink({
    db: deps.db,
    accountId: deps.accountId,
    contactId,
    dealId,
    conversationId: deps.conversationId,
    amountCents,
    name: linkName,
    requestId,
    sendToChat: true,
    senderUserId: deps.senderUserId,
  })

  switch (result.status) {
    case 'created':
    case 'replayed':
      return {
        ok: true,
        url: result.url,
        monto: formatCopFromCents(amountCents),
        enviado_al_chat: result.sent,
      }
    default:
      // El default excluye created/replayed del union — sin casts.
      return failureResult(result)
  }
}
