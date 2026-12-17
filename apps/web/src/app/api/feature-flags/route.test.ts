import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FLAG_KEYS,
  FLAG_REGISTRY,
} from "@chatteo/feature-flags";

import { createFakeFeatureFlagAdmin } from "@/lib/feature-flags/fake-admin.test-helper";

const h = vi.hoisted(() => ({
  admin: null as unknown,
  unauthorized: false,
}));

vi.mock("@/lib/billing/admin-client", () => ({
  supabaseAdmin: () => h.admin,
}));

vi.mock("@/lib/auth/account", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/account")>();
  return {
    ...actual,
    getCurrentAccount: vi.fn(async () => {
      if (h.unauthorized) throw new actual.UnauthorizedError();
      return {
        supabase: {},
        userId: "user-1",
        accountId: "acc-1",
        role: "admin",
        account: { id: "acc-1", name: "Test" },
      };
    }),
  };
});

import {
  __resetFeatureFlagsCacheForTests,
} from "@/lib/feature-flags/server";
import { GET } from "./route";

beforeEach(() => {
  __resetFeatureFlagsCacheForTests();
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://test.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-role-test");
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.unauthorized = false;
});

afterEach(() => {
  __resetFeatureFlagsCacheForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("GET /api/feature-flags", () => {
  it("returns 401 without a session", async () => {
    h.unauthorized = true;
    const res = await GET();
    expect(res.status).toBe(401);
  });

  it("returns evaluated flags and entitlements scoped to the caller, no-store", async () => {
    const fake = createFakeFeatureFlagAdmin({
      flagRows: [
        { key: "parser_enabled", default_enabled: true, status: "active" },
        { key: "dian_enabled", default_enabled: false, status: "active" },
      ],
      ruleRows: [
        {
          id: "secret-rule-id",
          flag_key: "dian_enabled",
          priority: 0,
          subject_type: "account",
          subject_id: "acc-1",
          enabled: true,
          rollout_percentage: null,
          starts_at: null,
          ends_at: null,
          created_at: "2026-12-01T00:00:00Z",
        },
      ],
      featureRows: [{ key: "scheduling" }, { key: "payments.wompi_byoa" }],
      rpcHandler: (_fn, args) => ({
        data: args.target_feature_key === "scheduling",
        error: null,
      }),
    });
    h.admin = fake.admin;

    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as {
      flags: Record<string, boolean>;
      features: Record<string, boolean>;
    };
    expect(Object.keys(body).sort()).toEqual(["features", "flags"]);
    expect(Object.keys(body.flags).sort()).toEqual([...FLAG_KEYS].sort());
    expect(body.flags.parser_enabled).toBe(true);
    expect(body.flags.dian_enabled).toBe(true);
    expect(body.features).toEqual({
      scheduling: true,
      "payments.wompi_byoa": false,
    });
    const wire = JSON.stringify(body);
    expect(wire).not.toContain("secret-rule-id");
    expect(wire).not.toContain("subject_id");
    expect(wire).not.toContain("default_enabled");
  });

  it("fails closed to registry defaults + false entitlements when the DB is unavailable", async () => {
    const fake = createFakeFeatureFlagAdmin({
      flagsError: { code: "XX000", message: "down" },
      rulesError: { code: "XX000", message: "down" },
      featuresError: { message: "down" },
      rpcResult: { data: null, error: { message: "down" } },
    });
    h.admin = fake.admin;

    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as {
      flags: Record<string, boolean>;
      features: Record<string, boolean>;
    };
    for (const key of FLAG_KEYS) {
      expect(body.flags[key]).toBe(FLAG_REGISTRY[key].defaultEnabled);
    }
    expect(Object.values(body.features).every((value) => value === false)).toBe(
      true,
    );
  });
});
