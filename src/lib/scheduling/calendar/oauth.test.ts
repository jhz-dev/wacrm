import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import {
  buildGoogleAuthUrl,
  buildPkceClearCookie,
  buildPkceCookie,
  createOAuthState,
  decodeIdTokenEmail,
  exchangeCodeForTokens,
  generatePkcePair,
  getGoogleApiBase,
  getGoogleOAuthConfig,
  GOOGLE_OAUTH_SCOPES,
  GOOGLE_OAUTH_STATE_COOKIE,
  parseCookieValue,
  refreshAccessToken,
  resolveGoogleRedirectUri,
  revokeGoogleToken,
  verifyOAuthState,
} from "./oauth";

const ENV = {
  ENCRYPTION_KEY:
    "0000000000000000000000000000000000000000000000000000000000000000",
  GOOGLE_CLIENT_ID: "client-id",
  GOOGLE_CLIENT_SECRET: "client-secret",
  NEXT_PUBLIC_SITE_URL: "https://app.test/",
} as unknown as NodeJS.ProcessEnv;

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const STAFF_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";

function fakeIdToken(email: string): string {
  const payload = Buffer.from(JSON.stringify({ email })).toString("base64url");
  return `header.${payload}.sig`;
}

describe("google oauth state", () => {
  it("signs and verifies state bound to account, staff, user and calendar", () => {
    const now = new Date("2026-12-15T12:00:00Z");
    const created = createOAuthState({
      accountId: ACCOUNT_ID,
      staffId: STAFF_ID,
      userId: USER_ID,
      calendarId: "team@group.calendar.google.com",
      now,
      env: ENV,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const verified = verifyOAuthState(created.state, { now, env: ENV });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.payload).toMatchObject({
      v: 1,
      aid: ACCOUNT_ID,
      sid: STAFF_ID,
      uid: USER_ID,
      cal: "team@group.calendar.google.com",
      exp: Math.floor(now.getTime() / 1000) + 600,
    });
  });

  it("rejects tampered payload or signature", () => {
    const now = new Date("2026-12-15T12:00:00Z");
    const created = createOAuthState({
      accountId: ACCOUNT_ID,
      staffId: STAFF_ID,
      userId: USER_ID,
      now,
      env: ENV,
    });
    if (!created.ok) throw new Error("expected state");
    const [payload, sig] = created.state.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
        sid: "44444444-4444-4444-8444-444444444444",
      }),
    ).toString("base64url");
    expect(
      verifyOAuthState(`${tamperedPayload}.${sig}`, { now, env: ENV }),
    ).toEqual({ ok: false, reason: "invalid_signature" });
    expect(
      verifyOAuthState(`${payload}.${sig.slice(0, -2)}AA`, { now, env: ENV }).ok,
    ).toBe(false);
    expect(verifyOAuthState("not-a-state", { now, env: ENV })).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it("rejects expired state and missing secret", () => {
    const now = new Date("2026-12-15T12:00:00Z");
    const created = createOAuthState({
      accountId: ACCOUNT_ID,
      staffId: STAFF_ID,
      userId: USER_ID,
      now,
      ttlMs: 1000,
      env: ENV,
    });
    if (!created.ok) throw new Error("expected state");
    expect(
      verifyOAuthState(created.state, {
        now: new Date(now.getTime() + 2000),
        env: ENV,
      }),
    ).toEqual({ ok: false, reason: "expired" });
    expect(
      createOAuthState({
        accountId: ACCOUNT_ID,
        staffId: STAFF_ID,
        userId: USER_ID,
        env: {} as NodeJS.ProcessEnv,
      }),
    ).toEqual({ ok: false, reason: "missing_secret" });
    expect(
      verifyOAuthState(created.state, { env: {} as NodeJS.ProcessEnv }),
    ).toEqual({ ok: false, reason: "missing_secret" });
  });

  it("rejects invalid UUID claims", () => {
    expect(
      createOAuthState({
        accountId: "not-a-uuid",
        staffId: STAFF_ID,
        userId: USER_ID,
        env: ENV,
      }),
    ).toEqual({ ok: false, reason: "invalid_claims" });
  });
});

