import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";
import { __resetRateLimitForTests } from "@/lib/rate-limit";

const h = vi.hoisted(() => ({
  ctx: null as unknown,
  feature: true,
  flag: true,
  adminDb: null as unknown,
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

vi.mock("@/lib/feature-flags/server", () => ({
  hasFeature: vi.fn(async () => h.feature),
  isFeatureEnabled: vi.fn(async () => h.flag),
}));

vi.mock("@/lib/billing/admin-client", () => ({
  supabaseAdmin: () => h.adminDb,
}));

import { DELETE, PATCH } from "./[id]/route";
import { GET, POST } from "./route";

type Res = {
  status: number;
  body: {
    error?: string;
    code?: string;
    accounts?: Record<string, unknown>[];
    account?: Record<string, unknown>;
    ok?: boolean;
    deletedId?: string;
    defaultAccountId?: string | null;
  };
};

const ACCOUNT_A = "acc-a";
const ACCOUNT_B = "acc-b";
const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";

function bankRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ID_A,
    account_id: ACCOUNT_A,
    label: "Ahorros principal",
    bank_name: "Bancolombia",
    account_type: "savings",
    account_number: "1234567890",
    id_type: "cc",
    id_number: "1020304050",
    holder_name: "Comercio SAS",
    bre_b_key: "bre-b-a",
    is_default: true,
    created_by_user_id: "user-1",
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function setDb(tables: Partial<FakeTables> = {}) {
  const db = createFakeDb({
    account_bank_accounts: [
      bankRow(),
      bankRow({
        id: ID_B,
        account_id: ACCOUNT_B,
        label: "Cuenta B",
        is_default: true,
      }),
    ],
    ...tables,
  });
  h.adminDb = db;
  return db;
}

function setCtx(role = "admin", db = setDb()) {
  h.ctx = {
    supabase: db,
    userId: "user-1",
    accountId: ACCOUNT_A,
    role,
    account: { id: ACCOUNT_A, name: "A" },
  };
}

function jsonRequest(url: string, method: string, body: unknown): Request {
  return new Request(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const VALID_INPUT = {
  label: "Ahorros nueva",
  bankName: "Davivienda",
  accountType: "savings",
  accountNumber: "9876543210",
  idType: "cc",
  idNumber: "1020304050",
  holderName: "Comercio SAS",
  breBKey: "",
  isDefault: false,
};

beforeEach(() => {
  h.ctx = null;
  h.feature = true;
  h.flag = true;
  __resetRateLimitForTests();
});

describe("/api/payments/bank-accounts — auth + gates", () => {
  it("returns 401 without session", async () => {
    setDb();
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(401);
  });

  it("returns 403 when feature or flag is off", async () => {
    setCtx("admin");
    h.feature = false;
    expect(((await GET()) as unknown as Res).status).toBe(403);
    h.feature = true;
    h.flag = false;
    expect(((await GET()) as unknown as Res).status).toBe(403);
    expect(
      (
        (await POST(jsonRequest("http://x/api/payments/bank-accounts", "POST", VALID_INPUT))) as unknown as Res
      ).status,
    ).toBe(403);
  });

  it("GET is viewer+ and returns only the account's full accounts", async () => {
    setCtx("viewer");
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body.accounts).toHaveLength(1);
    expect(res.body.accounts?.[0]).toMatchObject({
      id: ID_A,
      accountId: ACCOUNT_A,
      label: "Ahorros principal",
      bankName: "Bancolombia",
      accountNumber: "1234567890",
      idNumber: "1020304050",
      holderName: "Comercio SAS",
      isDefault: true,
    });
  });

  it("POST is admin+ (agent gets 403)", async () => {
    setCtx("agent");
    const res = (await POST(
      jsonRequest("http://x/api/payments/bank-accounts", "POST", VALID_INPUT),
    )) as unknown as Res;
    expect(res.status).toBe(403);
  });
});

describe("/api/payments/bank-accounts — CRUD + defaults", () => {
  it("POST validates input with stable codes", async () => {
    setCtx("admin");
    const res = (await POST(
      jsonRequest("http://x/api/payments/bank-accounts", "POST", {
        ...VALID_INPUT,
        accountNumber: "12ab",
      }),
    )) as unknown as Res;
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_account_number");

    const badJson = await POST(
      new Request("http://x/api/payments/bank-accounts", {
        method: "POST",
        body: "not-json",
      }),
    ) as unknown as Res;
    expect(badJson.status).toBe(400);
    expect(badJson.body.code).toBe("invalid_body");
  });

  it("POST creates an account and setting a new default clears the old one", async () => {
    const db = setDb();
    setCtx("admin", db);
    const created = (await POST(
      jsonRequest("http://x/api/payments/bank-accounts", "POST", {
        ...VALID_INPUT,
        isDefault: true,
      }),
    )) as unknown as Res;
    expect(created.status).toBe(201);
    expect(created.body.account).toMatchObject({
      label: "Ahorros nueva",
      isDefault: true,
    });
    const list = (await GET()) as unknown as Res;
    expect(list.body.accounts?.filter((a) => a.isDefault === true)).toHaveLength(1);
    expect(list.body.accounts?.[0]).toMatchObject({ isDefault: true });
  });

  it("PATCH sets default, supports partial update and validates", async () => {
    const db = setDb();
    setCtx("admin", db);
    const secondId = "33333333-3333-4333-8333-333333333333";
    await POST(
      jsonRequest("http://x/api/payments/bank-accounts", "POST", VALID_INPUT),
    );
    const list = (await GET()) as unknown as Res;
    const created = list.body.accounts?.find((a) => a.label === "Ahorros nueva");
    expect(created?.id).toBeTruthy();
    const id = String(created?.id ?? secondId);

    const patched = (await PATCH(
      jsonRequest(`http://x/api/payments/bank-accounts/${id}`, "PATCH", {
        isDefault: true,
      }),
      { params: Promise.resolve({ id }) },
    )) as unknown as Res;
    expect(patched.status).toBe(200);
    expect(patched.body.account?.isDefault).toBe(true);

    const invalid = (await PATCH(
      jsonRequest(`http://x/api/payments/bank-accounts/${id}`, "PATCH", {
        accountNumber: "x",
      }),
      { params: Promise.resolve({ id }) },
    )) as unknown as Res;
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe("invalid_account_number");
  });

  it("PATCH/DELETE cross-tenant or malformed ids return 404", async () => {
    setCtx("admin");
    const patch = (await PATCH(
      jsonRequest(`http://x/api/payments/bank-accounts/${ID_B}`, "PATCH", {
        label: "Hijacked",
      }),
      { params: Promise.resolve({ id: ID_B }) },
    )) as unknown as Res;
    expect(patch.status).toBe(404);
    expect(patch.body.code).toBe("not_found");

    const badId = (await PATCH(
      jsonRequest("http://x/api/payments/bank-accounts/nope", "PATCH", {
        label: "x",
      }),
      { params: Promise.resolve({ id: "nope" }) },
    )) as unknown as Res;
    expect(badId.status).toBe(404);

    const del = (await DELETE(
      new Request(`http://x/api/payments/bank-accounts/${ID_B}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: ID_B }) },
    )) as unknown as Res;
    expect(del.status).toBe(404);
  });

  it("DELETE default promotes the oldest remaining account", async () => {
    const otherId = "44444444-4444-4444-8444-444444444444";
    const db = setDb({
      account_bank_accounts: [
        bankRow({ id: ID_A, is_default: true, created_at: "2026-12-01T00:00:00.000Z" }),
        bankRow({
          id: otherId,
          label: "Old",
          is_default: false,
          created_at: "2026-12-02T00:00:00.000Z",
        }),
      ],
    });
    setCtx("admin", db);
    const res = (await DELETE(
      new Request(`http://x/api/payments/bank-accounts/${ID_A}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: ID_A }) },
    )) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      deletedId: ID_A,
      defaultAccountId: otherId,
    });
    const list = (await GET()) as unknown as Res;
    expect(list.body.accounts?.[0]).toMatchObject({
      id: otherId,
      isDefault: true,
    });
  });
});
