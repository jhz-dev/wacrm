// ============================================================
// tools/scheduling — las 7 tools de agendamiento del bot (M5/S2).
//
// Mismo contrato que tools/payment-link:
//   - Schemas JSON mínimos + descripciones que guían al modelo.
//   - Gating server-side fail-closed en CADA ejecución
//     (scheduling_enabled + hasModule('scheduling') fail-closed).
//   - Contexto forzado del turno: accountId/contactId/conversationId
//     vienen de deps (nunca del modelo). Citas de otro contacto o de
//     otra cuenta se rechazan con error genérico sin fuga.
//   - Idempotencia determinística por wamid + args vía
//     deriveSchedulingRequestId (UUID sha256) → replay del RPC devuelve
//     la misma cita y el side effect (confirmación WhatsApp/metering)
//     no se repite.
//   - Turno obsoleto (hasNewerInbound) → {ok:false, error ES} antes de
//     cualquier escritura o envío.
//   - Fallos esperables SIEMPRE {ok:false, error en español accionable};
//     nunca se propaga stack al modelo ni se filtran notas PHI.
//   - Confirmación canónica determinística post-commit best-effort:
//     un fallo de Meta no revierte la cita.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { incrementUsage } from '@/lib/billing/usage'
import {
  bookAppointment,
  cancelAppointment,
  createHold,
  deriveSchedulingRequestId,
  getAvailability,
  listMyAppointments,
  rescheduleAppointment,
  schedulingErrorMessage,
} from '@/lib/scheduling/booking'
import { isSchedulingAvailable } from '@/lib/scheduling/gate'
import type { FeatureFlagChecker } from '@/lib/feature-flags/server'
import {
  buildBookingConfirmationMessage,
  buildCancelConfirmationMessage,
  buildRescheduleConfirmationMessage,
  formatCopFromCents,
  sendSchedulingMessage,
} from '@/lib/scheduling/notifications'
import { buildPortalUrlForAppointment } from '@/lib/scheduling/portal-token'
import { getSchedulingService, listSchedulingServices } from '@/lib/scheduling/services'
import { getSchedulingSettings } from '@/lib/scheduling/settings'
import { getSchedulingStaff, listSchedulingStaff } from '@/lib/scheduling/staff'
import {
  formatLocalDateTime,
  formatScheduleNowContext,
  isValidTimeZone,
  parseLocalDateString,
  parseSchedulingInstant,
  wallClockParts,
  weekdayNameEs,
} from '@/lib/scheduling/time'
import {
  DEFAULT_SCHEDULING_TIMEZONE,
  type AvailabilityResult,
  type BookingErrorCode,
  type LocationMode,
  type SchedulingService,
  type SchedulingSettings,
  type SchedulingStaff,
} from '@/lib/scheduling/types'
import type { ToolDefinition } from '../types'

export const SCHEDULING_TOOL_NAMES = [
  'list_services',
  'get_availability',
  'create_appointment_hold',
  'book_appointment',
  'reschedule_appointment',
  'cancel_appointment',
  'list_my_appointments',
] as const

export type SchedulingToolName = (typeof SCHEDULING_TOOL_NAMES)[number]

const NAMES_SET: ReadonlySet<string> = new Set(SCHEDULING_TOOL_NAMES)

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const MAX_LIST_SERVICES = 30
const MAX_LIST_NOTES_LENGTH = 500
const MAX_CANCEL_REASON_LENGTH = 200
const MAX_AVAILABILITY_DAYS = 7
const MAX_AVAILABILITY_SLOTS = 20

const MODALITY_LABELS: Record<LocationMode, string> = {
  in_person: 'presencial',
  virtual: 'virtual',
  phone: 'teléfono',
  other: 'otro',
}

