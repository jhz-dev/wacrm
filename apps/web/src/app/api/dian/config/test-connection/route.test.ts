import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import { encryptSecret } from "@/lib/dian/credentials";
import { createFakeDianDb, makeConfigRow } from "@/lib/dian/fake-db.test-helper";
import { FakeDianProvider } from "@/lib/dian/provider/fake";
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
  db: null as unknown,
  verifyCalls: 0,
  verifyResult: {
    ok: true,
    environment: "test",
    providerAccountRef: "sub-1",
    certificateExpiresAt: "2030-01-01",
  } as unknown,
  verifiedCalls: [] as Record<string, unknown>[],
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
  supabaseAdmin: () => h.db,
}));

vi.mock("@/lib/dian/provider", () => ({
  resolveDianProvider: () => ({
    verifyConnection: async () => {
      h.verifyCalls += 1;
      if (h.verifyResult instanceof Error) throw h.verifyResult;
      return h.verifyResult;
    },
  }),
}));

vi.mock("@/lib/dian/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dian/config")>();
  return {
    ...actual,
    markProviderVerified: vi.fn(
      async (
        _db: unknown,
        _accountId: string,
        result: Record<string, unknown>,
      ) => {
        h.verifiedCalls.push(result);
        return { id: "cfg-1", status: "validated", providerVerifiedAt: "now" };
      },
    ),
  };
});

import { POST } from "./route";

type Res = RouteResponseLike;

function post() {
  return POST() as unknown as Promise<Res>;
}

function config(overrides: Record<string, unknown> = {}) {
  return makeConfigRow({
    account_id: TEST_ACCOUNT_ID,
    status: "validated",
    environment: "test",
    legal_name: "Emisor SAS",
    organization_type: "1",
    tax_level_code: "48",
    nit: "900123456",
    dv: "8",
    municipality_code: "11001",
    address: "Calle 1",
    email: "emisor@example.test",
    prefix: "FE",
    range_from: 1,
    range_to: 100,
    provider_token_enc: encryptSecret("super-secret-token"),
    ...overrides,
  });
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  h.ctx = makeCtx("admin", TEST_ACCOUNT_ID);
  h.moduleAllowed = true;
  setTestFeatureFlag(true);
  h.verifyCalls = 0;
  h.verifyResult = {
    ok: true,
    environment: "test",
    providerAccountRef: "sub-1",
    certificateExpiresAt: "2030-01-01",
  };
  h.verifiedCalls = [];
  h.db = createFakeDianDb({ dian_configs: [config()] }).db;
});

describe("POST /api/dian/config/test-connection", () => {
  it("requires admin + module + flag", async () => {
    await expectDianGateDenials(h, () => post(), "admin");
  });

  it("returns 409 config_not_ready for draft/suspended without calling the provider", async () => {
    for (const status of ["draft", "suspended"]) {
      h.db = createFakeDianDb({
        dian_configs: [config({ status })],
      }).db;
      const res = await post();
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("config_not_ready");
    }
    expect(h.verifyCalls).toBe(0);
  });

  it("verifies the connection and persists verification metadata", async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(h.verifyCalls).toBe(1);
    expect(h.verifiedCalls).toEqual([
      { providerAccountRef: "sub-1", certificateExpiresAt: "2030-01-01" },
    ]);
    expect(JSON.stringify(res.body)).not.toContain("super-secret-token");
  });

  it("redacts secrets from provider errors and never logs plaintext", async () => {
    const providerErr = new Error("upstream failed with super-secret-token");
    (providerErr as Error & { code?: string }).code = "provider_error";
    h.verifyResult = providerErr;
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(String(res.body.error)).not.toContain("super-secret-token");
    const warnCalls = (
      console.warn as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls;
    expect(JSON.stringify(warnCalls)).not.toContain("super-secret-token");
    expect(h.verifiedCalls).toEqual([]);
  });

  it("handles ok=false responses with a sanitized message", async () => {
    h.verifyResult = {
      ok: false,
      environment: "test",
      message: "bad token super-secret-token",
    };
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(String(res.body.error)).not.toContain("super-secret-token");
  });

  it("returns 409 when no config exists", async () => {
    h.db = createFakeDianDb().db;
    const res = await post();
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("config_not_ready");
    expect(h.verifyCalls).toBe(0);
  });
});

// Keep the fake provider import exercised so tests stay linked to the contract.
void FakeDianProvider;
