import { describe, expect, it } from "vitest";

import {
  MAX_SEATS,
  billedSeatsFor,
  canReduceSeats,
  checkoutAmountCop,
  extraSeatPriceCop,
  includedSeatsFor,
  isHybridSeatPlan,
  normalizeSeats,
  planPriceCop,
  seatLimitFor,
  seatsUsed,
  type SeatPlan,
} from "./seats";
import { getPlan } from "./plans";

const BUSINESS: SeatPlan = {
  maxAgents: null,
  includedSeats: 2,
  extraSeatPriceCopMonthly: 69000,
  extraSeatPriceCopYearly: 759000,
  priceCopMonthly: 249000,
  priceCopYearly: 2739000,
};

const PRO: SeatPlan = {
  maxAgents: 5,
  includedSeats: 5,
  extraSeatPriceCopMonthly: null,
  extraSeatPriceCopYearly: null,
  priceCopMonthly: 150000,
  priceCopYearly: 1650000,
};

const STARTER: SeatPlan = {
  maxAgents: 2,
  includedSeats: 2,
  extraSeatPriceCopMonthly: null,
  extraSeatPriceCopYearly: null,
  priceCopMonthly: 90000,
  priceCopYearly: 990000,
};

describe("seat rules — Business híbrido", () => {
  it("detecta Business híbrido solo con maxAgents NULL + extra seat price", () => {
    expect(isHybridSeatPlan(BUSINESS)).toBe(true);
    expect(isHybridSeatPlan(getPlan("business"))).toBe(true);
    expect(isHybridSeatPlan(PRO)).toBe(false);
    expect(isHybridSeatPlan(STARTER)).toBe(false);
    expect(isHybridSeatPlan({ ...BUSINESS, maxAgents: null, extraSeatPriceCopMonthly: null })).toBe(false);
  });

  it("normaliza asientos Business: default/2 mínimo, máximo 100", () => {
    expect(includedSeatsFor(BUSINESS)).toBe(2);
    expect(normalizeSeats(undefined, BUSINESS)).toBe(2);
    expect(normalizeSeats(null, BUSINESS)).toBe(2);
    expect(normalizeSeats(2, BUSINESS)).toBe(2);
    expect(normalizeSeats(3, BUSINESS)).toBe(3);
    expect(normalizeSeats(MAX_SEATS, BUSINESS)).toBe(MAX_SEATS);
    expect(normalizeSeats(1, BUSINESS)).toBeNull();
    expect(normalizeSeats(0, BUSINESS)).toBeNull();
    expect(normalizeSeats(101, BUSINESS)).toBeNull();
    expect(normalizeSeats(2.5, BUSINESS)).toBeNull();
    expect(normalizeSeats("3", BUSINESS)).toBeNull();
  });

  it("planes fijos solo aceptan 1 asiento (default 1)", () => {
    expect(normalizeSeats(undefined, PRO)).toBe(1);
    expect(normalizeSeats(1, PRO)).toBe(1);
    expect(normalizeSeats(2, PRO)).toBeNull();
    expect(normalizeSeats(undefined, STARTER)).toBe(1);
    expect(normalizeSeats(2, STARTER)).toBeNull();
  });

  it("calcula monto híbrido: base + extra × precio del asiento (mensual/anual, 11×)", () => {
    expect(checkoutAmountCop(BUSINESS, 2, "monthly")).toBe(249000);
    expect(checkoutAmountCop(BUSINESS, 3, "monthly")).toBe(318000);
    expect(checkoutAmountCop(BUSINESS, 5, "monthly")).toBe(249000 + 3 * 69000);
    expect(checkoutAmountCop(BUSINESS, 2, "yearly")).toBe(2739000);
    expect(checkoutAmountCop(BUSINESS, 3, "yearly")).toBe(2739000 + 759000);
    expect(checkoutAmountCop(BUSINESS, 5, "yearly")).toBe(2739000 + 3 * 759000);
  });

  it("planes fijos cobran el precio base sin importar asientos", () => {
    expect(checkoutAmountCop(PRO, 1, "monthly")).toBe(150000);
    expect(checkoutAmountCop(PRO, 5, "monthly")).toBe(150000);
    expect(checkoutAmountCop(STARTER, 1, "monthly")).toBe(90000);
    expect(checkoutAmountCop(STARTER, 1, "yearly")).toBe(990000);
    expect(checkoutAmountCop(PRO, 1, "yearly")).toBe(1650000);
    expect(checkoutAmountCop(BUSINESS, 2, "yearly")).toBe(2739000);
  });

  it("planPriceCop y extraSeatPriceCop separan precio base y asiento por ciclo", () => {
    expect(planPriceCop(BUSINESS, "monthly")).toBe(249000);
    expect(planPriceCop(BUSINESS, "yearly")).toBe(2739000);
    expect(extraSeatPriceCop(BUSINESS, "monthly")).toBe(69000);
    expect(extraSeatPriceCop(BUSINESS, "yearly")).toBe(759000);
    expect(extraSeatPriceCop(PRO, "yearly")).toBe(0);
    expect(planPriceCop(STARTER)).toBe(90000);
  });

  it("billedSeatsFor respeta incluidos/máximo en Business y el cupo del plan en fijos", () => {
    expect(billedSeatsFor(BUSINESS, undefined)).toBe(2);
    expect(billedSeatsFor(BUSINESS, 1)).toBe(2);
    expect(billedSeatsFor(BUSINESS, 4)).toBe(4);
    expect(billedSeatsFor(BUSINESS, 500)).toBe(MAX_SEATS);
    expect(billedSeatsFor(PRO, 3)).toBe(5);
    expect(billedSeatsFor(PRO, undefined)).toBe(5);
    expect(billedSeatsFor(STARTER, undefined)).toBe(2);
  });

  it("seatLimitFor espeja la regla SQL (fijo=max_agents, Business=seats/incluidos, legacy=null)", () => {
    const proPlan = getPlan("pro")!;
    const businessPlan = getPlan("business")!;
    expect(seatLimitFor(null)).toBeNull();
    expect(seatLimitFor({ plan: null })).toBeNull();
    expect(seatLimitFor({ seats: 1, plan: { maxAgents: 5, includedSeats: 5 } })).toBe(5);
    expect(
      seatLimitFor({
        seats: 1,
        plan: { maxAgents: 2, includedSeats: 2 },
      }),
    ).toBe(2);
    expect(seatLimitFor({ seats: 3, plan: businessPlan })).toBe(3);
    expect(seatLimitFor({ seats: 1, plan: businessPlan })).toBe(2);
    expect(seatLimitFor({ seats: 1, plan: proPlan })).toBe(5);
  });

  it("ocupación y reducción válida", () => {
    expect(seatsUsed(2, 1)).toBe(3);
    expect(seatsUsed(-1, 2)).toBe(2);
    expect(canReduceSeats(3, 3)).toBe(true);
    expect(canReduceSeats(4, 3)).toBe(true);
    expect(canReduceSeats(2, 3)).toBe(false);
    expect(canReduceSeats(2.5, 1)).toBe(false);
  });
});