export const SCHEDULING_TOOLS: ToolDefinition[] = [
  {
    name: 'list_services',
    description:
      'Lista los servicios de agendamiento activos del negocio con su id, duración, precio y modalidad. ' +
      'Úsala para identificar el service_id correcto antes de consultar disponibilidad; nunca inventes servicios ni ids.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'get_availability',
    description:
      'Consulta horarios REALMENTE disponibles para un servicio en una fecha o rango de hasta 7 días. ' +
      'Devuelve como máximo 20 slots ordenados (starts_at ISO UTC, start_local, staff_id, staff_name). ' +
      'Nunca inventes horarios: ofrece al cliente como máximo 3 opciones devueltas por esta herramienta.',
    parameters: {
      type: 'object',
      properties: {
        service_id: {
          type: 'string',
          description: 'UUID del servicio (obtenido con list_services).',
        },
        date: {
          type: 'string',
          description:
            'Fecha local del negocio YYYY-MM-DD (la fecha actual y la zona horaria se indican en el system prompt).',
        },
        to_date: {
          type: 'string',
          description:
            'Opcional; fecha local final inclusiva YYYY-MM-DD. El rango máximo es de 7 días.',
        },
        staff_id: {
          type: 'string',
          description: 'Opcional UUID del profesional específico.',
        },
      },
      required: ['service_id', 'date'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_appointment_hold',
    description:
      'Crea un bloqueo temporal (hold) del horario por pocos minutos mientras el cliente decide. ' +
      'Úsala solo si el cliente duda y quieres reservar el cupo por el TTL configurado; no confirma la cita. ' +
      'Si devuelve ok:false, comunica el error en español y vuelve a consultar get_availability.',
    parameters: {
      type: 'object',
      properties: {
        service_id: {
          type: 'string',
          description: 'UUID del servicio.',
        },
        staff_id: {
          type: 'string',
          description: 'UUID del profesional devuelto por get_availability.',
        },
        starts_at: {
          type: 'string',
          description:
            'Inicio ISO 8601 devuelto por get_availability (idealmente con offset/Z); si viene sin offset se interpreta en la zona horaria del negocio.',
        },
      },
      required: ['service_id', 'staff_id', 'starts_at'],
      additionalProperties: false,
    },
  },
  {
    name: 'book_appointment',
    description:
      'Confirma y crea la cita del cliente y envía la confirmación determinística al chat. ' +
      'SOLO llama con confirmed:true después de mostrar al cliente el resumen (servicio, fecha, hora local, valor y política) y recibir su confirmación explícita. ' +
      'Si ok:true, usa el resumen y datos devueltos como verdad para responder; si ok:false, comunica el error en español y NO afirmes que la cita quedó agendada.',
    parameters: {
      type: 'object',
      properties: {
        service_id: {
          type: 'string',
          description: 'UUID del servicio.',
        },
        staff_id: {
          type: 'string',
          description: 'UUID del profesional devuelto por get_availability.',
        },
        starts_at: {
          type: 'string',
          description:
            'Inicio ISO 8601 devuelto por get_availability (idealmente con offset/Z); si viene sin offset se interpreta en la zona horaria del negocio.',
        },
        hold_id: {
          type: 'string',
          description:
            'Opcional. UUID del hold devuelto por create_appointment_hold para este mismo servicio, profesional y horario.',
        },
        notes: {
          type: 'string',
          maxLength: MAX_LIST_NOTES_LENGTH,
          description:
            'Opcional, máximo 500 caracteres. Solo notas operativas breves; NO guardes datos clínicos ni médicos.',
        },
        confirmed: {
          type: 'boolean',
          description:
            'Debe ser true SOLO si ya mostraste al cliente el resumen (servicio, fecha, hora local, valor) y el cliente confirmó explícitamente.',
        },
      },
      required: ['service_id', 'staff_id', 'starts_at', 'confirmed'],
      additionalProperties: false,
    },
  },
  {
    name: 'reschedule_appointment',
    description:
      'Reagenda una cita confirmada del contacto de esta conversación a un nuevo horario disponible. ' +
      'Primero identifica la cita con list_my_appointments, consulta el nuevo horario con get_availability y confirma el resumen con el cliente. ' +
      'Solo llama con confirmed:true tras la confirmación explícita del cliente; respeta la ventana de política.',
    parameters: {
      type: 'object',
      properties: {
        appointment_id: {
          type: 'string',
          description: 'UUID de la cita devuelto por list_my_appointments.',
        },
        new_starts_at: {
          type: 'string',
          description:
            'Nuevo inicio ISO 8601 devuelto por get_availability (idealmente con offset/Z); si viene sin offset se interpreta en la zona horaria del negocio.',
        },
        new_staff_id: {
          type: 'string',
          description: 'Opcional UUID del nuevo profesional; por defecto se conserva el actual.',
        },
        confirmed: {
          type: 'boolean',
          description:
            'Debe ser true SOLO si ya mostraste al cliente el nuevo resumen (servicio, fecha, hora local, valor) y el cliente confirmó explícitamente.',
        },
      },
      required: ['appointment_id', 'new_starts_at', 'confirmed'],
      additionalProperties: false,
    },
  },
  {
    name: 'cancel_appointment',
    description:
      'Cancela una cita del contacto de esta conversación. ' +
      'Primero identifica la cita con list_my_appointments y confirma la intención con el cliente. ' +
      'Si está dentro de la ventana de política devuelve ok:false: explica la política y ofrece pasar con una persona del negocio.',
    parameters: {
      type: 'object',
      properties: {
        appointment_id: {
          type: 'string',
          description: 'UUID de la cita devuelto por list_my_appointments.',
        },
        reason: {
          type: 'string',
          maxLength: MAX_CANCEL_REASON_LENGTH,
          description: 'Opcional. Motivo breve de cancelación (máximo 200 caracteres).',
        },
      },
      required: ['appointment_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_my_appointments',
    description:
      'Lista las próximas citas activas (máximo 5) del contacto de esta conversación, con appointment_id, servicio, profesional, hora local y si se puede cancelar o reagendar. ' +
      'Úsala antes de reagendar o cancelar para identificar la cita correcta.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
]

/** Contexto del turno que inyecta el pipeline (auto_reply). */
export interface SchedulingToolDeps {
  db: SupabaseClient
  accountId: string
  conversationId: string
  contactId: string
  senderUserId: string
  inboundMessageId?: string | null
  hasNewerInbound?: () => Promise<boolean>
  /** Inyectable en tests. */
  now?: Date
  /** Inyectable en tests (default process.env). */
  env?: NodeJS.ProcessEnv
  /** Inyectable en tests (default hasModule de billing). */
  hasModule?: (accountId: string, module: 'scheduling') => Promise<boolean>
  /** Injectable flag checker for tests (default server feature flags). */
  isEnabled?: FeatureFlagChecker
}

export type SchedulingToolResult =
  | { ok: true; [key: string]: unknown }
  | { ok: false; error: string }

export interface SchedulingPromptContext {
  timezone: string
  nowContext: string
  configured: boolean
}

// ------------------------------------------------------------
// Cheap configuration check + prompt date context
// ------------------------------------------------------------

/**
 * Devuelve el contexto de fecha/hora del negocio solo si hay al menos
 * un servicio activo (y settings legibles). Fail-closed: cualquier
 * error de DB devuelve null y el pipeline NO ofrece las tools.
 */
export async function loadSchedulingContext(
  db: SupabaseClient,
  accountId: string,
  now: Date = new Date(),
): Promise<SchedulingPromptContext | null> {
  try {
    const services = await listSchedulingServices(db, accountId, {
      activeOnly: true,
    })
    if (!services || services.length === 0) return null
    const settings = await getSchedulingSettings(db, accountId)
    const timezone = isValidTimeZone(settings.timezone)
      ? settings.timezone
      : DEFAULT_SCHEDULING_TIMEZONE
    return {
      timezone,
      nowContext: formatScheduleNowContext(now, timezone),
      configured: true,
    }
  } catch (err) {
    console.error(
      '[ai tools] scheduling context load failed (fail-closed):',
      err instanceof Error ? err.message : 'unknown',
    )
    return null
  }
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

function fail(error: string): SchedulingToolResult {
  return { ok: false, error }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function uuidArg(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return UUID_RE.test(trimmed) ? trimmed : null
}

function optionalUuidArg(
  value: unknown,
): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: null }
  if (typeof value === 'string' && value.trim() === '') {
    return { ok: true, value: null }
  }
  const parsed = uuidArg(value)
  if (!parsed) return { ok: false }
  return { ok: true, value: parsed }
}

function safeTimezone(timezone: string | null | undefined): string {
  return timezone && isValidTimeZone(timezone)
    ? timezone
    : DEFAULT_SCHEDULING_TIMEZONE
}

function formatIsoLocal(
  iso: string | null | undefined,
  timezone: string,
): string {
  if (!iso) return ''
  const instant = new Date(iso)
  if (Number.isNaN(instant.getTime())) return ''
  try {
    return formatLocalDateTime(instant, safeTimezone(timezone))
  } catch {
    return ''
  }
}

function parseInstantArg(
  value: unknown,
  timezone: string,
): { ok: true; instant: Date } | { ok: false; error: string } {
  if (typeof value !== 'string' || value.trim() === '') {
    return {
      ok: false,
      error:
        'El horario solicitado no es válido. Usa una fecha ISO 8601 (por ejemplo, la devuelta por get_availability).',
    }
  }
  const instant = parseSchedulingInstant(value, safeTimezone(timezone))
  if (!instant) {
    return {
      ok: false,
      error:
        'El horario solicitado no es válido. Usa una fecha ISO 8601 (por ejemplo, la devuelta por get_availability con offset o Z).',
    }
  }
  return { ok: true, instant }
}

function daysBetweenDates(
  from: { year: number; month: number; day: number },
  to: { year: number; month: number; day: number },
): number {
  const fromMs = Date.UTC(from.year, from.month - 1, from.day)
  const toMs = Date.UTC(to.year, to.month - 1, to.day)
  return Math.round((toMs - fromMs) / 86_400_000)
}

async function ensureSchedulingAllowed(
  deps: SchedulingToolDeps,
): Promise<SchedulingToolResult | null> {
  if (
    !deps.accountId?.trim() ||
    !deps.conversationId?.trim() ||
    !deps.contactId?.trim()
  ) {
    return fail(
      'No hay contexto suficiente de la conversación para operar el agendamiento. Responde al cliente sin prometer citas.',
    )
  }
  let allowed = false
  try {
    allowed = await isSchedulingAvailable(deps.accountId, {
      ...(deps.hasModule ? { hasModule: deps.hasModule } : {}),
      ...(deps.isEnabled ? { isEnabled: deps.isEnabled } : {}),
    })
  } catch {
    allowed = false
  }
  if (!allowed) {
    return fail(
      'La función de agendamiento no está habilitada para este negocio, así que no puedes consultar ni agendar citas. ' +
        'Informa al cliente con naturalidad que el agendamiento no está disponible en este momento y ofrece que una persona del equipo lo ayude.',
    )
  }
  return null
}

async function staleTurnFailure(
  deps: SchedulingToolDeps,
): Promise<SchedulingToolResult | null> {
  if (!deps.hasNewerInbound) return null
  let stale = false
  try {
    stale = await deps.hasNewerInbound()
  } catch (err) {
    console.warn(
      '[ai tools] hasNewerInbound falló en scheduling (se continúa):',
      err instanceof Error ? err.message : err,
    )
  }
  if (!stale) return null
  return fail(
    'El turno quedó obsoleto: el cliente envió un mensaje más nuevo y por eso NO se realizó ninguna acción de agendamiento ni se envió nada al chat. ' +
      'No menciones citas ni horarios; responde únicamente a lo que el turno nuevo necesite.',
  )
}

function requestIdFor(
  deps: SchedulingToolDeps,
  tool: SchedulingToolName,
  args: Record<string, unknown>,
): string {
  return deriveSchedulingRequestId({
    accountId: deps.accountId,
    inboundMessageId: deps.inboundMessageId ?? null,
    conversationId: deps.conversationId ?? null,
    contactId: deps.contactId ?? null,
    tool,
    args,
  })
}

// Side effects per turn deps object: confirmation send + metering run
// once per idempotency key even if the model repeats the exact call.
const sideEffectsByDeps = new WeakMap<SchedulingToolDeps, Map<string, boolean>>()

function sideEffectsFor(deps: SchedulingToolDeps): Map<string, boolean> {
  let map = sideEffectsByDeps.get(deps)
  if (!map) {
    map = new Map<string, boolean>()
    sideEffectsByDeps.set(deps, map)
  }
  return map
}

function mapBookingFailure(code: string): SchedulingToolResult {
  const base = schedulingErrorMessage(code)
  switch (code as BookingErrorCode) {
    case 'slot_taken':
      return fail(
        'Ese horario acaba de ocuparse; consulta otras opciones con get_availability y confirma un nuevo horario con el cliente.',
      )
    case 'hold_expired':
      return fail(
        'El bloqueo temporal expiró; consulta nuevamente la disponibilidad con get_availability, confirma un nuevo horario con el cliente y vuelve a intentar.',
      )
    case 'hold_not_found':
    case 'hold_mismatch':
      return fail(
        `${base} Vuelve a consultar get_availability y confirma el horario con el cliente antes de intentar de nuevo.`,
      )
    case 'policy_window':
      return fail(
        'La cita está dentro de la ventana de política y ya no se puede modificar por este canal; comunícate con el negocio o pide a una persona del equipo que ayude.',
      )
    case 'calendar_unavailable':
      return fail(
        `${base} Ofrece otro profesional u horario, o pide que una persona del equipo ayude.`,
      )
    case 'deposit_unavailable':
      return fail(
        `${base} No afirmes que la cita quedó agendada; informa al cliente que el abono en línea no está disponible y ofrece que una persona del equipo ayude.`,
      )
    case 'deposit_link_failed':
      return fail(
        `${base} No afirmes que la cita quedó agendada; ofrece que una persona del equipo ayude o reintenta.`,
      )
    case 'not_found':
      return fail(
        'La cita no existe o no está disponible para este contacto; no se realizó ningún cambio.',
      )
    case 'min_notice':
    case 'max_future':
    case 'outside_availability':
    case 'time_off':
      return fail(
        `${base} Consulta otras opciones con get_availability y no afirmes que la cita quedó agendada.`,
      )
    default:
      return fail(
        `${base} No afirmes que la cita quedó agendada o modificada; ofrece ayuda humana si es necesario.`,
      )
  }
}

function mapAvailabilityFailure(
  result: Extract<AvailabilityResult, { ok: false }>,
): SchedulingToolResult {
  switch (result.error_code) {
    case 'service_not_found':
      return fail(
        'El servicio no existe o no está disponible. Usa list_services para obtener un service_id válido y no inventes servicios.',
      )
    case 'service_inactive':
      return fail(
        'El servicio no está activo. Usa list_services para ver los servicios disponibles.',
      )
    case 'staff_not_found':
      return fail(
        'El profesional no existe o no está disponible para este servicio. Consulta get_availability sin staff_id o con otro profesional.',
      )
    case 'no_staff':
      return fail(
        'No hay profesionales disponibles para este servicio en este momento. Ofrece que una persona del equipo ayude.',
      )
    case 'date_in_past':
      return fail(
        'No se puede consultar disponibilidad en fechas pasadas. Usa la fecha actual indicada en el contexto y fechas futuras.',
      )
    case 'range_too_long':
      return fail(
        'El rango de fechas es demasiado largo; puedes consultar como máximo 7 días.',
      )
    case 'invalid_range':
      return fail(
        'El rango de fechas no es válido. Usa fechas locales YYYY-MM-DD con to_date igual o posterior a date.',
      )
    case 'calendar_unavailable':
      return fail(
        `${result.error} Ofrece otro profesional u horario, o pide que una persona del equipo ayude.`,
      )
    case 'classes_not_supported':
      return fail(
        'Las citas con cupo para clases no están disponibles todavía. Ofrece que una persona del equipo ayude.',
      )
    default:
      return fail(
        'No se pudo consultar la disponibilidad en este momento. No inventes horarios; pide que una persona del equipo ayude.',
      )
  }
}

interface SettingsLoadOk {
  ok: true
  settings: SchedulingSettings
}
interface SettingsLoadFail {
  ok: false
  error: string
}

async function loadSettings(
  deps: SchedulingToolDeps,
): Promise<SettingsLoadOk | SettingsLoadFail> {
  try {
    const settings = await getSchedulingSettings(deps.db, deps.accountId)
    return { ok: true, settings }
  } catch {
    return {
      ok: false,
      error:
        'No se pudo leer la configuración de agendamiento; no se realizó ninguna acción. Responde al cliente sin prometer la cita y ofrece que una persona del equipo lo ayude.',
    }
  }
}

async function loadServiceBrief(
  deps: SchedulingToolDeps,
  serviceId: string,
): Promise<SchedulingService | null> {
  try {
    return await getSchedulingService(deps.db, deps.accountId, serviceId)
  } catch {
    return null
  }
}

async function loadStaffBrief(
  deps: SchedulingToolDeps,
  staffId: string,
): Promise<SchedulingStaff | null> {
  try {
    return await getSchedulingStaff(deps.db, deps.accountId, staffId)
  } catch {
    return null
  }
}

interface OwnedAppointmentRow {
  id: string
  account_id: string
  contact_id: string
  service_id: string
  staff_id: string
  starts_at: string
  ends_at: string
  timezone: string | null
  status: string
  price_cents: number | null
}

async function loadOwnedAppointment(
  deps: SchedulingToolDeps,
  appointmentId: string,
): Promise<
  | { ok: true; appointment: OwnedAppointmentRow }
  | { ok: false; failure: SchedulingToolResult }
> {
  const { data, error } = await deps.db
    .from('appointments')
    .select(
      'id, account_id, contact_id, service_id, staff_id, starts_at, ends_at, timezone, status, price_cents',
    )
    .eq('account_id', deps.accountId)
    .eq('id', appointmentId)
    .maybeSingle()
  if (error) {
    console.error(
      '[ai tools] appointment ownership lookup failed:',
      error.code ?? 'db_error',
    )
    return {
      ok: false,
      failure: fail(
        'No se pudo consultar la cita en este momento; no se realizó ningún cambio. Responde al cliente sin prometer cambios.',
      ),
    }
  }
  const row = (data as OwnedAppointmentRow | null) ?? null
  if (!row || row.contact_id !== deps.contactId) {
    return {
      ok: false,
      failure: fail(
        'La cita no existe o no pertenece a este contacto; no se realizó ningún cambio.',
      ),
    }
  }
  return { ok: true, appointment: row }
}

function durationFromRange(startsAt: string, endsAt: string): number {
  const startMs = Date.parse(startsAt)
  const endMs = Date.parse(endsAt)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return 0
  }
  return Math.round((endMs - startMs) / 60_000)
}

// ------------------------------------------------------------
// Tool handlers
// ------------------------------------------------------------

async function handleListServices(
  deps: SchedulingToolDeps,
): Promise<SchedulingToolResult> {
  let services: SchedulingService[]
  let staff: SchedulingStaff[]
  try {
    ;[services, staff] = await Promise.all([
      listSchedulingServices(deps.db, deps.accountId, { activeOnly: true }),
      listSchedulingStaff(deps.db, deps.accountId, { activeOnly: true }),
    ])
  } catch {
    return fail(
      'No se pudieron cargar los servicios en este momento. No inventes servicios; pide que una persona del equipo ayude.',
    )
  }

  const activeStaffIds = new Set(staff.filter((s) => s.active).map((s) => s.id))
  const { data: assignmentRows, error: assignmentsError } = await deps.db
    .from('scheduling_service_staff')
    .select('service_id, staff_id')
    .eq('account_id', deps.accountId)
  if (assignmentsError) {
    console.error(
      '[ai tools] scheduling service staff lookup failed:',
      assignmentsError.code ?? 'db_error',
    )
    return fail(
      'No se pudieron cargar los servicios en este momento. No inventes servicios; pide que una persona del equipo ayude.',
    )
  }
  const staffByService = new Map<string, Set<string>>()
  for (const row of (assignmentRows ?? []) as Array<{
    service_id?: string
    staff_id?: string
  }>) {
    if (!row.service_id || !row.staff_id) continue
    if (!activeStaffIds.has(row.staff_id)) continue
    const set = staffByService.get(row.service_id) ?? new Set<string>()
    set.add(row.staff_id)
    staffByService.set(row.service_id, set)
  }

  const servicios = services
    .filter(
      (service) =>
        service.active && (staffByService.get(service.id)?.size ?? 0) > 0,
    )
    .slice(0, MAX_LIST_SERVICES)
    .map((service) => {
      const location = service.location_text?.trim()
      return {
        id: service.id,
        nombre: service.name,
        duracion_min: service.duration_min,
        precio_cop:
          service.price_cents === null
            ? null
            : Math.round(service.price_cents / 100),
        ...(service.price_cents !== null
          ? { precio_label: formatCopFromCents(service.price_cents) }
          : {}),
        modalidad: MODALITY_LABELS[service.location_mode] ?? 'otro',
        ...(location ? { ubicacion: location } : {}),
        requiere_abono: service.deposit_required === true,
      }
    })

  return { ok: true, servicios }
}

async function handleGetAvailability(
  deps: SchedulingToolDeps,
  args: Record<string, unknown>,
): Promise<SchedulingToolResult> {
  const serviceId = uuidArg(args.service_id)
  if (!serviceId) {
    return fail(
      'service_id debe ser un UUID válido del servicio. Usa list_services para obtenerlo y no inventes ids.',
    )
  }
  const date = typeof args.date === 'string' ? args.date.trim() : ''
  const parsedDate = parseLocalDateString(date)
  if (!parsedDate) {
    return fail(
      'La fecha no es válida. Usa el formato local YYYY-MM-DD (por ejemplo 2026-12-18).',
    )
  }

  let toDate: string | undefined
  if (args.to_date !== undefined && args.to_date !== null) {
    if (typeof args.to_date !== 'string') {
      return fail(
        'to_date no es válida. Usa el formato local YYYY-MM-DD.',
      )
    }
    const candidate = args.to_date.trim()
    if (candidate !== '') {
      const parsedTo = parseLocalDateString(candidate)
      if (!parsedTo) {
        return fail(
          'to_date no es válida. Usa el formato local YYYY-MM-DD.',
        )
      }
      const diff = daysBetweenDates(parsedDate, parsedTo)
      if (diff < 0) {
        return fail(
          'El rango de fechas no es válido: to_date debe ser igual o posterior a date.',
        )
      }
      if (diff + 1 > MAX_AVAILABILITY_DAYS) {
        return fail(
          'El rango de fechas es demasiado largo; puedes consultar como máximo 7 días.',
        )
      }
      toDate = candidate
    }
  }

  let staffId: string | undefined
  if (args.staff_id !== undefined && args.staff_id !== null) {
    const parsedStaff = optionalUuidArg(args.staff_id)
    if (!parsedStaff.ok) {
      return fail(
        'staff_id debe ser un UUID válido del profesional. Omítelo para ver todos los profesionales disponibles.',
      )
    }
    if (parsedStaff.value) staffId = parsedStaff.value
  }

  const now = deps.now ?? new Date()
  const result = await getAvailability(deps.db, {
    accountId: deps.accountId,
    serviceId,
    date,
    ...(toDate ? { toDate } : {}),
    ...(staffId ? { staffId } : {}),
    now,
    maxRangeDays: MAX_AVAILABILITY_DAYS,
    maxSlots: MAX_AVAILABILITY_SLOTS,
  })
  if (!result.ok) return mapAvailabilityFailure(result)

  const timezone = safeTimezone(result.timezone)
  let fechaActual = ''
  try {
    const parts = wallClockParts(now, timezone)
    fechaActual = `${parts.date} ${parts.time} ${weekdayNameEs(parts.weekday)}`
  } catch {
    fechaActual = ''
  }

  return {
    ok: true,
    timezone,
    fecha_actual: fechaActual,
    slots: result.slots.map((slot) => ({
      starts_at: slot.starts_at,
      start_local: slot.start_local,
      local_date: slot.local_date,
      local_time: slot.local_time,
      staff_id: slot.staff_id,
      staff_name: slot.staff_name,
    })),
    truncated: result.truncated,
    total_mostrados: result.slots.length,
  }
}

async function handleCreateHold(
  deps: SchedulingToolDeps,
  args: Record<string, unknown>,
): Promise<SchedulingToolResult> {
  const serviceId = uuidArg(args.service_id)
  if (!serviceId) {
    return fail(
      'service_id debe ser un UUID válido del servicio. Usa list_services para obtenerlo.',
    )
  }
  const staffId = uuidArg(args.staff_id)
  if (!staffId) {
    return fail(
      'staff_id debe ser un UUID válido del profesional devuelto por get_availability.',
    )
  }
  const settingsRes = await loadSettings(deps)
  if (!settingsRes.ok) return fail(settingsRes.error)
  const timezone = safeTimezone(settingsRes.settings.timezone)
  const parsedStart = parseInstantArg(args.starts_at, timezone)
  if (!parsedStart.ok) return fail(parsedStart.error)
  const startsAtIso = parsedStart.instant.toISOString()
  const now = deps.now ?? new Date()

  const idempotencyKey = requestIdFor(deps, 'create_appointment_hold', {
    service_id: serviceId,
    staff_id: staffId,
    starts_at: startsAtIso,
  })

  const result = await createHold(deps.db, {
    accountId: deps.accountId,
    serviceId,
    staffId,
    startsAt: startsAtIso,
    contactId: deps.contactId,
    conversationId: deps.conversationId,
    source: 'ai',
    idempotencyKey,
    now,
  })
  if (!result.ok) return mapBookingFailure(result.errorCode)

  const [service, staff] = await Promise.all([
    loadServiceBrief(deps, serviceId),
    loadStaffBrief(deps, staffId),
  ])
  const expiresAt = result.expiresAt || ''
  return {
    ok: true,
    hold_id: result.appointmentId,
    expires_at: expiresAt,
    expires_at_local: formatIsoLocal(expiresAt, timezone),
    duracion_min: service?.duration_min ?? 0,
    servicio: service?.name ?? '',
    staff_name: staff?.name ?? '',
    inicio_local: formatIsoLocal(startsAtIso, timezone),
    timezone,
  }
}

async function handleBookAppointment(
  deps: SchedulingToolDeps,
  args: Record<string, unknown>,
): Promise<SchedulingToolResult> {
  if (args.confirmed !== true) {
    return fail(
      'Antes de agendar debes mostrar al cliente el resumen (servicio, fecha, hora y valor) y obtener su confirmación; luego llama de nuevo con confirmed:true.',
    )
  }
  const serviceId = uuidArg(args.service_id)
  if (!serviceId) {
    return fail(
      'service_id debe ser un UUID válido del servicio. Usa list_services para obtenerlo.',
    )
  }
  const staffId = uuidArg(args.staff_id)
  if (!staffId) {
    return fail(
      'staff_id debe ser un UUID válido del profesional devuelto por get_availability.',
    )
  }

  let holdId: string | null = null
  if (args.hold_id !== undefined && args.hold_id !== null) {
    if (typeof args.hold_id === 'string' && args.hold_id.trim() === '') {
      holdId = null
    } else {
      const parsedHold = uuidArg(args.hold_id)
      if (!parsedHold) {
        return fail(
          'hold_id debe ser un UUID válido devuelto por create_appointment_hold.',
        )
      }
      holdId = parsedHold
    }
  }

  let notes: string | null = null
  if (args.notes !== undefined && args.notes !== null) {
    if (typeof args.notes !== 'string') {
      return fail(
        'Las notas de la cita deben ser texto breve. No incluyas datos clínicos ni médicos.',
      )
    }
    const trimmed = args.notes.trim()
    if (trimmed.length > MAX_LIST_NOTES_LENGTH) {
      return fail(
        `Las notas de la cita no pueden superar ${MAX_LIST_NOTES_LENGTH} caracteres. Pide un resumen operativo breve y no incluyas datos clínicos ni médicos.`,
      )
    }
    notes = trimmed || null
  }

  const settingsRes = await loadSettings(deps)
  if (!settingsRes.ok) return fail(settingsRes.error)
  const settings = settingsRes.settings
  const timezone = safeTimezone(settings.timezone)
  const parsedStart = parseInstantArg(args.starts_at, timezone)
  if (!parsedStart.ok) return fail(parsedStart.error)
  const startsAtIso = parsedStart.instant.toISOString()
  const now = deps.now ?? new Date()

  const idempotencyKey = requestIdFor(deps, 'book_appointment', {
    service_id: serviceId,
    staff_id: staffId,
    starts_at: startsAtIso,
    hold_id: holdId,
    notes,
  })

  const result = await bookAppointment(deps.db, {
    accountId: deps.accountId,
    contactId: deps.contactId,
    conversationId: deps.conversationId,
    serviceId,
    staffId,
    startsAt: startsAtIso,
    holdId,
    source: 'ai',
    notes,
    idempotencyKey,
    now,
    ...(deps.isEnabled ? { depositDeps: { isEnabled: deps.isEnabled } } : {}),
  })
  if (!result.ok) return mapBookingFailure(result.errorCode)

  const [service, staff] = await Promise.all([
    loadServiceBrief(deps, serviceId),
    loadStaffBrief(deps, staffId),
  ])
  const resultTimezone = safeTimezone(result.timezone || timezone)
  const resultStartsAt = result.startsAt || startsAtIso
  const serviceName = service?.name ?? ''
  const staffName = staff?.name ?? ''
  const durationMin =
    service?.duration_min ??
    durationFromRange(resultStartsAt, result.endsAt || '')
  const localStart = formatIsoLocal(resultStartsAt, resultTimezone)
  const priceLabel =
    result.priceCents !== null && result.priceCents !== undefined
      ? formatCopFromCents(result.priceCents)
      : null
  const portalUrl = buildPortalUrlForAppointment({
    accountId: deps.accountId,
    appointmentId: result.appointmentId,
    startsAt: resultStartsAt,
    portalEnabled: settings.portal_enabled,
    now,
    env: deps.env,
  })
  const resumen = buildBookingConfirmationMessage({
    serviceName,
    staffName,
    startsAt: resultStartsAt,
    timezone: resultTimezone,
    priceCents: result.priceCents,
    depositAmountCents: result.depositAmountCents,
    policyText: settings.cancellation_policy_text,
    status: result.status,
    portalUrl,
  })

  const sideEffects = sideEffectsFor(deps)
  const alreadyHandled = sideEffects.has(idempotencyKey)
  let confirmationSent = alreadyHandled
    ? sideEffects.get(idempotencyKey) === true
    : false
  if (!alreadyHandled) {
    confirmationSent = await sendSchedulingMessage({
      db: deps.db,
      accountId: deps.accountId,
      conversationId: deps.conversationId,
      senderUserId: deps.senderUserId,
      text: resumen,
      // AI tool: schedule operations are not exempt from the over-limit
      // send block (only system/portal scheduling messages bypass).
      bypassConversationQuota: false,
    })
    sideEffects.set(idempotencyKey, confirmationSent)
    if (result.status === 'confirmed') {
      void incrementUsage(deps.db, deps.accountId, 'appointments')
    }
  }

  const pending = result.status === 'pending_payment'
  return {
    ok: true,
    appointment_id: result.appointmentId,
    status: result.status,
    servicio: serviceName,
    staff_name: staffName,
    starts_at: resultStartsAt,
    inicio_local: localStart,
    timezone: resultTimezone,
    duracion_min: durationMin,
    ...(priceLabel ? { precio_label: priceLabel } : {}),
    confirmation_sent: confirmationSent,
    ...(portalUrl && confirmationSent ? { portal_url: portalUrl } : {}),
    ...(pending
      ? {
          payment_required: true,
          ...(result.expiresAt ? { expira_pago_en: result.expiresAt } : {}),
        }
      : {}),
    resumen,
  }
}

async function handleRescheduleAppointment(
  deps: SchedulingToolDeps,
  args: Record<string, unknown>,
): Promise<SchedulingToolResult> {
  if (args.confirmed !== true) {
    return fail(
      'Antes de reagendar debes mostrar al cliente el nuevo resumen (servicio, fecha, hora y valor) y obtener su confirmación; luego llama de nuevo con confirmed:true.',
    )
  }
  const appointmentId = uuidArg(args.appointment_id)
  if (!appointmentId) {
    return fail(
      'appointment_id debe ser un UUID válido. Usa list_my_appointments para identificar la cita.',
    )
  }
  const parsedNewStaff = optionalUuidArg(args.new_staff_id)
  if (!parsedNewStaff.ok) {
    return fail(
      'new_staff_id debe ser un UUID válido del profesional devuelto por get_availability.',
    )
  }
  const newStaffId = parsedNewStaff.value

  const settingsRes = await loadSettings(deps)
  if (!settingsRes.ok) return fail(settingsRes.error)
  const settings = settingsRes.settings

  const owned = await loadOwnedAppointment(deps, appointmentId)
  if (!owned.ok) return owned.failure
  const appointment = owned.appointment

  const timezone = safeTimezone(settings.timezone || appointment.timezone)
  const parsedStart = parseInstantArg(args.new_starts_at, timezone)
  if (!parsedStart.ok) return fail(parsedStart.error)
  const newStartsAtIso = parsedStart.instant.toISOString()
  const now = deps.now ?? new Date()

  const idempotencyKey = requestIdFor(deps, 'reschedule_appointment', {
    appointment_id: appointmentId,
    new_starts_at: newStartsAtIso,
    new_staff_id: newStaffId,
  })

  const result = await rescheduleAppointment(deps.db, {
    accountId: deps.accountId,
    appointmentId,
    newStaffId,
    startsAt: newStartsAtIso,
    actorType: 'ai',
    actorId: deps.senderUserId,
    idempotencyKey,
    now,
  })
  if (!result.ok) return mapBookingFailure(result.errorCode)

  const [service, staff] = await Promise.all([
    loadServiceBrief(deps, appointment.service_id),
    loadStaffBrief(deps, result.staffId || appointment.staff_id),
  ])
  const resultTimezone = safeTimezone(result.timezone || timezone)
  const oldTimezone = safeTimezone(appointment.timezone || timezone)
  const newStartsAt = result.startsAt || newStartsAtIso
  const serviceName = service?.name ?? ''
  const staffName = staff?.name ?? ''
  const portalUrl = buildPortalUrlForAppointment({
    accountId: deps.accountId,
    appointmentId: result.appointmentId,
    startsAt: newStartsAt,
    portalEnabled: settings.portal_enabled,
    now,
    env: deps.env,
  })
  const resumen = buildRescheduleConfirmationMessage({
    serviceName,
    staffName,
    startsAt: newStartsAt,
    previousStartsAt: appointment.starts_at,
    timezone: resultTimezone,
    priceCents: appointment.price_cents,
    policyText: settings.cancellation_policy_text,
    portalUrl,
  })

  const sideEffects = sideEffectsFor(deps)
  const alreadyHandled = sideEffects.has(idempotencyKey)
  let confirmationSent = alreadyHandled
    ? sideEffects.get(idempotencyKey) === true
    : false
  if (!alreadyHandled) {
    confirmationSent = await sendSchedulingMessage({
      db: deps.db,
      accountId: deps.accountId,
      conversationId: deps.conversationId,
      senderUserId: deps.senderUserId,
      text: resumen,
      // AI tool: schedule operations are not exempt from the over-limit
      // send block (only system/portal scheduling messages bypass).
      bypassConversationQuota: false,
    })
    sideEffects.set(idempotencyKey, confirmationSent)
  }

  return {
    ok: true,
    appointment_id: result.appointmentId,
    servicio: serviceName,
    staff_name: staffName,
    inicio_anterior_local: formatIsoLocal(appointment.starts_at, oldTimezone),
    inicio_nuevo_local: formatIsoLocal(newStartsAt, resultTimezone),
    starts_at: newStartsAt,
    timezone: resultTimezone,
    confirmation_sent: confirmationSent,
    resumen,
  }
}

async function handleCancelAppointment(
  deps: SchedulingToolDeps,
  args: Record<string, unknown>,
): Promise<SchedulingToolResult> {
  const appointmentId = uuidArg(args.appointment_id)
  if (!appointmentId) {
    return fail(
      'appointment_id debe ser un UUID válido. Usa list_my_appointments para identificar la cita.',
    )
  }
  let reason: string | null = null
  if (args.reason !== undefined && args.reason !== null) {
    if (typeof args.reason !== 'string') {
      return fail(
        'El motivo de cancelación debe ser texto breve (máximo 200 caracteres).',
      )
    }
    const trimmed = args.reason.trim()
    if (trimmed.length > MAX_CANCEL_REASON_LENGTH) {
      return fail(
        `El motivo de cancelación no puede superar ${MAX_CANCEL_REASON_LENGTH} caracteres.`,
      )
    }
    reason = trimmed || null
  }

  const settingsRes = await loadSettings(deps)
  if (!settingsRes.ok) return fail(settingsRes.error)
  const settings = settingsRes.settings

  const owned = await loadOwnedAppointment(deps, appointmentId)
  if (!owned.ok) return owned.failure
  const appointment = owned.appointment

  const now = deps.now ?? new Date()
  const idempotencyKey = requestIdFor(deps, 'cancel_appointment', {
    appointment_id: appointmentId,
    reason,
  })

  const result = await cancelAppointment(deps.db, {
    accountId: deps.accountId,
    appointmentId,
    actorType: 'ai',
    actorId: deps.senderUserId,
    reason,
    idempotencyKey,
    now,
  })
  if (!result.ok) return mapBookingFailure(result.errorCode)

  const timezone = safeTimezone(appointment.timezone || settings.timezone)
  const [service, staff] = await Promise.all([
    loadServiceBrief(deps, appointment.service_id),
    loadStaffBrief(deps, appointment.staff_id),
  ])
  const serviceName = service?.name ?? ''
  const staffName = staff?.name ?? ''
  const policyText = settings.cancellation_policy_text ?? ''

  let confirmationSent = false
  if (!result.alreadyCancelled) {
    const text = buildCancelConfirmationMessage({
      serviceName,
      staffName,
      startsAt: appointment.starts_at,
      timezone,
      priceCents: appointment.price_cents,
      policyText: settings.cancellation_policy_text,
    })
    const sideEffects = sideEffectsFor(deps)
    if (!sideEffects.has(idempotencyKey)) {
      confirmationSent = await sendSchedulingMessage({
        db: deps.db,
        accountId: deps.accountId,
        conversationId: deps.conversationId,
        senderUserId: deps.senderUserId,
        text,
        bypassConversationQuota: false,
      })
      sideEffects.set(idempotencyKey, confirmationSent)
    } else {
      confirmationSent = sideEffects.get(idempotencyKey) === true
    }
  }

  return {
    ok: true,
    appointment_id: result.appointmentId,
    status: 'cancelled',
    servicio: serviceName,
    inicio_local: formatIsoLocal(appointment.starts_at, timezone),
    politica_aplicada: policyText,
    // Alias literal del contrato del design (typo histórico): se
    // conserva para no romper consumidores que lo lean por nombre.
    politiza_aplicada: policyText,
    confirmation_sent: confirmationSent,
  }
}

async function handleListMyAppointments(
  deps: SchedulingToolDeps,
): Promise<SchedulingToolResult> {
  const settingsRes = await loadSettings(deps)
  if (!settingsRes.ok) return fail(settingsRes.error)
  const now = deps.now ?? new Date()
  const result = await listMyAppointments(deps.db, {
    accountId: deps.accountId,
    contactId: deps.contactId,
    now,
    actorType: 'ai',
    settings: settingsRes.settings,
  })
  if (!result.ok) return mapBookingFailure(result.errorCode)
  return {
    ok: true,
    citas: result.appointments.map((appointment) => ({
      appointment_id: appointment.appointment_id,
      servicio: appointment.servicio,
      staff_name: appointment.staff_name,
      starts_at: appointment.starts_at,
      inicio_local: appointment.inicio_local,
      timezone: appointment.timezone,
      status: appointment.status,
      duracion_min: appointment.duracion_min,
      puede_cancelar: appointment.puede_cancelar,
      puede_reagendar: appointment.puede_reagendar,
    })),
  }
}

/**
 * Executor único de las 7 tools — firma compatible con `ExecuteToolFn`
 * vía cierre `(name, args) => executeSchedulingTool(deps, name, args)`.
 * Gating fail-closed + guard de turno obsoleto corren en CADA call,
 * antes de cualquier lectura sensible o escritura.
 */
export async function executeSchedulingTool(
  deps: SchedulingToolDeps,
  name: string,
  args: Record<string, unknown>,
): Promise<SchedulingToolResult> {
  if (!NAMES_SET.has(name)) {
    return fail(
      `La herramienta "${name}" no existe en este negocio. Responde al cliente sin usar herramientas.`,
    )
  }
  if (!isRecord(args)) {
    return fail(
      'Los argumentos de la herramienta no son válidos. Responde al cliente sin prometer la acción.',
    )
  }

  const denied = await ensureSchedulingAllowed(deps)
  if (denied) return denied

  const stale = await staleTurnFailure(deps)
  if (stale) return stale

  switch (name as SchedulingToolName) {
    case 'list_services':
      return handleListServices(deps)
    case 'get_availability':
      return handleGetAvailability(deps, args)
    case 'create_appointment_hold':
      return handleCreateHold(deps, args)
    case 'book_appointment':
      return handleBookAppointment(deps, args)
    case 'reschedule_appointment':
      return handleRescheduleAppointment(deps, args)
    case 'cancel_appointment':
      return handleCancelAppointment(deps, args)
    case 'list_my_appointments':
      return handleListMyAppointments(deps)
  }
}
