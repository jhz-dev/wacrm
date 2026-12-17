import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  getUser: vi.fn(),
  getSession: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: mocks.createClient,
}));

import { POST } from "./route";

const SID = "11111111-1111-4111-8111-111111111111";

function makeJwt(payload: unknown): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "HS256" })}.${encode(payload)}.sig`;
}

function post(
  headers: Record<string, string> = {},
  url = "https://app.test/api/auth/session/activate",
  body?: string,
): Request {
  return new Request(url, { method: "POST", headers, body });
}

beforeEach(() => {
  mocks.createClient.mockResolvedValue({
    auth: {
      getUser: mocks.getUser,
      getSession: mocks.getSession,
    },
    rpc: mocks.rpc,
  });
  mocks.getUser.mockResolvedValue({
    data: { user: { id: "user-1" } },
    error: null,
  });
  mocks.getSession.mockResolvedValue({
    data: { session: { access_token: makeJwt({ session_id: SID }) } },
  });
  mocks.rpc.mockResolvedValue({ error: null });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("POST /api/auth/session/activate", () => {
  it("rejects a cross-origin Origin header with 403 before touching auth", async () => {
    const res = await POST(post({ origin: "https://evil.test" }));
    expect(res.status).toBe(403);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it("accepts same-origin requests behind a proxy via x-forwarded-host", async () => {
    const res = await POST(
      post(
        { origin: "https://public.test", "x-forwarded-host": "public.test, internal.test" },
        "http://internal.test/api/auth/session/activate",
      ),
    );
    expect(res.status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith("activate_user_session");
  });

  it("returns 200 {ok:true} and calls activate_user_session without exposing the session_id", async () => {
    const res = await POST(post({ origin: "https://app.test" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: true });
    expect(text).not.toContain(SID);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(mocks.rpc).toHaveBeenCalledWith("activate_user_session");
  });

  it("ignores the request body and derives identity from the JWT only", async () => {
    const res = await POST(
      post(
        { origin: "https://app.test", "content-type": "application/json" },
        "https://app.test/api/auth/session/activate",
        JSON.stringify({ user_id: "victim-user", session_id: "22222222-2222-4222-8222-222222222222" }),
      ),
    );
    expect(res.status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith("activate_user_session");
    expect(JSON.stringify(mocks.rpc.mock.calls)).not.toContain("victim-user");
    expect(JSON.stringify(mocks.rpc.mock.calls)).not.toContain(
      "22222222-2222-4222-8222-222222222222",
    );

    // Malformed bodies are never parsed and do not break activation.
    const malformed = await POST(
      post({ origin: "https://app.test" }, undefined, "{not-json"),
    );
    expect(malformed.status).toBe(200);
  });

  it("returns 401 without a valid session", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
    const res = await POST(post({ origin: "https://app.test" }));
    expect(res.status).toBe(401);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("returns 401 when getUser reports an auth error", async () => {
    mocks.getUser.mockResolvedValue({
      data: { user: null },
      error: { message: "invalid token" },
    });
    const res = await POST(post({ origin: "https://app.test" }));
    expect(res.status).toBe(401);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("returns 422 when the access token has no session_id claim", async () => {
    mocks.getSession.mockResolvedValue({
      data: { session: { access_token: makeJwt({ sub: "user-1" }) } },
    });
    const res = await POST(post({ origin: "https://app.test" }));
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe("no_session_id");
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("returns 422 when there is no readable session", async () => {
    mocks.getSession.mockResolvedValue({ data: { session: null } });
    const res = await POST(post({ origin: "https://app.test" }));
    expect(res.status).toBe(422);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("returns 503 on an RPC failure and logs only the error code", async () => {
    mocks.rpc.mockResolvedValue({
      error: { code: "XX000", message: `db failed for ${SID}` },
    });
    const res = await POST(post({ origin: "https://app.test" }));
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe("activate_failed");
    expect(JSON.stringify(body)).not.toContain(SID);
    expect(console.warn).toHaveBeenCalledWith(
      "[POST /api/auth/session/activate] activate failed",
      { code: "XX000" },
    );
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(SID);
  });
});
