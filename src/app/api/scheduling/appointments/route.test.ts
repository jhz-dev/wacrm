import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";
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
  db: null as unknown,
  bookCalls: [] as Record<string, unknown>[],
  bookResult: { ok: false } as unknown,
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

vi.mock("@/lib/scheduling/booking", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/scheduling/booking")>();
  return {
    ...actual,
    bookAppointment: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
      h.bookCalls.push(args);
      return h.bookResult;
    }),
  };
});

import { GET, POST } from "./route";

type Res = RouteResponseLike;

const CONTACT_ID = "66666666-6666-4666-8666-666666666666";
const SERVICE_ID = "55555555-5555-4555-8555-555555555555";
const STAFF_ID = "11111111-1111-4111-8111-111111111111";
const CONV_ID = "77777777-7777-4777-8777-777777777777";
const REQUEST_ID = "88888888-8888-4888-8888-888888888888";

let tables: FakeTables;

function seedTables(): FakeTables {
  return {
    appointments: [
      {
        id: "a-1",
        account_id: "acc-1",
        contact_id: CONTACT_ID,
        service_id: SERVICE_ID,
        staff_id: STAFF_ID,
        starts_at: "2026-12-20T15:00:00.000Z",
        ends_at: "2026-12-20T15:30:00.000Z",
        status: "confirmed",
      },
      {
        id: "a-2",
        account_id: "acc-1",
        contact_id: CONTACT_ID,
        service_id: SERVICE_ID,
        staff_id: STAFF_ID,
        starts_at: "2026-12-21T15:00:00.000Z",
        ends_at: "2026-12-21T15:30:00.000Z",
        status: "cancelled",
      },
      {
        id: "a-other",
        account_id: "acc-2",
        contact_id: CONTACT_ID,
        service_id: SERVICE_ID,
        staff_id: STAFF_ID,
        starts_at: "2026-12-20T15:00:00.000Z",
        ends_at: "2026-12-20T15:30:00.000Z",
        status: "confirmed",
      },
    ] as never[],
  };
}

function get(query = "") {
  return GET(new Request(`http://t/api/scheduling/appointments${query}`)) as unknown as Promise<Res>;
}
function post(body: unknown) {
  return POST(
    new Request("http://t/api/scheduling/appointments", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("agent");
  h.moduleAllowed = true;
  tables = seedTables();
  h.db = createFakeDb(tables);
  h.bookCalls = [];
  h.bookResult = {
    ok: true,
    appointmentId: "a-new",
    status: "confirmed",
    expiresAt: null,
    startsAt: "2026-12-20T15:00:00.000Z",
    endsAt: "2026-12-20T15:30:00.000Z",
    timezone: "America/Bogota",
    serviceId: SERVICE_ID,
    staffId: STAFF_ID,
    priceCents: 5000000,
  };
});

describe("GET /api/scheduling/appointments", () => {
  it("fails closed without session, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => get(), "viewer");
  });

  it("lists only session-account appointments with filters", async () => {
    const res = await get(
      `?from=2026-12-20T00:00:00Z&to=2026-12-20T23:59:59Z&status=confirmed&staff_id=${STAFF_ID}`,
    );
    expect(res.status).toBe(200);
    const ids = (res.body.appointments as { id: string }[]).map((a) => a.id);
    expect(ids).toEqual(["a-1"]);
  });

  it("rejects malformed filters with 400", async () => {
    expect((await get("?status=nope")).status).toBe(400);
    expect((await get("?from=not-iso")).status).toBe(400);
    expect((await get("?staff_id=bad")).status).toBe(400);
  });

  it("enriches appointments additively with service, staff and contact names", async () => {
    tables.scheduling_services = [
      { id: SERVICE_ID, account_id: "acc-1", name: "Consulta inicial" },
    ];
    tables.scheduling_staff = [
      { id: STAFF_ID, account_id: "acc-1", name: "Dra. Ana" },
    ];
    tables.contacts = [
      {
        id: CONTACT_ID,
        account_id: "acc-1",
        name: "Sofía Pérez",
        phone: "+573001112233",
      },
    ];
    const res = await get("?status=confirmed");
    expect(res.status).toBe(200);
    expect(res.body.appointments).toEqual([
      expect.objectContaining({
        id: "a-1",
        service_name: "Consulta inicial",
        staff_name: "Dra. Ana",
        contact_name: "Sofía Pérez",
        contact_phone: "+573001112233",
      }),
    ]);
  });

  it("rate limits per user", async () => {
    await expectSchedulingRateLimited(() => get());
  });
});

