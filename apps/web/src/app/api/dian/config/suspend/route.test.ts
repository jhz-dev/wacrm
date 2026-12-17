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
  calls: [] as unknown[][],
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
    suspendConfig: vi.fn(async (...args: unknown[]) => {
      h.calls.push(args);
      return { id: "cfg-1", status: "suspended", suspendedReason: "cert" };
    }),
  };
});

import { POST } from "./route";

type Res = RouteResponseLike;

function post(body?: unknown) {
  return POST(
    new Request("http://t/api/dian/config/suspend", {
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
});

describe("POST /api/dian/config/suspend", () => {
  it("requires admin + module + flag", async () => {
    await expectDianGateDenials(h, () => post({ reason: "x" }), "admin");
  });

  it("suspends with the session account and optional reason", async () => {
    const res = await post({ reason: "cupo agotado" });
    expect(res.status).toBe(200);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].slice(1)).toEqual([
      TEST_ACCOUNT_ID,
      "user-1",
      "cupo agotado",
    ]);
    expect(res.body.config).toMatchObject({ status: "suspended" });
  });

  it("rejects invalid reason types and overlong reasons", async () => {
    expect((await post({ reason: 123 })).status).toBe(400);
    expect((await post({ reason: "x".repeat(301) })).status).toBe(400);
    expect(h.calls).toEqual([]);
  });
});
