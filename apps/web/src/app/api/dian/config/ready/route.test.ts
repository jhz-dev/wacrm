import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  setTestFeatureFlag,
  expectDianGateDenials,
  makeCtx,
  TEST_ACCOUNT_ID,
  type RouteResponseLike,
} from "@/lib/dian/route-test-helpers";

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeCtx> | null,
  moduleAllowed: true,
  calls: [] as Record<string, unknown>[],
  error: null as Error | null,
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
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
  supabaseAdmin: () => ({ tag: "admin-db" }),
}));

vi.mock("@/lib/dian/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dian/config")>();
  return {
    ...actual,
    markConfigReady: vi.fn(
      async (
        _db: unknown,
        _accountId: string,
        _actorId: string,
        options: Record<string, unknown>,
      ) => {
        h.calls.push(options);
        if (h.error) throw h.error;
        return { id: "cfg-1", status: "ready" };
      },
    ),
  };
});

import { POST } from "./route";
import { DianError } from "@/lib/dian/types";

type Res = RouteResponseLike;

function post(body?: unknown) {
  return POST(
    new Request("http://t/api/dian/config/ready", {
      method: "POST",
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    }),
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("admin", TEST_ACCOUNT_ID);
  h.moduleAllowed = true;
  setTestFeatureFlag(true);
  h.calls = [];
  h.error = null;
});

describe("POST /api/dian/config/ready", () => {
  it("requires admin + module + flag", async () => {
    await expectDianGateDenials(h, () => post({ markTestSetCompleted: true }), "admin");
  });

  it("passes explicit test-set confirmation to the domain", async () => {
    const res = await post({ markTestSetCompleted: true });
    expect(res.status).toBe(200);
    expect(h.calls).toEqual([{ markTestSetCompleted: true }]);
    expect(res.body.config).toMatchObject({ status: "ready" });
  });

  it("maps domain requirement failures to 409 codes", async () => {
    h.error = new DianError("provider_not_verified", "verify first");
    const res = await post({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("provider_not_verified");
  });

  it("rejects malformed JSON with 400", async () => {
    const res = await POST(
      new Request("http://t/api/dian/config/ready", {
        method: "POST",
        body: "{bad",
      }),
    ) as unknown as Res;
    expect(res.status).toBe(400);
    expect(h.calls).toEqual([]);
  });
});