describe("POST /api/scheduling/appointments", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectSchedulingGateDenials(
      h,
      () =>
        post({
          contact_id: CONTACT_ID,
          service_id: SERVICE_ID,
          staff_id: STAFF_ID,
          starts_at: "2026-12-20T15:00:00Z",
        }),
      "agent",
    );
  });

  it("books a manual appointment (source human) for the session account", async () => {
    const res = await post({
      contactId: CONTACT_ID,
      service_id: SERVICE_ID,
      staffId: STAFF_ID,
      startsAt: "2026-12-20T15:00:00Z",
      conversationId: CONV_ID,
      notes: "  Primera vez  ",
      requestId: REQUEST_ID,
    });
    expect(res.status).toBe(201);
    expect(h.bookCalls[0]).toEqual({
      accountId: "acc-1",
      contactId: CONTACT_ID,
      conversationId: CONV_ID,
      serviceId: SERVICE_ID,
      staffId: STAFF_ID,
      startsAt: "2026-12-20T15:00:00Z",
      holdId: null,
      source: "human",
      notes: "Primera vez",
      idempotencyKey: REQUEST_ID,
    });
    expect(res.body.appointment).toMatchObject({
      id: "a-new",
      status: "confirmed",
      starts_at: "2026-12-20T15:00:00.000Z",
    });
  });

  it("maps conflicts (slot_taken/hold_expired) to 409 and not_found to 404", async () => {
    h.bookResult = { ok: false, errorCode: "slot_taken", error: "x" };
    const conflict = await post({
      contact_id: CONTACT_ID,
      service_id: SERVICE_ID,
      staff_id: STAFF_ID,
      starts_at: "2026-12-20T15:00:00Z",
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("slot_taken");

    h.bookResult = { ok: false, errorCode: "hold_expired", error: "x" };
    expect(
      (
        await post({
          contact_id: CONTACT_ID,
          service_id: SERVICE_ID,
          staff_id: STAFF_ID,
          starts_at: "2026-12-20T15:00:00Z",
          hold_id: "99999999-9999-4999-8999-999999999999",
        })
      ).status,
    ).toBe(409);

    h.bookResult = { ok: false, errorCode: "contact_not_found", error: "x" };
    expect(
      (
        await post({
          contact_id: CONTACT_ID,
          service_id: SERVICE_ID,
          staff_id: STAFF_ID,
          starts_at: "2026-12-20T15:00:00Z",
        })
      ).status,
    ).toBe(404);
  });

  it("re-sends the same idempotency key on retry without changing the contract", async () => {
    const body = {
      contact_id: CONTACT_ID,
      service_id: SERVICE_ID,
      staff_id: STAFF_ID,
      starts_at: "2026-12-20T15:00:00Z",
      request_id: REQUEST_ID,
    };
    const first = await post(body);
    const second = await post(body);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect((first.body.appointment as { id: string }).id).toBe(
      (second.body.appointment as { id: string }).id,
    );
    expect(h.bookCalls.map((c) => c.idempotencyKey)).toEqual([
      REQUEST_ID,
      REQUEST_ID,
    ]);
  });

  it("rejects invalid payloads with 400 and never calls the RPC", async () => {
    expect((await post("bad")).status).toBe(400);
    expect(
      (
        await post({
          contact_id: "bad",
          service_id: SERVICE_ID,
          staff_id: STAFF_ID,
          starts_at: "2026-12-20T15:00:00Z",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post({
          contact_id: CONTACT_ID,
          service_id: SERVICE_ID,
          staff_id: STAFF_ID,
          starts_at: "2026-12-20",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post({
          contact_id: CONTACT_ID,
          service_id: SERVICE_ID,
          staff_id: STAFF_ID,
          starts_at: "2026-12-20T15:00:00Z",
          notes: "x".repeat(1001),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post({
          contact_id: CONTACT_ID,
          service_id: SERVICE_ID,
          staff_id: STAFF_ID,
          starts_at: "2026-12-20T15:00:00Z",
          request_id: "bad",
        })
      ).status,
    ).toBe(400);
    expect(h.bookCalls).toEqual([]);
  });
});
