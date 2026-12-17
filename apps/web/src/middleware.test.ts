import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import enMessages from "../messages/en.json";
import {
  __resetFeatureFlagsCacheForTests,
  __setFeatureFlagForTests,
} from "@/lib/feature-flags/server";

// --- Scenario knobs the mock reads -----------------------------------------
// `mockUser`         — what getUser() resolves to (a refreshed session ⇒ user,
//                      or null for the logged-out path).
// `refreshedCookies` — cookies Supabase writes via setAll() during getUser(),
//                      i.e. the freshly *rotated* auth token. The whole point
//                      of the test is that these must survive onto whatever
//                      response the middleware returns — including redirects.
let mockUser: { id: string } | null = null;
let refreshedCookies: Array<{
  name: string;
  value: string;
  options: Record<string, unknown>;
}> = [];
let mockSessionAccessToken: string | null = null;
let ensureResult: {
  data: string | null;
  error: { code: string | null } | null;
} = { data: null, error: null };
let rpcCalls: string[] = [];

vi.mock("@supabase/ssr", () => ({
  createServerClient: (
    _url: string,
    _key: string,
    opts: {
      cookies: { setAll: (c: typeof refreshedCookies) => void };
    },
  ) => ({
    auth: {
      // Mirrors real auth-js: an expired access token is transparently
      // refreshed inside getUser(), which rotates the refresh token and
      // pushes the new cookies through setAll() before resolving.
      getUser: async () => {
        if (refreshedCookies.length) opts.cookies.setAll(refreshedCookies);
        return { data: { user: mockUser } };
      },
      getSession: async () => ({
        data: {
          session: mockSessionAccessToken
            ? { access_token: mockSessionAccessToken }
            : null,
        },
      }),
    },
    rpc: async (fn: string) => {
      rpcCalls.push(fn);
      if (fn === "ensure_active_session") return ensureResult;
      return { data: null, error: null };
    },
  }),
}));

// Imported after the mock is registered.
const { middleware } = await import("./middleware");

const SID1 = "11111111-1111-4111-8111-111111111111";
const SID2 = "22222222-2222-4222-8222-222222222222";

