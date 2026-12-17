import { describe, expect, it, vi } from "vitest";
import {
  ACTIVATE_PATH,
  activateUserSession,
  clearSupabaseAuthCookies,
  extractSessionIdFromAccessToken,
  isSameOriginRequest,
  isSessionEnforcementEnabled,
  isSupabaseAuthCookieName,
  isUuid,
  readSessionIdFromClient,
  resolveSessionId,
  SESSION_REPLACED_LOGIN_PATH,
  shouldExemptFromSessionCheck,
} from "./single-session";

const SID = "11111111-1111-4111-8111-111111111111";

function encodeSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function makeJwt(payload: unknown): string {
  return `${encodeSegment({ alg: "HS256", typ: "JWT" })}.${encodeSegment(payload)}.sig`;
}

describe("extractSessionIdFromAccessToken", () => {
  it("extracts and lowercases a valid session_id UUID", () => {
    const token = makeJwt({ sub: "user-1", session_id: SID.toUpperCase() });
    expect(extractSessionIdFromAccessToken(token)).toBe(SID);
  });

  it("handles unicode payload fields around the claim", () => {
    const token = makeJwt({ name: "José 😀", session_id: SID });
    expect(extractSessionIdFromAccessToken(token)).toBe(SID);
  });

  it("returns null when the token is missing, malformed or has no claim", () => {
    expect(extractSessionIdFromAccessToken(undefined)).toBeNull();
    expect(extractSessionIdFromAccessToken("")).toBeNull();
    expect(extractSessionIdFromAccessToken("not-a-jwt")).toBeNull();
    expect(extractSessionIdFromAccessToken("a.b")).toBeNull();
    expect(extractSessionIdFromAccessToken("a..c")).toBeNull();
    expect(extractSessionIdFromAccessToken(makeJwt({ sub: "user-1" }))).toBeNull();
  });

  it("returns null for a non-UUID or non-string claim", () => {
    expect(
      extractSessionIdFromAccessToken(makeJwt({ session_id: "not-a-uuid" })),
    ).toBeNull();
    expect(
      extractSessionIdFromAccessToken(makeJwt({ session_id: 123 })),
    ).toBeNull();
    expect(
      extractSessionIdFromAccessToken(makeJwt({ session_id: null })),
    ).toBeNull();
  });

  it("returns null for invalid base64, JSON or non-object payloads", () => {
    expect(extractSessionIdFromAccessToken("a.%%%%.c")).toBeNull();
    expect(
      extractSessionIdFromAccessToken(
        `a.${Buffer.from("{not json").toString("base64url")}.c`,
      ),
    ).toBeNull();
    expect(extractSessionIdFromAccessToken(makeJwt(SID))).toBeNull();
    expect(extractSessionIdFromAccessToken(makeJwt([SID]))).toBeNull();
  });
});

describe("isUuid", () => {
  it("accepts canonical UUIDs and rejects other strings", () => {
    expect(isUuid(SID)).toBe(true);
    expect(isUuid(SID.toUpperCase())).toBe(true);
    expect(isUuid("not-a-uuid")).toBe(false);
    expect(isUuid(null)).toBe(false);
  });
});

describe("isSessionEnforcementEnabled", () => {
  it("is default OFF and only enables on explicit true", () => {
    expect(isSessionEnforcementEnabled({})).toBe(false);
    expect(isSessionEnforcementEnabled({ SINGLE_SESSION_ENFORCED: "" })).toBe(false);
    expect(isSessionEnforcementEnabled({ SINGLE_SESSION_ENFORCED: "false" })).toBe(false);
    expect(isSessionEnforcementEnabled({ SINGLE_SESSION_ENFORCED: "1" })).toBe(false);
    expect(isSessionEnforcementEnabled({ SINGLE_SESSION_ENFORCED: "yes" })).toBe(false);
    expect(isSessionEnforcementEnabled({ SINGLE_SESSION_ENFORCED: "true" })).toBe(true);
    expect(isSessionEnforcementEnabled({ SINGLE_SESSION_ENFORCED: " TRUE " })).toBe(true);
  });
});

describe("readSessionIdFromClient / resolveSessionId", () => {
  it("reads getSession().access_token without calling getUser", async () => {
    const getSession = vi.fn().mockResolvedValue({
      data: { session: { access_token: makeJwt({ session_id: SID }) } },
    });
    const sid = await readSessionIdFromClient({ auth: { getSession } });
    expect(sid).toBe(SID);
    expect(getSession).toHaveBeenCalledTimes(1);
  });

  it("returns null when there is no session", async () => {
    const sid = await readSessionIdFromClient({
      auth: { getSession: async () => ({ data: { session: null } }) },
    });
    expect(sid).toBeNull();
  });

  it("validates via getUser first and returns null when signed out", async () => {
    const calls: string[] = [];
    const getUser = vi.fn(async () => {
      calls.push("getUser");
      return { data: { user: null } };
    });
    const getSession = vi.fn(async () => {
      calls.push("getSession");
      return { data: { session: null } };
    });
    expect(await resolveSessionId({ auth: { getUser, getSession } })).toBeNull();
    expect(calls).toEqual(["getUser"]);
  });

  it("decodes the refreshed access token after getUser", async () => {
    const calls: string[] = [];
    const getUser = vi.fn(async () => {
      calls.push("getUser");
      return { data: { user: { id: "user-1" } } };
    });
    const getSession = vi.fn(async () => {
      calls.push("getSession");
      return { data: { session: { access_token: makeJwt({ session_id: SID }) } } };
    });
    expect(await resolveSessionId({ auth: { getUser, getSession } })).toBe(SID);
    expect(calls).toEqual(["getUser", "getSession"]);
  });
});

