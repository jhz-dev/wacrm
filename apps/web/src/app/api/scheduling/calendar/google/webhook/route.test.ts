import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetFeatureFlagsCacheForTests, __setFeatureFlagForTests } from "@/lib/feature-flags/server";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";
import { hashWatchToken } from "@/lib/scheduling/calendar/watch";
import type { RouteResponseLike } from "@/lib/scheduling/route-test-helpers";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const INTEGRATION_ID = "54000000-0000-4000-8000-0000000000a1";
const CHANNEL_ID = "chatteo-channel-1";
const CHANNEL_TOKEN = "raw-channel-token-xyz";
const RESOURCE_ID = "resource-1";

const h = vi.hoisted(() => ({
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

vi.mock("@/lib/automations/admin-client", () => ({
  supabaseAdmin: () => h.db,
}));

import { POST } from "./route";

function post(headers: Record<string, string>): Promise<RouteResponseLike> {
  return POST(
    new Request("http://localhost/api/scheduling/calendar/google/webhook", {
      method: "POST",
      headers,
    }),
  ) as unknown as Promise<RouteResponseLike>;
}

function validHeaders(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    "x-goog-channel-id": CHANNEL_ID,
    "x-goog-channel-token": CHANNEL_TOKEN,
    "x-goog-resource-id": RESOURCE_ID,
    "x-goog-resource-state": "exists",
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  h.tables = {
    calendar_integrations: [
      {
        id: INTEGRATION_ID,
        account_id: ACCOUNT_ID,
        staff_id: "22222222-2222-4222-8222-222222222222",
        provider: "google",
        status: "connected",
        watch_channel_id: CHANNEL_ID,
        watch_resource_id: RESOURCE_ID,
        watch_token_hash: hashWatchToken(CHANNEL_TOKEN),
        sync_requested_at: null,
        updated_at: "2026-12-15T12:00:00Z",
      },
    ],
  };
  h.db = createFakeDb(h.tables);
  __setFeatureFlagForTests("scheduling_google_sync_enabled", true);
});

afterEach(() => {
  __resetFeatureFlagsCacheForTests();
  vi.unstubAllEnvs();
});

describe("POST /api/scheduling/calendar/google/webhook", () => {
  it("is fail-closed when Google sync is disabled", async () => {
    __setFeatureFlagForTests("scheduling_google_sync_enabled", false);
    const res = await post(validHeaders());
    expect(res.status).toBe(503);
    expect(h.tables!.calendar_integrations[0].sync_requested_at).toBeNull();
  });

  it("rejects missing headers, unknown channels and bad tokens", async () => {
    expect((await post({})).status).toBe(400);
    expect(
      (await post(validHeaders({ "x-goog-channel-id": "unknown" }))).status,
    ).toBe(404);
    const badToken = await post(
      validHeaders({ "x-goog-channel-token": "wrong-token" }),
    );
    expect(badToken.status).toBe(401);
    const badResource = await post(
      validHeaders({ "x-goog-resource-id": "other-resource" }),
    );
    expect(badResource.status).toBe(401);
    expect(h.tables!.calendar_integrations[0].sync_requested_at).toBeNull();
    expect(JSON.stringify(badToken.body)).not.toContain(CHANNEL_TOKEN);
  });

  it("validates the channel and flags the integration for incremental sync", async () => {
    const res = await post(validHeaders());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(h.tables!.calendar_integrations[0].sync_requested_at).toBeTruthy();
    expect(JSON.stringify(res.body)).not.toContain(CHANNEL_TOKEN);
  });
});
