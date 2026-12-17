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
  services: [] as Record<string, unknown>[],
  staff: [{ id: "11111111-1111-4111-8111-111111111111" }] as { id: string }[],
  listCalls: [] as unknown[],
  createCalls: [] as Record<string, unknown>[],
  assignCalls: [] as Record<string, unknown>[],
  createResult: {
    ok: true,
    service: { id: "22222222-2222-4222-8222-222222222222", name: "Corte" },
  } as unknown,
  assignResult: { ok: true } as unknown,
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

vi.mock("@/lib/scheduling/services", () => ({
  listSchedulingServices: vi.fn(async (_db: unknown, accountId: string, opts: unknown) => {
    h.listCalls.push({ accountId, opts });
    return h.services;
  }),
  createSchedulingService: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
    h.createCalls.push(args);
    return h.createResult;
  }),
  setServiceStaff: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
    h.assignCalls.push(args);
    return h.assignResult;
  }),
}));

vi.mock("@/lib/scheduling/staff", () => ({
  listSchedulingStaff: vi.fn(async () => h.staff),
}));

import { GET, POST } from "./route";

type Res = RouteResponseLike;

const STAFF_ID = "11111111-1111-4111-8111-111111111111";

function get(url = "http://t/api/scheduling/services") {
  return GET(new Request(url)) as unknown as Promise<Res>;
}

function post(body: unknown) {
  return POST(
    new Request("http://t/api/scheduling/services", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("admin");
  h.moduleAllowed = true;
  h.services = [];
  h.listCalls = [];
  h.createCalls = [];
  h.assignCalls = [];
  h.createResult = {
    ok: true,
    service: { id: "22222222-2222-4222-8222-222222222222", name: "Corte" },
  };
  h.assignResult = { ok: true };
});

describe("GET /api/scheduling/services", () => {
  it("fails closed without session, module or kill switch", async () => {
    await expectSchedulingGateDenials(
      h,
      () => get(),
      "viewer",
    );
  });

  it("lists services under the session account with active filter", async () => {
    h.services = [{ id: "s-1", name: "Corte", account_id: "acc-1" }];
    const res = await get("http://t/api/scheduling/services?active=true");
    expect(res.status).toBe(200);
    expect(res.body.services).toEqual(h.services);
    expect(h.listCalls).toEqual([
      { accountId: "acc-1", opts: { activeOnly: true } },
    ]);
  });

  it("rate limits per user", async () => {
    await expectSchedulingRateLimited(() => get());
  });
});

describe("POST /api/scheduling/services", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectSchedulingGateDenials(
      h,
      () => post({ name: "Corte", duration_min: 30 }),
      "admin",
    );
  });

  it("creates a service for the session account and assigns staff", async () => {
    const res = await post({
      name: "Corte",
      durationMin: 30,
      price_cents: 5000000,
      staff_ids: [STAFF_ID],
    });
    expect(res.status).toBe(201);
    expect(h.createCalls[0]).toMatchObject({
      accountId: "acc-1",
      createdBy: "user-1",
      input: { name: "Corte", duration_min: 30, price_cents: 5000000 },
    });
    expect(h.assignCalls).toEqual([
      {
        accountId: "acc-1",
        serviceId: "22222222-2222-4222-8222-222222222222",
        staffIds: [STAFF_ID],
      },
    ]);
    expect(res.body.staff_ids).toEqual([STAFF_ID]);
  });

  it("rejects invalid JSON/types with 400 and no writes", async () => {
    expect((await post("no-json")).status).toBe(400);
    expect((await post({ name: 123 })).status).toBe(400);
    expect((await post({ staff_ids: ["not-a-uuid"] })).status).toBe(400);
    expect(h.createCalls).toEqual([]);
  });

  it("passes deposit fields through the request parser", async () => {
    const res = await post({
      name: "Consulta",
      duration_min: 30,
      price_cents: 5000000,
      deposit_required: true,
      deposit_type: "percent",
      deposit_value: 20,
    });
    expect(res.status).toBe(201);
    expect(h.createCalls[0]).toMatchObject({
      input: {
        deposit_required: true,
        deposit_type: "percent",
        deposit_value: 20,
      },
    });
    expect(
      (await post({ name: "Consulta", duration_min: 30, deposit_required: "yes" }))
        .status,
    ).toBe(400);
  });

  it("returns 400 when domain validation fails", async () => {
    h.createResult = {
      ok: false,
      code: "validation",
      errors: ["La duración debe estar entre 5 y 480 minutos."],
    };
    const res = await post({ name: "Corte", duration_min: 1 });
    expect(res.status).toBe(400);
  });

  it("returns 404 and does not create when assigning foreign staff", async () => {
    const res = await post({
      name: "Corte",
      duration_min: 30,
      staff_ids: ["33333333-3333-4333-8333-333333333333"],
    });
    expect(res.status).toBe(404);
    expect(h.createCalls).toEqual([]);
  });
});
