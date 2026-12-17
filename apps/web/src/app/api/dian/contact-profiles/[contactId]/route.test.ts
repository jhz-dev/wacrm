import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  setTestFeatureFlag,
  expectDianGateDenials,
  makeCtx,
  TEST_ACCOUNT_ID,
  TEST_CONTACT_ID,
  type RouteResponseLike,
} from "@/lib/dian/route-test-helpers";
import { DianError } from "@/lib/dian/types";

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeCtx> | null,
  moduleAllowed: true,
  profile: null as Record<string, unknown> | null,
  getCalls: [] as Record<string, unknown>[],
  upsertCalls: [] as Record<string, unknown>[],
  deleteCalls: [] as Record<string, unknown>[],
  upsertError: null as Error | null,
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
    getContactProfile: vi.fn(
      async (_db: unknown, accountId: string, contactId: string) => {
        h.getCalls.push({ accountId, contactId });
        return h.profile;
      },
    ),
    upsertContactProfile: vi.fn(
      async (
        _db: unknown,
        accountId: string,
        contactId: string,
        input: Record<string, unknown>,
        actorId: string,
      ) => {
        h.upsertCalls.push({ accountId, contactId, input, actorId });
        if (h.upsertError) throw h.upsertError;
        return { id: "profile-1", contact_id: contactId, ...input };
      },
    ),
    deleteContactProfile: vi.fn(
      async (_db: unknown, accountId: string, contactId: string) => {
        h.deleteCalls.push({ accountId, contactId });
        return h.profile !== null;
      },
    ),
  };
});

import { DELETE, GET, PATCH, PUT } from "./route";

type Res = RouteResponseLike;
type Params = { params: Promise<{ contactId: string }> };

function params(contactId = TEST_CONTACT_ID): Params {
  return { params: Promise.resolve({ contactId }) };
}

function req(method: string, body?: unknown) {
  return new Request(`http://t/api/dian/contact-profiles/${TEST_CONTACT_ID}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("agent", TEST_ACCOUNT_ID);
  h.moduleAllowed = true;
  setTestFeatureFlag(true);
  h.profile = { id: "profile-1", contact_id: TEST_CONTACT_ID, doc_number: "900123456" };
  h.getCalls = [];
  h.upsertCalls = [];
  h.deleteCalls = [];
  h.upsertError = null;
});

describe("/api/dian/contact-profiles/[contactId]", () => {
  it("enforces roles", async () => {
    await expectDianGateDenials(
      h,
      () => GET(req("GET"), params()) as unknown as Promise<{ status: number }>,
      "viewer",
    );
    await expectDianGateDenials(
      h,
      () => PUT(req("PUT", { doc_number: "900123456" }), params()),
      "agent",
    );
    await expectDianGateDenials(
      h,
      () => DELETE(req("DELETE"), params()),
      "agent",
    );
  });

  it("GET returns 404 for unknown/cross-tenant profile and 200 with session account", async () => {
    h.profile = null;
    const missing = await (GET(req("GET"), params()) as unknown as Promise<Res>);
    expect(missing.status).toBe(404);
    expect(h.getCalls[0]).toEqual({
      accountId: TEST_ACCOUNT_ID,
      contactId: TEST_CONTACT_ID,
    });

    h.profile = { id: "profile-1", contact_id: TEST_CONTACT_ID };
    const found = await (GET(req("GET"), params()) as unknown as Promise<Res>);
    expect(found.status).toBe(200);
    expect(found.body.profile).toEqual(h.profile);
  });

  it("PUT/PATCH upsert with domain validation", async () => {
    const res = await (PUT(
      req("PUT", {
        docType: "31",
        docNumber: "900123456",
        dv: "8",
        email: "cliente@example.test",
      }),
      params(),
    ) as unknown as Promise<Res>);
    expect(res.status).toBe(200);
    expect(h.upsertCalls[0]).toMatchObject({
      accountId: TEST_ACCOUNT_ID,
      contactId: TEST_CONTACT_ID,
      input: {
        doc_type: "31",
        doc_number: "900123456",
        dv: "8",
        email: "cliente@example.test",
      },
    });
    const patchRes = await (PATCH(
      req("PATCH", { address: "Calle 2" }),
      params(),
    ) as unknown as Promise<Res>);
    expect(patchRes.status).toBe(200);
    expect(h.upsertCalls).toHaveLength(2);
  });

  it("maps cross-tenant/invalid domain errors to 404/400", async () => {
    h.upsertError = new DianError("contact_not_found", "Contact does not exist");
    const missing = await (PUT(
      req("PUT", { doc_number: "900123456" }),
      params(),
    ) as unknown as Promise<Res>);
    expect(missing.status).toBe(404);

    h.upsertError = new DianError("invalid_dv", "bad dv");
    const invalid = await (PUT(
      req("PUT", { dv: "9" }),
      params(),
    ) as unknown as Promise<Res>);
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe("invalid_dv");
  });

  it("DELETE returns 404 when missing and ok true when deleted", async () => {
    h.profile = null;
    expect((await (DELETE(req("DELETE"), params()) as unknown as Promise<Res>)).status).toBe(404);
    h.profile = { id: "profile-1" };
    const ok = await (DELETE(req("DELETE"), params()) as unknown as Promise<Res>);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true });
    expect(h.deleteCalls[0]).toEqual({
      accountId: TEST_ACCOUNT_ID,
      contactId: TEST_CONTACT_ID,
    });
  });

  it("rejects malformed ids with 404", async () => {
    const res = await (GET(req("GET"), params("not-a-uuid")) as unknown as Promise<Res>);
    expect(res.status).toBe(404);
    expect(h.getCalls).toEqual([]);
  });
});
