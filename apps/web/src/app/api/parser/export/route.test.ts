import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  setTestFeatureFlag,
  expectParserGateDenials,
  expectParserRateLimited,
  makeCtx,
  type RouteResponseLike,
} from "@/lib/parser/route-test-helpers";

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeCtx> | null,
  moduleAllowed: true,
  db: { tag: "admin-db" },
  calls: [] as Record<string, unknown>[],
  result: {
    ok: true,
    export: {
      id: "11111111-1111-4111-8111-111111111111",
      format: "xlsx",
      file_name: "documentos.xlsx",
      row_count: 4,
      document_count: 1,
      created_at: "2026-12-15T12:00:00.000Z",
      download_url:
        "/api/parser/exports/11111111-1111-4111-8111-111111111111/download",
    },
  } as unknown,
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

vi.mock("@/lib/parser/export", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/parser/export")>();
  return {
    ...actual,
    createExport: vi.fn(
      async (
        _db: unknown,
        accountId: string,
        userId: string,
        input: Record<string, unknown>,
      ) => {
        h.calls.push({ accountId, userId, input });
        return h.result;
      },
    ),
  };
});

import { POST } from "./route";

type Res = RouteResponseLike;

function post(body: unknown) {
  return POST(
    new Request("http://t/api/parser/export", {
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
  setTestFeatureFlag(true);
  h.calls = [];
  h.result = {
    ok: true,
    export: {
      id: "11111111-1111-4111-8111-111111111111",
      format: "xlsx",
      file_name: "documentos.xlsx",
      row_count: 4,
      document_count: 1,
      created_at: "2026-12-15T12:00:00.000Z",
      download_url:
        "/api/parser/exports/11111111-1111-4111-8111-111111111111/download",
    },
  };
});

describe("POST /api/parser/export", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectParserGateDenials(
      h,
      () => post({ format: "xlsx" }),
      "agent",
    );
  });

  it("creates an export for the session account and returns 201", async () => {
    const res = await post({
      format: "xlsx",
      filters: {
        status: ["parsed", "approved"],
        doc_type: ["invoice"],
        from: "2026-12-01",
        to: "2026-12-31",
        document_ids: ["11111111-1111-4111-8111-111111111111"],
      },
    });
    expect(res.status).toBe(201);
    expect(res.body.export).toMatchObject({ format: "xlsx" });
    expect(h.calls).toEqual([
      {
        accountId: "acc-1",
        userId: "user-1",
        input: {
          format: "xlsx",
          filters: {
            status: ["parsed", "approved"],
            doc_type: ["invoice"],
            from: "2026-12-01",
            to: "2026-12-31",
            document_ids: ["11111111-1111-4111-8111-111111111111"],
          },
        },
      },
    ]);
  });

  it("returns 400 for invalid JSON/format/filters", async () => {
    const invalidJson = await post("not-json");
    expect(invalidJson.status).toBe(400);
    expect(invalidJson.body.code).toBe("invalid_body");

    const invalidFormat = await post({ format: "pdf" });
    expect(invalidFormat.status).toBe(400);
    expect(invalidFormat.body.code).toBe("invalid_format");

    const invalidFilters = await post({
      format: "csv",
      filters: { status: ["nope"] },
    });
    expect(invalidFilters.status).toBe(400);
    expect(invalidFilters.body.code).toBe("invalid_filters");
    expect(h.calls).toEqual([]);
  });

  it("maps domain export_too_large to 400 and export_failed to 500", async () => {
    h.result = { ok: false, code: "export_too_large" };
    const tooLarge = await post({ format: "csv" });
    expect(tooLarge.status).toBe(400);
    expect(tooLarge.body.code).toBe("export_too_large");

    __resetRateLimitForTests();
    h.result = { ok: false, code: "export_failed" };
    const failed = await post({ format: "csv" });
    expect(failed.status).toBe(500);
    expect(failed.body.code).toBe("export_failed");
  });

  it("rate limits exports at 10/min per user", async () => {
    await expectParserRateLimited(() => post({ format: "csv" }), "export");
  });
});
