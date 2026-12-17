// ============================================================
// Reglas puras de asientos (migración 107).
//
// Planes fijos (Free 1, Starter 2, Pro 5): el cupo sale de
// `plans.max_agents`; `seats` no se vende ni cambia el precio.
// Business es HÍBRIDO: `max_agents = NULL`, precio base
// (`price_cop_monthly/yearly`) incluye `included_seats` (2) y cada
// asiento extra cuesta `extra_seat_price_cop_monthly/yearly`
// ($69.000/mes, $759.000/año — 11×, 1 mes gratis desde 111).
// `subscriptions.seats` guarda el total
// asignado (mínimo `included_seats`, máximo `MAX_SEATS`).
//
// Espejo exacto de `account_seat_limit()` y del cálculo de montos
// de checkout/renovaciones en SQL/TS.
// ============================================================

import type { BillingInterval, Plan } from "./types";

export const MAX_SEATS = 100;

export interface SeatPlan {
  maxAgents: number | null;
  includedSeats?: number | null;
  extraSeatPriceCopMonthly?: number | null;
  extraSeatPriceCopYearly?: number | null;
  priceCopMonthly?: number;
  priceCopYearly?: number | null;
}

/** Business híbrido: sin tope fijo y con precio de asiento extra. */
export function isHybridSeatPlan(
  plan: SeatPlan | null | undefined,
): boolean {
  if (!plan) return false;
  return plan.maxAgents === null && plan.extraSeatPriceCopMonthly != null;
}

/** Asientos incluidos en el precio base (mínimo 1). */
export function includedSeatsFor(plan: SeatPlan): number {
  const raw =
    plan.includedSeats ?? (plan.maxAgents != null ? plan.maxAgents : 1);
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : 1;
  return Math.max(1, n);
}

/** Mínimo de asientos contratables para el plan (Business = incluidos). */
export function minSeatsForPlan(plan: SeatPlan | null | undefined): number {
  if (!isHybridSeatPlan(plan)) return 1;
  return includedSeatsFor(plan as SeatPlan);
}

/** Cupo de asientos del plan (espejo de `plans.max_agents`/`included_seats`):
 *  Free 1, Starter 2, Pro 5, Business = asientos incluidos (2). */
export function planSeatAllowance(plan: SeatPlan | null | undefined): number {
  if (!plan) return 1;
  if (plan.maxAgents != null) return Math.max(1, plan.maxAgents);
  return includedSeatsFor(plan);
}

/**
 * Normaliza/valida la cantidad de asientos pedida:
 *  - plan híbrido: entero entre `included_seats` y `MAX_SEATS`
 *    (undefined/null → included_seats, default 2);
 *  - plan fijo: solo 1 (undefined/null → 1; cualquier otro → null).
 * Devuelve null cuando el valor es inválido (la ruta responde 400).
 */
export function normalizeSeats(
  input: unknown,
  planOrPerSeat: SeatPlan | boolean | null | undefined,
): number | null {
  if (typeof planOrPerSeat === "boolean") {
    // Compatibilidad con el helper previo (perSeat booleano).
    if (input === undefined || input === null) return 1;
    if (typeof input !== "number" || !Number.isInteger(input)) return null;
    if (input < 1 || input > MAX_SEATS) return null;
    if (!planOrPerSeat && input !== 1) return null;
    return input;
  }
  const plan = planOrPerSeat ?? null;
  if (!plan) {
    if (input === undefined || input === null) return 1;
    return typeof input === "number" &&
      Number.isInteger(input) &&
      input >= 1 &&
      input <= MAX_SEATS
      ? input
      : null;
  }
  if (!isHybridSeatPlan(plan)) {
    if (input === undefined || input === null) return 1;
    return input === 1 ? 1 : null;
  }
  const min = minSeatsForPlan(plan);
  if (input === undefined || input === null) return min;
  if (typeof input !== "number" || !Number.isInteger(input)) return null;
  if (input < min || input > MAX_SEATS) return null;
  return input;
}

/** Precio base del plan en COP para el ciclo pedido. */
export function planPriceCop(
  plan: SeatPlan,
  interval: BillingInterval = "monthly",
): number {
  return interval === "yearly"
    ? (plan.priceCopYearly ?? 0)
    : (plan.priceCopMonthly ?? 0);
}

/** Precio en COP del asiento extra para el ciclo pedido (0 si no aplica). */
export function extraSeatPriceCop(
  plan: SeatPlan,
  interval: BillingInterval = "monthly",
): number {
  return interval === "yearly"
    ? (plan.extraSeatPriceCopYearly ?? 0)
    : (plan.extraSeatPriceCopMonthly ?? 0);
}

/**
 * Monto en COP del ciclo: base del plan + asientos extra × precio
 * del asiento extra (solo Business). Para planes fijos es el precio
 * base del plan.
 */
export function checkoutAmountCop(
  plan: SeatPlan,
  seats: number | null | undefined,
  interval: BillingInterval = "monthly",
): number {
  const base = planPriceCop(plan, interval);
  if (!isHybridSeatPlan(plan)) return base;
  const included = includedSeatsFor(plan);
  const requested =
    typeof seats === "number" && Number.isInteger(seats) ? seats : included;
  const effective = Math.max(requested, included);
  const extra = effective - included;
  const extraPrice = extraSeatPriceCop(plan, interval);
  return base + extra * extraPrice;
}

/** Total de asientos a facturar en la renovación según la suscripción. */
export function billedSeatsFor(
  plan: SeatPlan,
  seats: number | null | undefined,
): number {
  if (!isHybridSeatPlan(plan)) {
    // Planes fijos: el cupo es del plan (Free 1, Starter 2, Pro 5).
    return planSeatAllowance(plan);
  }
  const included = includedSeatsFor(plan);
  const n =
    typeof seats === "number" && Number.isInteger(seats)
      ? seats
      : included;
  return Math.max(included, Math.min(n, MAX_SEATS));
}

/**
 * Cupo efectivo de una suscripción viva (espejo SQL):
 *  - sin plan/suscripción → null (legacy ilimitado);
 *  - `max_agents` no nulo → max_agents;
 *  - plan híbrido → max(seats, included_seats, 1).
 */
export function seatLimitFor(
  subscription: {
    seats?: number | null;
    plan: Pick<Plan, "maxAgents" | "includedSeats"> | null;
  } | null,
): number | null {
  if (!subscription?.plan) return null;
  if (subscription.plan.maxAgents != null) return subscription.plan.maxAgents;
  return Math.max(
    1,
    subscription.plan.includedSeats ?? 1,
    subscription.seats ?? 1,
  );
}

/** Ocupación = owner/miembros activos + invitaciones pendientes vigentes. */
export function seatsUsed(members: number, pendingInvitations: number): number {
  const m = Number.isFinite(members) ? Math.max(0, Math.floor(members)) : 0;
  const p = Number.isFinite(pendingInvitations)
    ? Math.max(0, Math.floor(pendingInvitations))
    : 0;
  return m + p;
}

/** ¿Se puede reducir a `seats` sin dejar miembros/invitaciones sin cupo? */
export function canReduceSeats(seats: number, used: number): boolean {
  return Number.isInteger(seats) && seats >= 1 && seats >= used;
}
