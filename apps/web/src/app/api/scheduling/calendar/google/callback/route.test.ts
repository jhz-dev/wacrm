import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetFeatureFlagsCacheForTests, __setFeatureFlagForTests } from "@/lib/feature-flags/server";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";
import { __resetRateLimitForTests } from "@/lib/rate-limit";
import { makeCtx } from "@/lib/scheduling/route-test-helpers";
import {
  createOAuthState,
  GOOGLE_OAUTH_STATE_COOKIE,
  verifyOAuthState,
} from "@/lib/scheduling/calendar/oauth";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ACCOUNT_ID = "44444444-4444-4444-8444-444444444444";
const STAFF_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeCtx> | null,
  moduleAllowed: true,
  db: null as unknown,
  tables: null as FakeTables | null,
  exchange: vi.fn(),
  upsert: vi.fn(),
  syncBusy: vi.fn(),
  createWatch: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (
      body: unknown,
      init?: { status?: number; headers?: Record<string, string> },
    ) => ({
      body,
      status: init?.status ?? 200,
      headers: init?.headers ?? {},
    }),
  },
}));

vi.mock("@/lib/auth/account", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/account")>();
  return {
    ...actual,
    getCurrentAccount: vi.fn(async () => {
      if (h.ctx === null) throw new actual.UnauthorizedError();
      return h.ctx;
    }),
  };
});

vi.mock("@/lib/billing/subscription", () => ({
  hasModule: vi.fn(async () => h.moduleAllowed),
}));

vi.mock("@/lib/automations/admin-client", () => ({
  supabaseAdmin: () => h.db,
}));

vi.mock("@/lib/scheduling/calendar/oauth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/scheduling/calendar/oauth")>();
  return {
    ...actual,
    exchangeCodeForTokens: h.exchange,
  };
});

vi.mock("@/lib/scheduling/calendar/sync", () => ({
  upsertGoogleIntegration: h.upsert,
  syncIntegrationBusyEvents: h.syncBusy,
  createWatchForIntegration: h.createWatch,
}));

import { GET } from "./route";

const INTEGRATION = {
  id: "54000000-0000-4000-8000-0000000000a1",
  account_id: ACCOUNT_ID,
  staff_id: STAFF_ID,
  provider: "google",
  status: "connected",
};

function makeState(overrides: { accountId?: string; userId?: string; now?: Date } = {}): string {
  const created = createOAuthState({
    accountId: overrides.accountId ?? ACCOUNT_ID,
    staffId: STAFF_ID,
    userId: overrides.userId ?? USER_ID,
    now: overrides.now,
  });
  if (!created.ok) throw new Error("failed to create state");
  return created.state;
}

function callbackRequest(
  query: string,
  options: { cookie?: string } = {},
): Request {
  const headers: Record<string, string> = {};
  if (options.cookie !== undefined) headers.Cookie = options.cookie;
  return new Request(
    `http://localhost/api/scheduling/calendar/google/callback?${query}`,
    { headers },
  );
}

function call(
  query: string,
  options: { cookie?: string } = {},
): Promise<Response> {
  return GET(callbackRequest(query, options)) as unknown as Promise<Response>;
}

function jsonBody(res: Response): Record<string, unknown> {
  // Mocked NextResponse.json returns a plain { body, status, headers }.
  return (res as unknown as { body: Record<string, unknown> }).body;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  h.ctx = makeCtx("admin", ACCOUNT_ID, USER_ID);
  h.moduleAllowed = true;
  h.tables = {
    scheduling_staff: [
      { id: STAFF_ID, account_id: ACCOUNT_ID, name: "Ana", active: true },
    ],
  };
  h.db = createFakeDb(h.tables);
  h.exchange.mockResolvedValue({
    ok: true,
    tokens: {
      accessToken: "access-token-plain",
      refreshToken: "refresh-token-plain",
      expiresInSec: 3600,
      scopes: ["openid", "email"],
      tokenType: "Bearer",
      idToken: null,
      email: "staff@test.com",
    },
  });
  h.upsert.mockResolvedValue({ ok: true, integration: INTEGRATION });
  h.syncBusy.mockResolvedValue({ ok: true, blocks: 0 });
  h.createWatch.mockResolvedValue(true);
  __setFeatureFlagForTests("scheduling_google_sync_enabled", true);
  vi.stubEnv("GOOGLE_CLIENT_ID", "client-id");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "client-secret");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://app.test");
  vi.stubEnv("GOOGLE_OAUTH_REDIRECT_URI", "");
});

afterEach(() => {
  __resetFeatureFlagsCacheForTests();
  vi.unstubAllEnvs();
});

