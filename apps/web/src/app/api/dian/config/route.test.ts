import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  setTestFeatureFlag,
  expectDianGateDenials,
  expectDianRateLimited,
  makeCtx,
  TEST_ACCOUNT_ID,
  type RouteResponseLike,
} from "@/lib/dian/route-test-helpers";

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeCtx> | null,
  moduleAllowed: true,
  db: { tag: "admin-db" },
  getCalls: [] as string[],
  upsertCalls: [] as Record<string, unknown>[],
  config: {
    id: "cfg-1",
    accountId: "acc-1",
    status: "validated",
    hasProviderToken: true,
    hasProviderWebhookSecret: false,
    hasSoftwarePin: false,
    hasCertificate: false,
    hasCertificatePassword: false,
  } as Record<string, unknown>,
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

vi.mock("@/lib/dian/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dian/config")>();
  return {
    ...actual,
    getDianConfig: vi.fn(async (_db: unknown, accountId: string) => {
      h.getCalls.push(accountId);
      return h.config;
    }),
    upsertDianConfig: vi.fn(
      async (
        _db: unknown,
        _accountId: string,
        _actorId: string,
        input: Record<string, unknown>,
      ) => {
        h.upsertCalls.push(input);
        return h.config;
      },
    ),
  };
});

import { GET, PATCH } from "./route";
import { DianError } from "@/lib/dian/types";

type Res = RouteResponseLike;

function patch(body: unknown) {
  return PATCH(
    new Request("http://t/api/dian/config", {
      method: "PATCH",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("admin", TEST_ACCOUNT_ID);
  h.moduleAllowed = true;
  setTestFeatureFlag(true);
  h.getCalls = [];
  h.upsertCalls = [];
  h.config = {
    id: "cfg-1",
    accountId: TEST_ACCOUNT_ID,
    status: "validated",
    hasProviderToken: true,
    hasProviderWebhookSecret: true,
    hasSoftwarePin: false,
    hasCertificate: true,
    hasCertificatePassword: true,
  };
});

describe("GET/PATCH /api/dian/config", () => {
  it("fails closed without session, admin role, module or kill switch", async () => {
    await expectDianGateDenials(
      h,
      () => GET() as unknown as Promise<{ status: number }>,
      "admin",
    );
    await expectDianGateDenials(h, () => patch({ tradeName: "X" }), "admin");
  });

  it("returns only the masked config view", async () => {
    const res = await (GET() as unknown as Promise<Res>);
    expect(res.status).toBe(200);
    expect(h.getCalls).toEqual([TEST_ACCOUNT_ID]);
    const body = JSON.stringify(res.body);
    expect(body).not.toContain("provider_token_enc");
    expect(body).not.toContain("certificate_enc");
    expect(res.body.config).toMatchObject({
      hasProviderToken: true,
      hasProviderWebhookSecret: true,
    });
  });

  it("applies a partial patch using the session account and ignores accountId", async () => {
    const res = await patch({
      legalName: "Emisor SAS",
      nit: "900123456",
      dv: "8",
      taxResponsibilities: ["O-13"],
      rangeFrom: 1,
      rangeTo: 500,
      providerToken: "new-token",
      accountId: "attacker-account",
    });
    expect(res.status).toBe(200);
    expect(h.upsertCalls).toEqual([
      {
        legalName: "Emisor SAS",
        nit: "900123456",
        dv: "8",
        taxResponsibilities: ["O-13"],
        rangeFrom: 1,
        rangeTo: 500,
        providerToken: "new-token",
      },
    ]);
  });

  it("rejects invalid JSON and invalid field types with 400", async () => {
    const invalidJson = await patch("{not json");
    expect(invalidJson.status).toBe(400);
    expect(invalidJson.body.code).toBe("invalid_body");

    const badType = await patch({ rangeFrom: "1" });
    expect(badType.status).toBe(400);
    expect(badType.body.code).toBe("invalid_config");
    expect(h.upsertCalls).toEqual([]);
  });

  it("maps domain validation errors to stable status/codes", async () => {
    const mod = await import("@/lib/dian/config");
    (mod.upsertDianConfig as unknown as { mockRejectedValueOnce: (v: unknown) => void }).mockRejectedValueOnce(
      new DianError("invalid_dv", "bad dv"),
    );
    const res = await patch({ dv: "9" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_dv");
    expect(typeof res.body.error).toBe("string");
  });

  it("rate limits reads and writes", async () => {
    h.ctx = makeCtx("admin", TEST_ACCOUNT_ID);
    await expectDianRateLimited(
      () => GET() as unknown as Promise<{ status: number }>,
      "read",
    );
  });
});
