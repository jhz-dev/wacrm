import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import type { CreateCollectionLinkResult } from "@/lib/collections/payment-links";

import {
  computeDepositAmountCents,
  createDepositPaymentLink,
  deriveDepositPaymentLinkRequestId,
  isDepositCheckoutAvailable,
  type DepositDeps,
} from "./deposits";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const CONTACT = "22222222-2222-4222-8222-222222222222";
const APPOINTMENT = "33333333-3333-4333-8333-333333333333";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("computeDepositAmountCents", () => {
  it("supports fixed COP cents and floor percent rules", () => {
    expect(
      computeDepositAmountCents({
        depositType: "fixed",
        depositValue: 2_000_000,
        priceCents: 5_000_000,
      }),
    ).toBe(2_000_000);
    expect(
      computeDepositAmountCents({
        depositType: "percent",
        depositValue: 20,
        priceCents: 5_000_000,
      }),
    ).toBe(1_000_000);
    expect(
      computeDepositAmountCents({
        depositType: "percent",
        depositValue: 15,
        priceCents: 999_999,
      }),
    ).toBe(149_999);
  });

  it("rejects invalid rules fail-closed", () => {
    expect(
      computeDepositAmountCents({
        depositType: "fixed",
        depositValue: 0,
        priceCents: 100,
      }),
    ).toBeNull();
    expect(
      computeDepositAmountCents({
        depositType: "percent",
        depositValue: 101,
        priceCents: 100,
      }),
    ).toBeNull();
    expect(
      computeDepositAmountCents({
        depositType: "percent",
        depositValue: 20,
        priceCents: null,
      }),
    ).toBeNull();
    expect(
      computeDepositAmountCents({
        depositType: "percent",
        depositValue: 1,
        priceCents: 1,
      }),
    ).toBeNull();
    expect(
      computeDepositAmountCents({
        depositType: "other",
        depositValue: 100,
        priceCents: 100,
      }),
    ).toBeNull();
  });
});

describe("deriveDepositPaymentLinkRequestId", () => {
  it("is deterministic per appointment and UUID-shaped", () => {
    const one = deriveDepositPaymentLinkRequestId(APPOINTMENT);
    const two = deriveDepositPaymentLinkRequestId(APPOINTMENT);
    expect(one).toBe(two);
    expect(one).toMatch(UUID_RE);
    expect(deriveDepositPaymentLinkRequestId(CONTACT)).not.toBe(one);
  });
});

describe("isDepositCheckoutAvailable (fail-closed)", () => {
  const env = { SCHEDULING_DEPOSITS_ENABLED: "true" } as unknown as NodeJS.ProcessEnv;
  const fullDeps: DepositDeps = {
    env,
    hasCollectionsModule: async () => true,
    getWompiConnection: async () => ({ status: "connected", hasPrivateKey: true }),
  };

  it("requires the flag, collections module and connected Wompi account", async () => {
    await expect(isDepositCheckoutAvailable(ACCOUNT, fullDeps)).resolves.toBe(true);
    await expect(
      isDepositCheckoutAvailable(ACCOUNT, { ...fullDeps, env: {} as unknown as NodeJS.ProcessEnv }),
    ).resolves.toBe(false);
    await expect(
      isDepositCheckoutAvailable(ACCOUNT, {
        ...fullDeps,
        hasCollectionsModule: async () => false,
      }),
    ).resolves.toBe(false);
    await expect(
      isDepositCheckoutAvailable(ACCOUNT, {
        ...fullDeps,
        getWompiConnection: async () => ({
          status: "disconnected",
          hasPrivateKey: true,
        }),
      }),
    ).resolves.toBe(false);
    await expect(
      isDepositCheckoutAvailable(ACCOUNT, {
        ...fullDeps,
        getWompiConnection: async () => ({
          status: "connected",
          hasPrivateKey: false,
        }),
      }),
    ).resolves.toBe(false);
  });

  it("fails closed when module or Wompi checks throw", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      isDepositCheckoutAvailable(ACCOUNT, {
        ...fullDeps,
        hasCollectionsModule: async () => {
          throw new Error("billing down");
        },
      }),
    ).resolves.toBe(false);
    await expect(
      isDepositCheckoutAvailable(ACCOUNT, {
        ...fullDeps,
        getWompiConnection: async () => {
          throw new Error("decrypt failed");
        },
      }),
    ).resolves.toBe(false);
    errorSpy.mockRestore();
  });
});

