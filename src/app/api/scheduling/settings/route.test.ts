import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  expectSchedulingGateDenials,
  expectSchedulingRateLimited,
  makeCtx,
  type RouteResponseLike,
} from "@/lib/scheduling/route-test-helpers";

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeCtx> | null,
  moduleAllowed: true,
  db: { tag: "admin-db" },
  settings: { account_id: "acc-1", timezone: "America/Bogota" } as Record<string, unknown>,
  getCalls: [] as unknown[],
  upsertCalls: [] as Record<string, unknown>[],
  upsertResult: { ok: true, settings: { account_id: "acc-1" } } as unknown,
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number; headers?: Record<string, string> }) => ({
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

vi.mock("@/lib/scheduling/settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/scheduling/settings")>();
  return {
    ...actual,
    getSchedulingSettings: vi.fn(async (_db: unknown, accountId: string) => {
      h.getCalls.push(accountId);
      return h.settings;
    }),
    upsertSchedulingSettings: vi.fn(
      async (_db: unknown, accountId: string, input: Record<string, unknown>) => {
        h.upsertCalls.push({ accountId, input });
        return h.upsertResult;
      },
    ),
  };
});

import { GET, PATCH } from "./route";

function get() {
  return GET() as unknown as Promise<RouteResponseLike>;
}
function patch(body: unknown) {
  return PATCH(
    new Request("http://t/api/scheduling/settings", {
      method: "PATCH",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  ) as unknown as Promise<RouteResponseLike>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("admin");
  h.moduleAllowed = true;
  h.settings = { account_id: "acc-1", timezone: "America/Bogota" };
  h.getCalls = [];
  h.upsertCalls = [];
  h.upsertResult = { ok: true, settings: { account_id: "acc-1" } };
});

describe("GET /api/scheduling/settings", () => {
  it("fails closed without session, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => get(), "viewer");
  });

  it("returns resolved settings for the session account", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.settings).toEqual(h.settings);
    expect(h.getCalls).toEqual(["acc-1"]);
  });

  it("rate limits per user", async () => {
    await expectSchedulingRateLimited(() => get());
  });
});

describe("PATCH /api/scheduling/settings", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => patch({ timezone: "America/Bogota" }), "admin");
  });

  it("updates settings with alias mapping under the session account", async () => {
    const res = await patch({
      timezone: "America/Bogota",
      slotIntervalMin: 20,
      reminder_offsets_min: [1440, 60],
      portalEnabled: false,
      depositHoldMinutes: 45,
    });
    expect(res.status).toBe(200);
    expect(h.upsertCalls[0]).toEqual({
      accountId: "acc-1",
      input: {
        timezone: "America/Bogota",
        slot_interval_min: 20,
        reminder_offsets_min: [1440, 60],
        portal_enabled: false,
        deposit_hold_minutes: 45,
      },
    });
  });

  it("rejects empty, malformed and domain-invalid settings with 400", async () => {
    expect((await patch({})).status).toBe(400);
    expect((await patch({ slot_interval_min: "15" })).status).toBe(400);
    expect((await patch({ reminder_offsets_min: ["x"] })).status).toBe(400);
    expect(h.upsertCalls).toEqual([]);
    h.upsertResult = { ok: false, errors: ["x"] };
    expect((await patch({ slot_interval_min: 15 })).status).toBe(400);
  });
});
