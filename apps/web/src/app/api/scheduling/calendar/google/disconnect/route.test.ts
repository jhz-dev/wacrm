import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetFeatureFlagsCacheForTests, __setFeatureFlagForTests } from "@/lib/feature-flags/server";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";
import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  expectSchedulingGateDenials,
  makeCtx,
  type RouteResponseLike,
} from "@/lib/scheduling/route-test-helpers";
import { encryptToken } from "@/lib/scheduling/calendar/encrypt";
import { hashWatchToken } from "@/lib/scheduling/calendar/watch";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const STAFF_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";
const INTEGRATION_ID = "54000000-0000-4000-8000-0000000000a1";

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

import { POST } from "./route";

function post(body: unknown): Promise<RouteResponseLike> {
  return POST(
    new Request("http://localhost/api/scheduling/calendar/google/disconnect", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  ) as unknown as Promise<RouteResponseLike>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("admin", ACCOUNT_ID, USER_ID);
  h.moduleAllowed = true;
  h.tables = {
    calendar_integrations: [
      {
        id: INTEGRATION_ID,
        account_id: ACCOUNT_ID,
        staff_id: STAFF_ID,
        provider: "google",
        provider_account_email: "staff@test.com",
        calendar_id: "primary",
        access_token_enc: encryptToken("access-token"),
        refresh_token_enc: encryptToken("refresh-token"),
        token_expires_at: new Date(Date.now() + 3600_000).toISOString(),
        scopes: [],
        status: "connected",
        watch_channel_id: "channel-1",
        watch_resource_id: "resource-1",
        watch_token_hash: hashWatchToken("channel-token"),
        watch_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        sync_token: "sync-1",
        sync_requested_at: null,
        last_synced_at: new Date().toISOString(),
        last_error: null,
        connected_by: USER_ID,
      },
    ],
    calendar_busy_blocks: [
      {
        id: "block-1",
        account_id: ACCOUNT_ID,
        integration_id: INTEGRATION_ID,
        external_event_id: "evt-1",
        starts_at: "2026-12-20T09:00:00Z",
        ends_at: "2026-12-20T10:00:00Z",
      },
    ],
  };
  h.db = createFakeDb(h.tables);
  __setFeatureFlagForTests("scheduling_google_sync_enabled", true);
  vi.stubEnv("GOOGLE_CLIENT_ID", "client-id");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "client-secret");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://app.test");
});

afterEach(() => {
  __resetFeatureFlagsCacheForTests();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("POST /api/scheduling/calendar/google/disconnect", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectSchedulingGateDenials(
      h,
      () => post({ staff_id: STAFF_ID }),
      "admin",
    );
  });

  it("returns 403 when the Google sync flag is off", async () => {
    __setFeatureFlagForTests("scheduling_google_sync_enabled", false);
    const res = await post({ staff_id: STAFF_ID });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "google_sync_disabled" });
  });

  it("validates the request body and staff id", async () => {
    expect((await post("not-json")).status).toBe(400);
    expect((await post({})).status).toBe(400);
    expect((await post({ staff_id: "bad" })).status).toBe(400);
  });

  it("returns 404 when there is no integration for the staff", async () => {
    const res = await post({
      staff_id: "99999999-9999-4999-8999-999999999999",
    });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: "not_found" });
  });

  it("revokes tokens, stops watch, clears busy blocks and marks revoked", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/revoke")) return new Response("", { status: 200 });
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const res = await post({ staff_id: STAFF_ID });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, status: "revoked" });
    const row = h.tables!.calendar_integrations[0];
    expect(row.status).toBe("revoked");
    expect(row.access_token_enc).toBeNull();
    expect(row.refresh_token_enc).toBeNull();
    expect(row.watch_channel_id).toBeNull();
    expect(h.tables!.calendar_busy_blocks).toHaveLength(0);
    expect(
      fetchMock.mock.calls.some(([url]) =>
        String(url).includes("oauth2.googleapis.com/revoke"),
      ),
    ).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain("token");
  });
});