describe("GET /api/scheduling/calendar/google/callback", () => {
  it("sends unauthenticated browsers safely to login without exchanging", async () => {
    h.ctx = null;
    const state = makeState();
    const res = await call(`code=abc&state=${encodeURIComponent(state)}`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(
      "/login?next=%2Fsettings%2Fscheduling",
    );
    expect(h.exchange).not.toHaveBeenCalled();
  });

  it("rejects non-admin/without module/flag off", async () => {
    h.ctx = makeCtx("agent", ACCOUNT_ID, USER_ID);
    expect((await call("code=abc&state=x")).status).toBe(403);
    h.ctx = makeCtx("admin", ACCOUNT_ID, USER_ID);
    h.moduleAllowed = false;
    expect((await call("code=abc&state=x")).status).toBe(403);
    h.moduleAllowed = true;
    __setFeatureFlagForTests("scheduling_google_sync_enabled", false);
    expect((await call("code=abc&state=x")).status).toBe(403);
    expect(h.exchange).not.toHaveBeenCalled();
  });

  it("reports provider denial without touching Google", async () => {
    const res = await call("error=access_denied");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(
      "/settings/scheduling?calendar=error&reason=access_denied",
    );
    expect(h.exchange).not.toHaveBeenCalled();
  });

  it("rejects tampered, malformed and expired state with 400", async () => {
    const state = makeState();
    const tampered = `${state.slice(0, -2)}AA`;
    const bad = await call(`code=abc&state=${encodeURIComponent(tampered)}`);
    expect(bad.status).toBe(400);
    expect(jsonBody(bad)).toMatchObject({ code: "invalid_state" });
    expect((await call("code=abc&state=garbage")).status).toBe(400);

    const expiredState = makeState({ now: new Date(Date.now() - 20 * 60 * 1000) });
    const expired = await call(
      `code=abc&state=${encodeURIComponent(expiredState)}`,
    );
    expect(expired.status).toBe(400);
    expect(h.exchange).not.toHaveBeenCalled();
  });

  it("rejects cross-tenant and cross-user state with 403", async () => {
    const otherTenant = makeState({ accountId: OTHER_ACCOUNT_ID });
    const res = await call(
      `code=abc&state=${encodeURIComponent(otherTenant)}`,
      { cookie: `${GOOGLE_OAUTH_STATE_COOKIE}=verifier` },
    );
    expect(res.status).toBe(403);
    expect(jsonBody(res)).toMatchObject({ code: "state_mismatch" });

    const otherUser = makeState({
      userId: "44444444-4444-4444-8444-444444444444",
    });
    const res2 = await call(
      `code=abc&state=${encodeURIComponent(otherUser)}`,
      { cookie: `${GOOGLE_OAUTH_STATE_COOKIE}=verifier` },
    );
    expect(res2.status).toBe(403);
    expect(h.exchange).not.toHaveBeenCalled();
  });

  it("requires the PKCE verifier cookie", async () => {
    const state = makeState();
    const res = await call(`code=abc&state=${encodeURIComponent(state)}`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(
      "/settings/scheduling?calendar=error&reason=missing_verifier",
    );
    expect(h.exchange).not.toHaveBeenCalled();
  });

  it("exchanges code, upserts encrypted tokens, runs initial sync/watch and exits cleanly", async () => {
    const state = makeState();
    const res = await call(
      `code=auth-code&state=${encodeURIComponent(state)}`,
      { cookie: `${GOOGLE_OAUTH_STATE_COOKIE}=pkce-verifier` },
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(
      "/settings/scheduling?calendar=connected",
    );
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(h.exchange).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "auth-code",
        codeVerifier: "pkce-verifier",
        redirectUri: "https://app.test/api/scheduling/calendar/google/callback",
      }),
    );
    expect(h.upsert).toHaveBeenCalledWith(
      h.db,
      expect.objectContaining({
        accountId: ACCOUNT_ID,
        staffId: STAFF_ID,
        providerAccountEmail: "staff@test.com",
        calendarId: "primary",
        accessToken: "access-token-plain",
        refreshToken: "refresh-token-plain",
        expiresInSec: 3600,
        connectedBy: USER_ID,
      }),
    );
    expect(h.syncBusy).toHaveBeenCalledWith(
      h.db,
      INTEGRATION,
      expect.objectContaining({ now: expect.any(Date) }),
    );
    expect(h.createWatch).toHaveBeenCalledWith(
      h.db,
      INTEGRATION,
      expect.objectContaining({ now: expect.any(Date) }),
    );
    // Response is a bare redirect — no tokens leak into the response.
    expect(await res.text()).toBe("");
    expect(res.headers.get("location")).not.toContain("token");
  });

  it("redirects with a safe error when token exchange fails", async () => {
    h.exchange.mockResolvedValue({ ok: false, code: "invalid_grant" });
    const state = makeState();
    const res = await call(
      `code=auth-code&state=${encodeURIComponent(state)}`,
      { cookie: `${GOOGLE_OAUTH_STATE_COOKIE}=pkce-verifier` },
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(
      "/settings/scheduling?calendar=error&reason=exchange_failed",
    );
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it("redirects with missing_refresh_token when Google omits it for a new connection", async () => {
    h.upsert.mockResolvedValue({ ok: false, code: "missing_refresh_token" });
    h.exchange.mockResolvedValue({
      ok: true,
      tokens: {
        accessToken: "access",
        refreshToken: null,
        expiresInSec: 3600,
        scopes: ["openid"],
        tokenType: "Bearer",
        idToken: null,
        email: "staff@test.com",
      },
    });
    const state = makeState();
    const res = await call(
      `code=auth-code&state=${encodeURIComponent(state)}`,
      { cookie: `${GOOGLE_OAUTH_STATE_COOKIE}=pkce-verifier` },
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(
      "/settings/scheduling?calendar=error&reason=missing_refresh_token",
    );
  });

  it("keeps a valid state verifiable (sanity)", () => {
    const state = makeState();
    const verified = verifyOAuthState(state);
    expect(verified.ok).toBe(true);
  });
});
