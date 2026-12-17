import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  setTestFeatureFlag,
  expectDianGateDenials,
  expectDianRateLimited,
  makeCtx,
  TEST_ACCOUNT_ID,
  TEST_CONTACT_ID,
  type RouteResponseLike,
} from "@/lib/dian/route-test-helpers";

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeCtx> | null,
  moduleAllowed: true,
  listCalls: [] as string[],
  upsertCalls: [] as Record<string, unknown>[],
  profiles: [{ id: "profile-1", contact_id: "contact-1" }] as unknown[],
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

vi.mock("@/lib/dian/contact-profiles", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dian/contact-profiles")>();
  return {
    ...actual,
    listContactProfiles: vi.fn(async (_db: unknown, accountId: string) => {
      h.listCalls.push(accountId);
      return h.profiles;
    }),
    upsertContactProfile: vi.fn(
      async (
        _db: unknown,
        _accountId: string,
        contactId: string,
        input: Record<string, unknown>,
        actorId: string,
      ) => {
        h.upsertCalls.push({ contactId, input, actorId });
        return { id: "profile-1", contact_id: contactId, ...input };
      },
    ),
  };
});

import { GET, POST } from "./route";

type Res = RouteResponseLike;

function post(body: unknown) {
  return POST(
    new Request("http://t/api/dian/contact-profiles", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("agent", TEST_ACCOUNT_ID);
  h.moduleAllowed = true;
  setTestFeatureFlag(true);
  h.listCalls = [];
  h.upsertCalls = [];
});

describe("GET/POST /api/dian/contact-profiles", () => {
  it("fails closed for viewer list and agent upsert", async () => {
    await expectDianGateDenials(
      h,
      () => GET() as unknown as Promise<{ status: number }>,
      "viewer",
    );
    await expectDianGateDenials(
      h,
      () => post({ contactId: TEST_CONTACT_ID, doc_number: "900123456" }),
      "agent",
    );
  });

  it("lists profiles account-scoped", async () => {
    h.ctx = makeCtx("viewer", TEST_ACCOUNT_ID);
    const res = await (GET() as unknown as Promise<Res>);
    expect(res.status).toBe(200);
    expect(h.listCalls).toEqual([TEST_ACCOUNT_ID]);
    expect(res.body.profiles).toEqual(h.profiles);
  });

  it("maps camelCase body fields to the domain input", async () => {
    const res = await post({
      contactId: TEST_CONTACT_ID,
      docType: "31",
      docNumber: "900123456",
      dv: "8",
      municipalityCode: "11001",
      taxResponsibilities: ["O-13"],
    });
    expect(res.status).toBe(200);
    expect(h.upsertCalls).toEqual([
      {
        contactId: TEST_CONTACT_ID,
        actorId: "user-1",
        input: {
          doc_type: "31",
          doc_number: "900123456",
          dv: "8",
          municipality_code: "11001",
          tax_responsibilities: ["O-13"],
        },
      },
    ]);
  });

  it("rejects missing contactId and invalid field types", async () => {
    expect((await post({ docNumber: "900123456" })).status).toBe(400);
    const bad = await post({ contactId: TEST_CONTACT_ID, address: 123 });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("invalid_contact_profile");
    expect(h.upsertCalls).toEqual([]);
  });

  it("rate limits reads", async () => {
    h.ctx = makeCtx("viewer", TEST_ACCOUNT_ID);
    await expectDianRateLimited(
      () => GET() as unknown as Promise<{ status: number }>,
      "read",
    );
  });
});