describe("shouldExemptFromSessionCheck", () => {
  it("exempts callback, activate and logout paths only", () => {
    expect(shouldExemptFromSessionCheck("/auth/callback")).toBe(true);
    expect(shouldExemptFromSessionCheck("/auth")).toBe(true);
    expect(shouldExemptFromSessionCheck("/api/auth/session/activate")).toBe(true);
    expect(shouldExemptFromSessionCheck("/api/auth/session")).toBe(true);
    expect(shouldExemptFromSessionCheck("/logout")).toBe(true);
    expect(shouldExemptFromSessionCheck("/login")).toBe(false);
    expect(shouldExemptFromSessionCheck("/dashboard")).toBe(false);
    expect(shouldExemptFromSessionCheck("/api/whatsapp/send")).toBe(false);
    expect(shouldExemptFromSessionCheck("/authz")).toBe(false);
  });
});

describe("clearSupabaseAuthCookies", () => {
  it("matches plain, chunked and prefixed auth-token cookies only", () => {
    expect(isSupabaseAuthCookieName("sb-test-auth-token")).toBe(true);
    expect(isSupabaseAuthCookieName("sb-test-auth-token.0")).toBe(true);
    expect(isSupabaseAuthCookieName("sb-test-auth-token-code-verifier")).toBe(true);
    expect(isSupabaseAuthCookieName("sb-test-auth-token.1")).toBe(true);
    expect(isSupabaseAuthCookieName("sb-test-other")).toBe(false);
    expect(isSupabaseAuthCookieName("other")).toBe(false);
    expect(isSupabaseAuthCookieName("sb-")).toBe(false);
  });

  it("expires every auth cookie variant with path / and maxAge 0", () => {
    const set = vi.fn();
    clearSupabaseAuthCookies(
      {
        cookies: {
          getAll: () => [
            { name: "sb-test-auth-token.0" },
            { name: "sb-test-auth-token.1" },
            { name: "sb-test-auth-token-code-verifier" },
            { name: "other-cookie" },
            { name: "sb-test-other" },
          ],
        },
      },
      { cookies: { set } },
    );

    expect(set).toHaveBeenCalledTimes(3);
    expect(set).toHaveBeenCalledWith("sb-test-auth-token.0", "", {
      maxAge: 0,
      path: "/",
    });
    expect(set).toHaveBeenCalledWith("sb-test-auth-token.1", "", {
      maxAge: 0,
      path: "/",
    });
    expect(set).toHaveBeenCalledWith(
      "sb-test-auth-token-code-verifier",
      "",
      { maxAge: 0, path: "/" },
    );
    expect(set).not.toHaveBeenCalledWith("other-cookie", expect.anything(), expect.anything());
    expect(set).not.toHaveBeenCalledWith("sb-test-other", expect.anything(), expect.anything());
  });
});

describe("isSameOriginRequest", () => {
  function req(url: string, headers: Record<string, string>) {
    return {
      url,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    };
  }

  it("allows requests with no Origin header", () => {
    expect(isSameOriginRequest(req("https://app.test/api", {}))).toBe(true);
  });

  it("allows a same-host Origin against host or URL host", () => {
    expect(
      isSameOriginRequest(
        req("http://internal/api", { origin: "https://app.test", host: "app.test" }),
      ),
    ).toBe(true);
    expect(
      isSameOriginRequest(
        req("https://app.test/api", { origin: "https://app.test" }),
      ),
    ).toBe(true);
  });

  it("uses the first x-forwarded-host behind a proxy", () => {
    expect(
      isSameOriginRequest(
        req("http://internal/api", {
          origin: "https://public.test",
          "x-forwarded-host": "public.test, internal.test",
        }),
      ),
    ).toBe(true);
  });

  it("rejects cross-origin and invalid Origin headers", () => {
    expect(
      isSameOriginRequest(
        req("https://app.test/api", {
          origin: "https://evil.test",
          host: "app.test",
        }),
      ),
    ).toBe(false);
    expect(
      isSameOriginRequest(
        req("https://app.test/api", { origin: "null", host: "app.test" }),
      ),
    ).toBe(false);
  });
});

describe("activateUserSession", () => {
  it("POSTs the activate endpoint with same-origin credentials", async () => {
    const fetcher = vi.fn(async () => ({ ok: true }));
    expect(await activateUserSession(fetcher)).toBe(true);
    expect(fetcher).toHaveBeenCalledWith(ACTIVATE_PATH, {
      method: "POST",
      credentials: "same-origin",
    });
  });

  it("returns false on HTTP failure or network error", async () => {
    expect(await activateUserSession(async () => ({ ok: false }))).toBe(false);
    expect(
      await activateUserSession(async () => {
        throw new Error("network down");
      }),
    ).toBe(false);
  });
});

describe("session-replaced login path", () => {
  it("points /login at the session_replaced reason", () => {
    expect(SESSION_REPLACED_LOGIN_PATH).toBe("/login?reason=session_replaced");
  });
});
