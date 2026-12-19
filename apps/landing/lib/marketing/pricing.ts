// ============================================================
// Pricing público — mapeo de filas `plans` al tier de la landing.
//
// La página /pricing es pública y sin auth: lee la tabla `plans`
// con el cliente SSR (la RLS `plans_read_active` de 061 permite el
// SELECT de planes activos a cualquier rol, incluso anónimo). Las
// filas llegan en snake_case y este módulo las convierte al
// `PricingTier` de dominio que renderizan los componentes
// presentacionales, filtrando cualquier basura (ids fuera del
// catálogo, precios malformed, módulos fuera del enum) para que el
// render nunca rompa.
//
// Fallback: si la DB no responde, `loadPricingTiers` cae a
// `catalogTiers()` — el espejo TS de los seeds 061/089/092
// (`@/lib/billing/plans`), cuya paridad con la DB ya garantiza
// `plans.test.ts`. Las columnas de IA se mapean defensivamente:
// cualquier valor no numérico (o ausente) queda en null.
// ============================================================

import { PLANS, TRIAL_DAYS } from '@/lib/billing/plans';
import {
  isModuleId,
  isPlanId,
  type ModuleId,
  type PlanId,
} from '@/lib/billing/types';

/** Fila de `plans` tal cual la devuelve Supabase (snake_case). */
export interface PlanRow {
  id: string;
  name: string;
  price_cop_monthly: number;
  price_cop_yearly: number | null;
  modules: string[] | null;
  max_agents: number | null;
  max_conversations_mo: number | null;
  max_broadcasts_mo: number | null;
  ai_conversations_mo: number | null;
  ai_messages_mo: number | null;
  ai_max_per_conversation: number | null;
  is_free?: boolean | null;
  allow_byok?: boolean | null;
  allow_ai_packs?: boolean | null;
  included_seats?: number | null;
  extra_seat_price_cop_monthly?: number | null;
  extra_seat_price_cop_yearly?: number | null;
  sort_order: number;
}

