import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import { createFakeDb } from "@/lib/flows/fake-db.test-helper";

import {
  PAYMENT_LINK_TTL_DAYS,
  computePaymentLinkExpiry,
  expireOverduePaymentLinks,
  getEffectivePaymentLinkStatus,
  isPaymentLinkExpired,
  isPaymentLinkOpen,
} from "./lifecycle";

const NOW = new Date("2026-12-16T12:00:00.000Z");

describe("lifecycle helpers", () => {
  it("computePaymentLinkExpiry: default 30 días desde created_at", () => {
    expect(PAYMENT_LINK_TTL_DAYS).toBe(30);
    expect(
      computePaymentLinkExpiry(new Date("2026-12-01T00:00:00.000Z")).toISOString(),
    ).toBe("2026-12-31T00:00:00.000Z");
    expect(computePaymentLinkExpiry("not-a-date").getTime()).toBeGreaterThan(0);
  });

  it("isPaymentLinkExpired solo aplica a links open", () => {
    const past = { status: "open", expires_at: "2026-12-15T00:00:00.000Z" };
    const future = { status: "open", expires_at: "2026-12-17T00:00:00.000Z" };
    expect(isPaymentLinkExpired(past, NOW)).toBe(true);
    expect(isPaymentLinkExpired(future, NOW)).toBe(false);
    expect(isPaymentLinkExpired({ ...past, status: "paid" }, NOW)).toBe(false);
    expect(isPaymentLinkExpired({ ...past, status: "cancelled" }, NOW)).toBe(false);
    // expires_at exactamente igual a now → vencido (<=).
    expect(
      isPaymentLinkExpired(
        { status: "open", expires_at: NOW.toISOString() },
        NOW,
      ),
    ).toBe(true);
  });

  it("getEffectivePaymentLinkStatus / isPaymentLinkOpen", () => {
    expect(
      getEffectivePaymentLinkStatus(
        { status: "open", expires_at: "2026-12-15T00:00:00.000Z" },
        NOW,
      ),
    ).toBe("expired");
    expect(
      getEffectivePaymentLinkStatus(
        { status: "open", expires_at: "2026-12-17T00:00:00.000Z" },
        NOW,
      ),
    ).toBe("open");
    expect(getEffectivePaymentLinkStatus({ status: "paid" }, NOW)).toBe("paid");
    expect(
      isPaymentLinkOpen({ status: "open", expires_at: "2026-12-17T00:00:00.000Z" }, NOW),
    ).toBe(true);
    expect(
      isPaymentLinkOpen({ status: "open", expires_at: "2026-12-15T00:00:00.000Z" }, NOW),
    ).toBe(false);
  });

  it("expireOverduePaymentLinks marca solo open vencidos de la cuenta", async () => {
    const tables = {
      payment_links: [
        {
          id: "l-exp",
          account_id: "acc-1",
          status: "open",
          expires_at: "2026-12-15T00:00:00.000Z",
        },
        {
          id: "l-future",
          account_id: "acc-1",
          status: "open",
          expires_at: "2026-12-17T00:00:00.000Z",
        },
        {
          id: "l-paid",
          account_id: "acc-1",
          status: "paid",
          expires_at: "2026-12-15T00:00:00.000Z",
        },
        {
          id: "l-other",
          account_id: "acc-2",
          status: "open",
          expires_at: "2026-12-15T00:00:00.000Z",
        },
      ],
    };
    const db = createFakeDb(tables) as unknown as SupabaseClient;
    const count = await expireOverduePaymentLinks(
      db,
      "acc-1",
      tables.payment_links as never,
      NOW,
    );
    expect(count).toBe(1);
    const byId = Object.fromEntries(
      tables.payment_links.map((l) => [l.id, l.status]),
    );
    expect(byId).toEqual({
      "l-exp": "expired",
      "l-future": "open",
      "l-paid": "paid",
      "l-other": "open",
    });
  });

  it("expireOverduePaymentLinks nunca lanza si el driver falla", async () => {
    const db = {
      from: () => {
        throw new Error("db down");
      },
    } as unknown as SupabaseClient;
    const spy = console.error;
    console.error = () => {};
    try {
      await expect(
        expireOverduePaymentLinks(
          db,
          "acc-1",
          [{ id: "l-1", status: "open", expires_at: "2026-12-01T00:00:00.000Z" }],
          NOW,
        ),
      ).resolves.toBe(0);
    } finally {
      console.error = spy;
    }
  });
});