function depositLinkDb(options: {
  linked?: boolean;
  linkError?: { code?: string } | null;
  eventError?: { code?: string } | null;
} = {}) {
  const updates: Record<string, unknown>[] = [];
  const events: Record<string, unknown>[] = [];
  const db = {
    from(table: string) {
      if (table === "appointments") {
        const builder = {
          update: (patch: Record<string, unknown>) => {
            updates.push(patch);
            return builder;
          },
          eq: () => builder,
          is: () => builder,
          select: () => builder,
          maybeSingle: async () => ({
            data: options.linkError
              ? null
              : options.linked === false
                ? null
                : { id: APPOINTMENT },
            error: options.linkError ?? null,
          }),
        };
        return builder;
      }
      if (table === "appointment_events") {
        return {
          insert: async (row: Record<string, unknown>) => {
            events.push(row);
            return { error: options.eventError ?? null };
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
  return { db: db as unknown as SupabaseClient, updates, events };
}

describe("createDepositPaymentLink", () => {
  const linkResult: CreateCollectionLinkResult = {
    status: "created",
    id: "99999999-9999-4999-8999-999999999999",
    url: "https://checkout.wompi.co/l/gw-1",
    gatewayLinkId: "gw-1",
    sent: true,
  };

  it("creates/replays the link with deterministic requestId, appointment_id and audit event", async () => {
    const { db, updates, events } = depositLinkDb();
    const createLink = vi.fn(async () => linkResult);
    const res = await createDepositPaymentLink(db, {
      accountId: ACCOUNT,
      appointmentId: APPOINTMENT,
      contactId: CONTACT,
      conversationId: "conv-1",
      serviceName: "Consulta",
      amountCents: 2_000_000,
      source: "ai",
      senderUserId: "user-1",
      now: new Date("2026-12-18T12:00:00.000Z"),
      deps: { createLink },
    });
    expect(res).toEqual({
      ok: true,
      linkId: linkResult.id,
      url: linkResult.url,
      sent: true,
    });
    expect(createLink).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: ACCOUNT,
        contactId: CONTACT,
        appointmentId: APPOINTMENT,
        dealId: null,
        conversationId: "conv-1",
        amountCents: 2_000_000,
        name: "Abono: Consulta",
        requestId: deriveDepositPaymentLinkRequestId(APPOINTMENT),
        sendToChat: true,
        senderUserId: "user-1",
      }),
    );
    expect(updates[0]).toMatchObject({
      deposit_payment_link_id: linkResult.id,
    });
    expect(events[0]).toMatchObject({
      account_id: ACCOUNT,
      appointment_id: APPOINTMENT,
      event_type: "deposit_link_created",
      actor_type: "ai",
      payload: {
        payment_link_id: linkResult.id,
        amount_cents: 2_000_000,
        sent: true,
        status: "created",
      },
    });
    expect(events[0].idempotency_key).toMatch(UUID_RE);
  });

  it("does not duplicate the audit event when the appointment already has the link", async () => {
    const { db, events } = depositLinkDb({ linked: false });
    const replay: CreateCollectionLinkResult = {
      ...linkResult,
      status: "replayed",
    };
    const res = await createDepositPaymentLink(db, {
      accountId: ACCOUNT,
      appointmentId: APPOINTMENT,
      contactId: CONTACT,
      serviceName: "Consulta",
      amountCents: 2_000_000,
      deps: { createLink: async () => replay },
    });
    expect(res).toMatchObject({ ok: true, linkId: linkResult.id, sent: true });
    expect(events).toHaveLength(0);
  });

  it("maps not_configured to deposit_unavailable and other failures to deposit_link_failed", async () => {
    const { db } = depositLinkDb();
    const notConfigured = await createDepositPaymentLink(db, {
      accountId: ACCOUNT,
      appointmentId: APPOINTMENT,
      contactId: CONTACT,
      serviceName: "Consulta",
      amountCents: 100,
      deps: { createLink: async () => ({ status: "not_configured" }) },
    });
    expect(notConfigured).toEqual({
      ok: false,
      errorCode: "deposit_unavailable",
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const gatewayError = await createDepositPaymentLink(db, {
      accountId: ACCOUNT,
      appointmentId: APPOINTMENT,
      contactId: CONTACT,
      serviceName: "Consulta",
      amountCents: 100,
      deps: { createLink: async () => ({ status: "gateway_error" }) },
    });
    expect(gatewayError).toEqual({
      ok: false,
      errorCode: "deposit_link_failed",
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const threw = await createDepositPaymentLink(db, {
      accountId: ACCOUNT,
      appointmentId: APPOINTMENT,
      contactId: CONTACT,
      serviceName: "Consulta",
      amountCents: 100,
      deps: {
        createLink: async () => {
          throw new TypeError("network");
        },
      },
    });
    expect(threw).toEqual({
      ok: false,
      errorCode: "deposit_link_failed",
    });
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });
});