function makeJwt(payload: unknown): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "HS256" })}.${encode(payload)}.sig`;
}

function jwtWithSession(sessionId: string | null): string {
  return makeJwt(payloadWithSession(sessionId));
}

function payloadWithSession(sessionId: string | null): Record<string, string> {
  return sessionId ? { sub: "user-1", session_id: sessionId } : { sub: "user-1" };
}

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.supabase.co";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
  __resetFeatureFlagsCacheForTests();
  mockUser = null;
  refreshedCookies = [];
  mockSessionAccessToken = null;
  ensureResult = { data: null, error: null };
  rpcCalls = [];
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  __resetFeatureFlagsCacheForTests();
});

const ROTATED = {
  name: "sb-test-auth-token",
  value: "rotated-refresh-token",
  options: { path: "/", httpOnly: true },
};

describe("middleware — refreshed auth cookies survive redirects", () => {
  it("carries the rotated token when redirecting a signed-in user off /login", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await middleware(
      new NextRequest("https://app.test/login"),
    );

    // Redirect to /dashboard…
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/dashboard");
    // …and the rotated cookie MUST ride along, otherwise the browser keeps
    // replaying the now-consumed refresh token and the session wedges until
    // the user manually clears cookies.
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it("carries the rotated token when redirecting an unauth user to /login", async () => {
    mockUser = null;
    // Even on the logged-out path getUser() may emit cookie writes (e.g.
    // clearing a dead session); those must not be dropped on the redirect.
    refreshedCookies = [{ ...ROTATED, value: "cleared" }];

    const res = await middleware(
      new NextRequest("https://app.test/dashboard"),
    );

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
    expect(res.cookies.get(ROTATED.name)?.value).toBe("cleared");
  });

  it("redirects a signed-in user with an invite token to /join/<token>", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await middleware(
      new NextRequest("https://app.test/login?invite=abc123"),
    );

    expect(res.headers.get("location")).toContain("/join/abc123");
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it("passes through (no redirect) for a signed-in user on a protected page", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await middleware(
      new NextRequest("https://app.test/dashboard"),
    );

    // No redirect — the normal NextResponse.next() already carries cookies.
    expect(res.headers.get("location")).toBeNull();
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it("passes through for a signed-in user on /agenda", async () => {
    mockUser = { id: "user-1" };

    const res = await middleware(
      new NextRequest("https://app.test/agenda"),
    );

    expect(res.headers.get("location")).toBeNull();
  });

  it("passes through for a signed-in user on /documentos and /documentos/[id]", async () => {
    mockUser = { id: "user-1" };

    for (const path of ["/documentos", "/documentos/doc-1"]) {
      const res = await middleware(
        new NextRequest(`https://app.test${path}`),
      );
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("redirects a signed-out visitor from /documentos/[id] to /login", async () => {
    mockUser = null;

    const res = await middleware(
      new NextRequest("https://app.test/documentos/doc-1"),
    );

    expect(res.status).toBe(307);
    expect(new URL(res.headers.get("location")!).pathname).toBe("/login");
  });

  it("passes through for a signed-in user on /facturacion and /facturacion/[id]", async () => {
    mockUser = { id: "user-1" };

    for (const path of ["/facturacion", "/facturacion/inv-1"]) {
      const res = await middleware(
        new NextRequest(`https://app.test${path}`),
      );
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("redirects a signed-out visitor from /facturacion and /facturacion/[id] to /login", async () => {
    mockUser = null;

    for (const path of ["/facturacion", "/facturacion/inv-1"]) {
      const res = await middleware(
        new NextRequest(`https://app.test${path}`),
      );
      expect(res.status).toBe(307);
      expect(new URL(res.headers.get("location")!).pathname).toBe("/login");
    }
  });

  it("passes through public scheduling portal routes without a session", async () => {
    mockUser = null;

    const page = await middleware(
      new NextRequest("https://app.test/b/signed.token.value"),
    );
    expect(page.headers.get("location")).toBeNull();

    const apiSummary = await middleware(
      new NextRequest("https://app.test/api/portal/appointments/signed.token"),
    );
    expect(apiSummary.headers.get("location")).toBeNull();

    const apiAction = await middleware(
      new NextRequest(
        "https://app.test/api/portal/appointments/signed.token/cancel",
      ),
    );
    expect(apiAction.headers.get("location")).toBeNull();

    const schedulingCron = await middleware(
      new NextRequest("https://app.test/api/scheduling/cron"),
    );
    expect(schedulingCron.headers.get("location")).toBeNull();
  });
});

describe("middleware — single active session enforcement", () => {
  beforeEach(() => {
    __resetFeatureFlagsCacheForTests();
    __setFeatureFlagForTests("single_session_enforced", true);
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("does not call ensure_active_session when the flag is off", async () => {
    __setFeatureFlagForTests("single_session_enforced", false);
    mockUser = { id: "user-1" };
    mockSessionAccessToken = jwtWithSession(SID1);
    ensureResult = { data: SID2, error: null };

    const res = await middleware(new NextRequest("https://app.test/dashboard"));

    expect(rpcCalls).toEqual([]);
    expect(res.headers.get("location")).toBeNull();
  });

  it("allows a matching session and preserves refreshed cookies (#288)", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];
    mockSessionAccessToken = jwtWithSession(SID1);
    ensureResult = { data: SID1, error: null };

    const res = await middleware(new NextRequest("https://app.test/dashboard"));

    expect(rpcCalls).toEqual(["ensure_active_session"]);
    expect(res.headers.get("location")).toBeNull();
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it("evicts a mismatched page session and clears chunked auth cookies without leaking rotated ones", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];
    mockSessionAccessToken = jwtWithSession(SID1);
    ensureResult = { data: SID2, error: null };

    const req = new NextRequest("https://app.test/dashboard", {
      headers: {
        cookie:
          "sb-test-auth-token.0=old-chunk-0; sb-test-auth-token.1=old-chunk-1; untouched=keep",
      },
    });
    const res = await middleware(req);

    expect(res.status).toBe(307);
    const location = new URL(res.headers.get("location")!);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("reason")).toBe("session_replaced");

    expect(res.cookies.get("sb-test-auth-token.0")?.value).toBe("");
    expect(res.cookies.get("sb-test-auth-token.0")?.maxAge).toBe(0);
    expect(res.cookies.get("sb-test-auth-token.1")?.value).toBe("");
    expect(res.cookies.get("sb-test-auth-token")?.value).toBe("");
    expect(res.cookies.get("sb-test-auth-token")?.value).not.toBe(ROTATED.value);
    expect(res.cookies.get("untouched")).toBeUndefined();
  });

  it("returns 401 JSON with code session_replaced for protected APIs", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];
    mockSessionAccessToken = jwtWithSession(SID1);
    ensureResult = { data: SID2, error: null };

    const res = await middleware(
      new NextRequest("https://app.test/api/whatsapp/send", {
        method: "POST",
        headers: { cookie: "sb-test-auth-token=old-token" },
      }),
    );

    expect(res.status).toBe(401);
    const body = (await res.json()) as { code?: string; error?: string };
    expect(body.code).toBe("session_replaced");
    expect(body.error).toBe(enMessages.Api.common.sessionReplaced);
    expect(res.cookies.get("sb-test-auth-token")?.value).toBe("");
  });

  it("fails open on RPC/DB errors and logs only the error code", async () => {
    mockUser = { id: "user-1" };
    mockSessionAccessToken = jwtWithSession(SID1);
    ensureResult = { data: null, error: { code: "XX000" } };

    const res = await middleware(new NextRequest("https://app.test/dashboard"));

    expect(res.headers.get("location")).toBeNull();
    expect(console.warn).toHaveBeenCalledWith(
      "[middleware] session check failed; allowing request",
      { code: "XX000" },
    );
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(SID1);
  });

  it("allows tokens without a session_id claim without calling the RPC", async () => {
    mockUser = { id: "user-1" };
    mockSessionAccessToken = makeJwt(payloadWithSession(null));
    ensureResult = { data: SID2, error: null };

    const res = await middleware(new NextRequest("https://app.test/dashboard"));

    expect(res.headers.get("location")).toBeNull();
    expect(rpcCalls).toEqual([]);
  });

  it("exempts /auth/callback, /api/auth/session/activate and /logout", async () => {
    mockUser = { id: "user-1" };
    mockSessionAccessToken = jwtWithSession(SID1);
    ensureResult = { data: SID2, error: null };

    for (const path of [
      "/auth/callback?code=abc",
      "/api/auth/session/activate",
      "/logout",
    ]) {
      rpcCalls = [];
      const res = await middleware(new NextRequest(`https://app.test${path}`));
      expect(res.status).not.toBe(401);
      expect(res.headers.get("location")).toBeNull();
      expect(rpcCalls).toEqual([]);
    }
  });

  it("redirects a replaced session on /login to /login?reason instead of /dashboard", async () => {
    mockUser = { id: "user-1" };
    mockSessionAccessToken = jwtWithSession(SID1);
    ensureResult = { data: SID2, error: null };

    const res = await middleware(
      new NextRequest("https://app.test/login", {
        headers: { cookie: "sb-test-auth-token=old-token" },
      }),
    );

    expect(res.status).toBe(307);
    const location = new URL(res.headers.get("location")!);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("reason")).toBe("session_replaced");
    expect(res.cookies.get("sb-test-auth-token")?.value).toBe("");
  });

  it("keeps the invite redirect for a valid session on /login", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];
    mockSessionAccessToken = jwtWithSession(SID1);
    ensureResult = { data: SID1, error: null };

    const res = await middleware(
      new NextRequest("https://app.test/login?invite=abc123"),
    );

    expect(res.headers.get("location")).toContain("/join/abc123");
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it("does not call ensure for signed-out requests", async () => {
    mockUser = null;
    mockSessionAccessToken = jwtWithSession(SID1);

    const res = await middleware(new NextRequest("https://app.test/dashboard"));

    expect(res.status).toBe(307);
    expect(new URL(res.headers.get("location")!).pathname).toBe("/login");
    expect(rpcCalls).toEqual([]);
  });
});

describe("middleware — every dashboard route requires a session", () => {
  // Read the route group rather than hard-coding a list, so a new page added
  // under src/app/(dashboard)/ fails here until it is added to
  // protectedPaths. /flows, /agents and /notifications were missed that way
  // and rendered a broken page to signed-out visitors instead of redirecting.
  const dashboardRoutes = readdirSync(join(__dirname, "app", "(dashboard)"), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `/${entry.name}`);

  it("finds the dashboard route group", () => {
    expect(dashboardRoutes).toContain("/dashboard");
    expect(dashboardRoutes).toContain("/agenda");
  });

  it.each(dashboardRoutes)("redirects a signed-out visitor from %s to /login", async (route) => {
    mockUser = null;

    const res = await middleware(new NextRequest(`https://app.test${route}`));

    expect(res.status).toBe(307);
    expect(new URL(res.headers.get("location")!).pathname).toBe("/login");
  });
});
