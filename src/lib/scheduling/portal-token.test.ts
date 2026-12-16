import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildPortalUrlForAppointment,
  computePortalTokenExpiry,
  createPortalLink,
  createPortalToken,
  getPortalSecret,
  isPortalTokenConfigured,
  verifyPortalToken,
} from "./portal-token";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const APPT = "22222222-2222-4222-8222-222222222222";
const SECRET = "test-portal-secret-0123456789abcdef0123456789abcdef";
const STARTS = "2026-12-19T14:00:00.000Z";
const NOW = new Date("2026-12-14T14:00:00.000Z");

function envWith(secret?: string): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = {};
  if (secret !== undefined) env.SCHEDULING_PORTAL_SECRET = secret;
  return env as unknown as NodeJS.ProcessEnv;
}

function signRaw(payload: Record<string, unknown>, secret: string): string {
  const segment = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const key = createHmac("sha256", secret).update("chatteo:scheduling-portal:v1").digest();
  const sig = createHmac("sha256", key).update(segment).digest("base64url");
  return `${segment}.${sig}`;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("portal token secret fail-closed", () => {
  it("returns null secret when env is missing or blank", () => {
    expect(getPortalSecret(envWith())).toBeNull();
    expect(getPortalSecret(envWith("   "))).toBeNull();
    expect(isPortalTokenConfigured(envWith())).toBe(false);
    expect(isPortalTokenConfigured(envWith(SECRET))).toBe(true);
  });

  it("does not generate tokens/links without SCHEDULING_PORTAL_SECRET", () => {
    expect(
      createPortalToken({
        accountId: ACCOUNT,
        appointmentId: APPT,
        startsAt: STARTS,
        now: NOW,
        env: envWith(),
      }),
    ).toEqual({ ok: false, reason: "missing_secret" });
    expect(
      createPortalLink({
        accountId: ACCOUNT,
        appointmentId: APPT,
        startsAt: STARTS,
        portalEnabled: true,
        now: NOW,
        env: { ...envWith(), NEXT_PUBLIC_SITE_URL: "https://app.test" },
      }),
    ).toBeNull();
  });

  it("verify returns missing_secret without a configured secret", () => {
    const created = createPortalToken({
      accountId: ACCOUNT,
      appointmentId: APPT,
      startsAt: STARTS,
      now: NOW,
      env: envWith(SECRET),
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(
      verifyPortalToken(created.token, { now: NOW, env: envWith() }),
    ).toEqual({ ok: false, reason: "missing_secret" });
  });
});

describe("portal token sign/verify", () => {
  it("creates and verifies a token with the bounded payload claims", () => {
    const created = createPortalToken({
      accountId: ACCOUNT,
      appointmentId: APPT,
      startsAt: STARTS,
      now: NOW,
      env: envWith(SECRET),
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const parts = created.token.split(".");
    expect(parts).toHaveLength(2);
    const payload = JSON.parse(
      Buffer.from(parts[0], "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(
      ["aid", "apid", "exp", "scope", "v"].sort(),
    );
    expect(payload).toMatchObject({
      v: 1,
      aid: ACCOUNT,
      apid: APPT,
      scope: "portal",
    });

    const verified = verifyPortalToken(created.token, {
      now: NOW,
      env: envWith(SECRET),
    });
    expect(verified).toEqual({ ok: true, payload });
  });

  it("rejects tampered payload and signature (timing-safe comparison)", () => {
    const created = createPortalToken({
      accountId: ACCOUNT,
      appointmentId: APPT,
      startsAt: STARTS,
      now: NOW,
      env: envWith(SECRET),
    });
    if (!created.ok) throw new Error("expected token");
    const [payload, sig] = created.token.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        v: 1,
        aid: ACCOUNT,
        apid: "33333333-3333-4333-8333-333333333333",
        exp: Math.floor(NOW.getTime() / 1000) + 86400,
        scope: "portal",
      }),
      "utf8",
    ).toString("base64url");
    expect(
      verifyPortalToken(`${tamperedPayload}.${sig}`, {
        now: NOW,
        env: envWith(SECRET),
      }),
    ).toEqual({ ok: false, reason: "invalid_signature" });

    const flipped = `${payload}.${sig.slice(0, -1)}${sig.endsWith("A") ? "B" : "A"}`;
    expect(
      verifyPortalToken(flipped, { now: NOW, env: envWith(SECRET) }),
    ).toEqual({ ok: false, reason: "invalid_signature" });
    expect(
      verifyPortalToken(`${payload}.${sig}x`, {
        now: NOW,
        env: envWith(SECRET),
      }),
    ).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("rejects a token signed with another secret", () => {
    const created = createPortalToken({
      accountId: ACCOUNT,
      appointmentId: APPT,
      startsAt: STARTS,
      now: NOW,
      env: envWith("other-secret-0123456789abcdef0123456789abcdef"),
    });
    if (!created.ok) throw new Error("expected token");
    expect(
      verifyPortalToken(created.token, {
        now: NOW,
        env: envWith(SECRET),
      }),
    ).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("rejects expired tokens", () => {
    const created = createPortalToken({
      accountId: ACCOUNT,
      appointmentId: APPT,
      startsAt: STARTS,
      now: NOW,
      env: envWith(SECRET),
    });
    if (!created.ok) throw new Error("expected token");
    const afterExpiry = new Date(created.exp * 1000 + 1000);
    expect(
      verifyPortalToken(created.token, {
        now: afterExpiry,
        env: envWith(SECRET),
      }),
    ).toEqual({ ok: false, reason: "expired" });
    expect(
      verifyPortalToken(created.token, {
        now: new Date(created.exp * 1000 - 1000),
        env: envWith(SECRET),
      }).ok,
    ).toBe(true);
  });

  it("rejects malformed/oversized tokens and invalid signed payloads", () => {
    for (const token of ["", "abc", "a.b.c", ".sig", "payload.", "x".repeat(3000)]) {
      expect(
        verifyPortalToken(token, { now: NOW, env: envWith(SECRET) }),
      ).toEqual({ ok: false, reason: "malformed" });
    }

    const badPayloads: Array<Record<string, unknown>> = [
      { v: 2, aid: ACCOUNT, apid: APPT, exp: 9999999999, scope: "portal" },
      { v: 1, aid: ACCOUNT, apid: APPT, exp: 9999999999, scope: "admin" },
      { v: 1, aid: "not-a-uuid", apid: APPT, exp: 9999999999, scope: "portal" },
      { v: 1, aid: ACCOUNT, apid: "x", exp: 9999999999, scope: "portal" },
      { v: 1, aid: ACCOUNT, apid: APPT, exp: "9999999999", scope: "portal" },
    ];
    for (const payload of badPayloads) {
      const token = signRaw(payload, SECRET);
      expect(
        verifyPortalToken(token, { now: NOW, env: envWith(SECRET) }),
      ).toEqual({ ok: false, reason: "invalid_payload" });
    }
  });

  it("createPortalToken rejects non-UUID claims", () => {
    expect(
      createPortalToken({
        accountId: "bad",
        appointmentId: APPT,
        startsAt: STARTS,
        now: NOW,
        env: envWith(SECRET),
      }),
    ).toEqual({ ok: false, reason: "invalid_claims" });
  });
});

describe("portal token expiry bounds", () => {
  it("uses appointment start + 48h in the normal case", () => {
    const exp = computePortalTokenExpiry(STARTS, NOW);
    expect(exp.toISOString()).toBe("2026-12-21T14:00:00.000Z");
  });

  it("floors at issuance + 7 days when the appointment is very soon", () => {
    const start = new Date(NOW.getTime() + 3 * 3_600_000);
    const exp = computePortalTokenExpiry(start, NOW);
    expect(exp.getTime()).toBe(NOW.getTime() + 7 * 86_400_000);
  });

  it("caps at issuance + 90 days when the appointment is far away", () => {
    const start = new Date(NOW.getTime() + 200 * 86_400_000);
    const exp = computePortalTokenExpiry(start, NOW);
    expect(exp.getTime()).toBe(NOW.getTime() + 90 * 86_400_000);
  });
});

describe("portal link builder", () => {
  it("builds an absolute /b/<token> URL with both env vars", () => {
    const link = createPortalLink({
      accountId: ACCOUNT,
      appointmentId: APPT,
      startsAt: STARTS,
      portalEnabled: true,
      now: NOW,
      env: {
        ...envWith(SECRET),
        NEXT_PUBLIC_SITE_URL: "https://chatteo.test/",
      },
    });
    expect(link?.url).toMatch(/^https:\/\/chatteo\.test\/b\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const token = link!.url.split("/b/")[1];
    expect(
      verifyPortalToken(token, { now: NOW, env: envWith(SECRET) }).ok,
    ).toBe(true);
  });

  it("returns null when portal disabled or site URL missing", () => {
    expect(
      createPortalLink({
        accountId: ACCOUNT,
        appointmentId: APPT,
        startsAt: STARTS,
        portalEnabled: false,
        now: NOW,
        env: { ...envWith(SECRET), NEXT_PUBLIC_SITE_URL: "https://chatteo.test" },
      }),
    ).toBeNull();
    expect(
      buildPortalUrlForAppointment({
        accountId: ACCOUNT,
        appointmentId: APPT,
        startsAt: STARTS,
        portalEnabled: true,
        now: NOW,
        env: envWith(SECRET),
      }),
    ).toBeNull();
  });
});