/** Tier listo para render: dominio camelCase + trial por tier (D3). */
export interface PricingTier {
  id: PlanId;
  name: string;
  /** Pesos colombianos; se formatea con formatCurrency(_, "COP"). */
  priceCopMonthly: number;
  priceCopYearly: number | null;
  /** Solo ModuleIds válidos, en el orden en que vinieron. */
  modules: ModuleId[];
  /** null = sin límite. */
  maxAgents: number | null;
  maxConversationsMo: number | null;
  /** Campañas de difusión/mes; null = ilimitado (Business). */
  maxBroadcastsMo: number | null;
  /** null = ilimitado (Business, fair-use). */
  aiConversationsMo: number | null;
  /** Interno (fair-use Business); no se renderiza en la landing. */
  aiMessagesMo: number | null;
  /** Tope de respuestas por conversación; null defensivo. */
  aiMaxPerConversation: number | null;
  /** 0 Free, 15 Starter, 20 Pro y Business — siempre del catálogo. */
  trialDays: number;
  isFree: boolean;
  allowByok: boolean;
  allowAiPacks: boolean;
  includedSeats: number;
  extraSeatPriceCopMonthly: number | null;
  extraSeatPriceCopYearly: number | null;
  sortOrder: number;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Una fila → tier; null si no es un plan publicable. */
export function toPricingTier(row: PlanRow): PricingTier | null {
  if (!row || !isPlanId(row.id)) return null;
  const monthly = finiteOrNull(row.price_cop_monthly);
  if (monthly == null || monthly < 0) return null;
  const yearly = finiteOrNull(row.price_cop_yearly);
  const modules = Array.isArray(row.modules)
    ? row.modules.filter(isModuleId)
    : [];
  return {
    id: row.id,
    name: typeof row.name === 'string' && row.name ? row.name : row.id,
    priceCopMonthly: monthly,
    priceCopYearly: yearly != null && yearly >= 0 ? yearly : null,
    modules,
    maxAgents: finiteOrNull(row.max_agents),
    maxConversationsMo: finiteOrNull(row.max_conversations_mo),
    maxBroadcastsMo: finiteOrNull(row.max_broadcasts_mo),
    aiConversationsMo: finiteOrNull(row.ai_conversations_mo),
    aiMessagesMo: finiteOrNull(row.ai_messages_mo),
    aiMaxPerConversation: finiteOrNull(row.ai_max_per_conversation),
    trialDays: TRIAL_DAYS[row.id],
    isFree: row.is_free === true,
    allowByok: row.allow_byok === true,
    allowAiPacks: row.allow_ai_packs === true,
    includedSeats:
      finiteOrNull(row.included_seats) ??
      finiteOrNull(row.max_agents) ??
      1,
    extraSeatPriceCopMonthly: finiteOrNull(row.extra_seat_price_cop_monthly),
    extraSeatPriceCopYearly: finiteOrNull(row.extra_seat_price_cop_yearly),
    sortOrder: finiteOrNull(row.sort_order) ?? 0,
  };
}

/** Filas → tiers publicables, descartando inválidas y por sort_order. */
export function toPricingTiers(
  rows: PlanRow[] | null | undefined
): PricingTier[] {
  if (!Array.isArray(rows)) return [];
  return rows
    .map(toPricingTier)
    .filter((tier): tier is PricingTier => tier !== null)
    .sort((a, b) => a.sortOrder - b.sortOrder);
}

/**
 * El catálogo TS (espejo testeado del seed 061) como PricingTier[].
 * Fallback de /pricing cuando la consulta a Supabase falla: mejor
 * mostrar los precios del espejo que una página vacía.
 */
export function catalogTiers(): PricingTier[] {
  return PLANS.map((plan, index) => ({
    id: plan.id,
    name: plan.name,
    priceCopMonthly: plan.priceCopMonthly,
    priceCopYearly: plan.priceCopYearly,
    modules: [...plan.modules],
    maxAgents: plan.maxAgents,
    maxConversationsMo: plan.maxConversationsMo,
    maxBroadcastsMo: plan.maxBroadcastsMo,
    aiConversationsMo: plan.aiConversationsMo,
    aiMessagesMo: plan.aiMessagesMo,
    aiMaxPerConversation: plan.aiMaxPerConversation,
    trialDays: TRIAL_DAYS[plan.id],
    isFree: plan.isFree,
    allowByok: plan.allowByok,
    allowAiPacks: plan.allowAiPacks,
    includedSeats: plan.includedSeats,
    extraSeatPriceCopMonthly: plan.extraSeatPriceCopMonthly,
    extraSeatPriceCopYearly: plan.extraSeatPriceCopYearly,
    sortOrder: index,
  }));
}

/**
 * Resultado normalizado de consultar `plans` — la página lo obtiene
 * del cliente SSR de Supabase y los tests lo inyectan directamente.
 */
export interface PlanRowsResult {
  rows: PlanRow[] | null;
  /** Mensaje de error del gateway; null cuando la consulta salió. */
  error: string | null;
}

/** Fuente de filas de `plans`; null = sin Supabase configurable (env ausente). */
export type PlanRowsSource = () => Promise<PlanRowsResult>;

/**
 * Forma estructural mínima del chain de PostgREST que usa la fuente
 * (`from().select().eq().order()`). El SupabaseClient real satisface
 * esta interfaz; los tests inyectan un fake sin traer supabase-js.
 */
export interface PlanRowsQuery {
  eq(column: string, value: unknown): PlanRowsQuery;
  order(column: string): PromiseLike<{
    data: unknown;
    error: { message: string } | null;
  }>;
}

export interface PlanRowsClient {
  from(table: string): { select(columns: string): PlanRowsQuery };
}

const PLAN_COLUMNS =
  'id, name, price_cop_monthly, price_cop_yearly, modules, max_agents, max_conversations_mo, max_broadcasts_mo, ai_conversations_mo, ai_messages_mo, ai_max_per_conversation, is_free, allow_byok, allow_ai_packs, included_seats, extra_seat_price_cop_monthly, extra_seat_price_cop_yearly, sort_order';

/**
 * Adaptador cliente → fuente. Cliente null (env ausente, ver
 * createAnonClient) → fuente null → loadPricingTiers cae al
 * catálogo espejo. Usa el cliente ANÓNIMO: /pricing es pública y
 * no debe tocar cookies (mantendría la ruta en render dinámico).
 */
export function planRowsSource(
  client: PlanRowsClient | null
): PlanRowsSource | null {
  if (!client) return null;
  return async () => {
    const { data, error } = await client
      .from('plans')
      .select(PLAN_COLUMNS)
      .eq('is_active', true)
      .order('sort_order');
    return {
      rows: (data ?? null) as PlanRow[] | null,
      error: error ? error.message : null,
    };
  };
}

/**
 * Carga de los tiers de /pricing con la fuente inyectada. La página
 * es pública y nunca debe verse vacía: error del gateway, fuente que
 * lanza, filas ausentes o 100% inválidas → catálogo espejo. Fuente
 * null (env de Supabase ausente) → catálogo espejo sin llamar nada.
 */
export async function loadPricingTiers(
  source: PlanRowsSource | null
): Promise<PricingTier[]> {
  if (!source) return catalogTiers();
  try {
    const { rows, error } = await source();
    if (error) {
      console.error('[pricing] consulta de planes falló:', error);
      return catalogTiers();
    }
    const tiers = toPricingTiers(rows);
    return tiers.length > 0 ? tiers : catalogTiers();
  } catch (err) {
    console.error('[pricing] no se pudo leer la tabla plans:', err);
    return catalogTiers();
  }
}
