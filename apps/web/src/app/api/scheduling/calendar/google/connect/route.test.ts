import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetFeatureFlagsCacheForTests, __setFeatureFlagForTests } from "@/lib/feature-flags/server";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";
import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  expectSchedulingGateDenials,
  expectSchedulingRateLimited,
  makeCtx,
  type RouteResponseLike,
} from "@/lib/scheduling/route-test-helpers";
import { verifyOAuthState } from "@/lib/scheduling/calendar/oauth";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const STAFF_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeCtx> | null,
  moduleAllowed: true,
  db: null as unknown,
  tables: null as FakeTables | null,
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

import { GET } from "./route";

type Res = RouteResponseLike;

function call(query = `?staff_id=${STAFF_ID}`): Promise<Res> {
  return GET(
    new Request(`http://localhost/api/scheduling/calendar/google/connect${query}`),
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("admin", ACCOUNT_ID, USER_ID);
  h.moduleAllowed = true;
  h.tables = {
    scheduling_staff: [
      { id: STAFF_ID, account_id: ACCOUNT_ID, name: "Ana", active: true },
    ],
  };
  h.db = createFakeDb(h.tables);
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

describe("GET /api/scheduling/calendar/google/connect", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => call(), "admin");
  });

  it("returns 403 when scheduling_google_sync_enabled is off", async () => {
    __setFeatureFlagForTests("scheduling_google_sync_enabled", false);
    const res = await call();
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "google_sync_disabled" });
  });

  it("returns 503 when Google OAuth credentials are not configured", async () => {
    vi.stubEnv("GOOGLE_CLIENT_ID", "");
    const res = await call();
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: "google_not_configured" });
  });

  it("rejects invalid staff ids and staff from another account", async () => {
    expect((await call("?staff_id=not-a-uuid")).status).toBe(400);
    h.tables!.scheduling_staff = [];
    const res = await call();
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: "staff_not_found" });
  });

  it("rejects an invalid calendar id", async () => {
    const res = await call(
      `?staff_id=${STAFF_ID}&calendar_id=${encodeURIComponent("bad\u0000id")}`,
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: "invalid_calendar" });
  });

  it("redirects to Google with signed state, PKCE cookie and minimal scopes", async () => {
    const res = (await call(
      `?staff_id=${STAFF_ID}&calendar_id=${encodeURIComponent("team@group.calendar.google.com")}`,
    )) as unknown as Response;
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(location.searchParams.get("client_id")).toBe("client-id");
    expect(location.searchParams.get("redirect_uri")).toBe(
      "https://app.test/api/scheduling/calendar/google/callback",
    );
    expect(location.searchParams.get("response_type")).toBe("code");
    expect(location.searchParams.get("access_type")).toBe("offline");
    expect(location.searchParams.get("prompt")).toBe("consent");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("code_challenge")).toBeTruthy();
    expect(location.searchParams.get("scope")).toContain("calendar.events");
    expect(location.searchParams.get("scope")).toContain("calendar.freebusy");

    const state = location.searchParams.get("state");
    expect(state).toBeTruthy();
    const verified = verifyOAuthState(state!);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.payload).toMatchObject({
        aid: ACCOUNT_ID,
        sid: STAFF_ID,
        uid: USER_ID,
        cal: "team@group.calendar.google.com",
      });
    }

    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("chatteo_google_oauth_pkce=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("rate limits per user", async () => {
    await expectSchedulingRateLimited(() => call());
  });
});