describe("pkce and cookies", () => {
  it("generates an S256 challenge matching the verifier", () => {
    const pkce = generatePkcePair();
    expect(pkce.verifier.length).toBeGreaterThanOrEqual(43);
    const expected = createHash("sha256")
      .update(pkce.verifier)
      .digest("base64url");
    expect(pkce.challenge).toBe(expected);
    expect(pkce.method).toBe("S256");
  });

  it("builds an HttpOnly Lax cookie and clears it", () => {
    const cookie = buildPkceCookie("verifier-123", { secure: true });
    expect(cookie).toContain(`${GOOGLE_OAUTH_STATE_COOKIE}=verifier-123`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("Max-Age=600");
    const cleared = buildPkceClearCookie({ secure: false });
    expect(cleared).toContain("Max-Age=0");
    expect(cleared).not.toContain("Secure");
  });

  it("parses cookie values safely", () => {
    expect(
      parseCookieValue(`a=1; ${GOOGLE_OAUTH_STATE_COOKIE}=ver%2Bifier; b=2`, GOOGLE_OAUTH_STATE_COOKIE),
    ).toBe("ver+ifier");
    expect(parseCookieValue(null, GOOGLE_OAUTH_STATE_COOKIE)).toBeNull();
    expect(parseCookieValue("a=1", GOOGLE_OAUTH_STATE_COOKIE)).toBeNull();
  });
});

describe("oauth config and auth url", () => {
  it("resolves redirect uri from explicit env or NEXT_PUBLIC_SITE_URL", () => {
    expect(resolveGoogleRedirectUri(ENV)).toBe(
      "https://app.test/api/scheduling/calendar/google/callback",
    );
    expect(
      resolveGoogleRedirectUri({
        ...ENV,
        GOOGLE_OAUTH_REDIRECT_URI: "https://custom.test/oauth/cb",
      } as unknown as NodeJS.ProcessEnv),
    ).toBe("https://custom.test/oauth/cb");
    expect(resolveGoogleRedirectUri({} as NodeJS.ProcessEnv)).toBeNull();
  });

  it("fails closed when OAuth credentials are missing", () => {
    expect(getGoogleOAuthConfig({} as NodeJS.ProcessEnv)).toEqual({
      ok: false,
      reason: "not_configured",
    });
    const ok = getGoogleOAuthConfig(ENV);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.config.clientId).toBe("client-id");
      expect(ok.config.redirectUri).toContain(
        "/api/scheduling/calendar/google/callback",
      );
    }
  });

  it("uses official API base unless overridden", () => {
    expect(getGoogleApiBase({} as NodeJS.ProcessEnv)).toBe(
      "https://www.googleapis.com/calendar/v3",
    );
    expect(
      getGoogleApiBase({
        GOOGLE_CALENDAR_API_BASE: "https://calendar.test/v3/",
      } as unknown as NodeJS.ProcessEnv),
    ).toBe("https://calendar.test/v3");
  });

  it("builds the auth URL with offline access, consent, scopes and PKCE", () => {
    const url = new URL(
      buildGoogleAuthUrl({
        config: {
          clientId: "cid",
          clientSecret: "secret",
          redirectUri: "https://app.test/cb",
        },
        state: "state-1",
        codeChallenge: "challenge-1",
        loginHint: "staff@test.com",
      }),
    );
    expect(url.origin + url.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(url.searchParams.get("client_id")).toBe("cid");
    expect(url.searchParams.get("redirect_uri")).toBe("https://app.test/cb");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe(GOOGLE_OAUTH_SCOPES.join(" "));
    expect(url.searchParams.get("scope")).toContain("calendar.events");
    expect(url.searchParams.get("scope")).toContain("calendar.freebusy");
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("include_granted_scopes")).toBe("true");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.get("code_challenge")).toBe("challenge-1");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("login_hint")).toBe("staff@test.com");
  });
});

describe("token endpoints (fetch mocked, never live)", () => {
  it("exchanges an auth code with PKCE and decodes the email", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          access_token: "access-1",
          refresh_token: "refresh-1",
          expires_in: 3600,
          scope: GOOGLE_OAUTH_SCOPES.join(" "),
          token_type: "Bearer",
          id_token: fakeIdToken("owner@test.com"),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const result = await exchangeCodeForTokens({
      code: "auth-code",
      codeVerifier: "verifier",
      redirectUri: "https://app.test/cb",
      config: {
        clientId: "cid",
        clientSecret: "csecret",
        redirectUri: "https://app.test/cb",
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.tokens).toMatchObject({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresInSec: 3600,
      email: "owner@test.com",
    });
    expect(result.tokens.scopes).toContain("openid");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://oauth2.googleapis.com/token");
    const body = new URLSearchParams(String(init.body));
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("auth-code");
    expect(body.get("code_verifier")).toBe("verifier");
    expect(body.get("client_id")).toBe("cid");
    expect(body.get("client_secret")).toBe("csecret");
    expect(body.get("redirect_uri")).toBe("https://app.test/cb");
  });

  it("maps invalid_grant and network errors without throwing", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
    );
    await expect(
      exchangeCodeForTokens({
        code: "x",
        codeVerifier: "v",
        redirectUri: "https://app.test/cb",
        config: {
          clientId: "cid",
          clientSecret: "csecret",
          redirectUri: "https://app.test/cb",
        },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).resolves.toEqual({ ok: false, code: "invalid_grant" });

    const network = vi.fn(async () => {
      throw new Error("offline");
    });
    await expect(
      refreshAccessToken({
        refreshToken: "refresh",
        config: {
          clientId: "cid",
          clientSecret: "csecret",
          redirectUri: "https://app.test/cb",
        },
        fetchImpl: network as unknown as typeof fetch,
      }),
    ).resolves.toEqual({ ok: false, code: "network_error" });
  });

  it("refreshes an access token and revokes tokens", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("/revoke")) {
        return new Response("", { status: 200 });
      }
      return new Response(
        JSON.stringify({ access_token: "new-access", expires_in: 1200, scope: "openid" }),
        { status: 200 },
      );
    });
    const result = await refreshAccessToken({
      refreshToken: "refresh-1",
      config: {
        clientId: "cid",
        clientSecret: "csecret",
        redirectUri: "https://app.test/cb",
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.tokens.accessToken).toBe("new-access");
      expect(result.tokens.expiresInSec).toBe(1200);
      expect(result.tokens.refreshToken).toBeNull();
    }
    const body = new URLSearchParams(
      String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body),
    );
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("refresh-1");

    await expect(
      revokeGoogleToken({
        token: "refresh-1",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).resolves.toBe(true);
    const failingRevoke = vi.fn(async () => new Response("", { status: 400 }));
    await expect(
      revokeGoogleToken({
        token: "refresh-1",
        fetchImpl: failingRevoke as unknown as typeof fetch,
      }),
    ).resolves.toBe(false);
  });

  it("decodes id_token emails defensively", () => {
    expect(decodeIdTokenEmail(fakeIdToken("a@b.co"))).toBe("a@b.co");
    expect(decodeIdTokenEmail("not.jwt")).toBeNull();
    expect(decodeIdTokenEmail(null)).toBeNull();
    const bad = Buffer.from(JSON.stringify({ email: "no-at" })).toString("base64url");
    expect(decodeIdTokenEmail(`h.${bad}.s`)).toBeNull();
  });
});
