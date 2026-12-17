import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetFeatureFlagsCacheForTests, __setFeatureFlagForTests } from "@/lib/feature-flags/server";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";
import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  expectSchedulingGateDenials,
  makeCtx,
  type RouteResponseLike,
} from "@/lib/scheduling/route-test-helpers";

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

function call(): Promise<RouteResponseLike> {
  return GET() as unknown as Promise<RouteResponseLike>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("admin", ACCOUNT_ID, USER_ID);
  h.moduleAllowed = true;
  h.tables = {
    calendar_integrations: [
      {
        id: "54000000-0000-4000-8000-0000000000a1",
        account_id: ACCOUNT_ID,
        staff_id: STAFF_ID,
        provider: "google",
        provider_account_email: "staff@test.com",
        calendar_id: "primary",
        access_token_enc: "enc-access-secret",
        refresh_token_enc: "enc-refresh-secret",
        token_expires_at: "2026-12-20T12:00:00Z",
        scopes: ["openid"],
        status: "connected",
        watch_channel_id: "channel-secret",
        watch_resource_id: "resource-secret",
        watch_token_hash: "hash-secret",
        watch_expires_at: "2026-12-25T12:00:00Z",
        sync_token: "sync-secret",
        sync_requested_at: null,
        last_synced_at: "2026-12-15T12:00:00Z",
        last_error: null,
        connected_by: USER_ID,
        created_at: "2026-12-15T11:00:00Z",
        updated_at: "2026-12-15T12:00:00Z",
      },
    ],
    calendar_busy_blocks: [],
  };
  h.db = createFakeDb(h.tables);
  __setFeatureFlagForTests("scheduling_google_sync_enabled", false);
  vi.stubEnv("GOOGLE_CLIENT_ID", "");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "");
});

afterEach(() => {
  __resetFeatureFlagsCacheForTests();
  vi.unstubAllEnvs();
});

describe("GET /api/scheduling/calendar/google/status", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => call(), "admin");
  });

  it("reports flag/config state and only safe integration fields", async () => {
    const disabled = await call();
    expect(disabled.status).toBe(200);
    expect(disabled.body).toMatchObject({
      enabled: false,
      configured: false,
      integrations: [
        {
          id: "54000000-0000-4000-8000-0000000000a1",
          staff_id: STAFF_ID,
          provider: "google",
          status: "connected",
          provider_account_email: "staff@test.com",
        },
      ],
    });
    expect(JSON.stringify(disabled.body)).not.toContain("secret");
    expect(JSON.stringify(disabled.body)).not.toContain("token_enc");
    expect(JSON.stringify(disabled.body)).not.toContain("watch_token");
    expect(JSON.stringify(disabled.body)).not.toContain("sync_token");

    __setFeatureFlagForTests("scheduling_google_sync_enabled", true);
    vi.stubEnv("GOOGLE_CLIENT_ID", "client-id");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "client-secret");
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://app.test");
    const enabled = await call();
    expect(enabled.status).toBe(200);
    expect(enabled.body).toMatchObject({ enabled: true, configured: true });
  });

  it("fails closed with 500 if integrations cannot be loaded", async () => {
    h.db = createFakeDb(h.tables!, new Set(["calendar_integrations"]));
    const res = await call();
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: "load_failed" });
  });
});
