import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import { createFakeParserDb } from "@/lib/parser/fake-db.test-helper";
import {
  setTestFeatureFlag,
  expectParserGateDenials,
  makeCtx,
} from "@/lib/parser/route-test-helpers";
import { EXPORT_FORMAT_XLSX_MIME } from "@/lib/parser/export";
import type { ParserExportRow } from "@/lib/parser/types";

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeCtx> | null,
  moduleAllowed: true,
  db: null as unknown,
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

const ACCOUNT = "acc-1";
const EXPORT_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_EXPORT_ID = "99999999-9999-4999-8999-999999999999";

type Res = {
  status: number;
  headers: Headers | Record<string, string>;
  body?: Record<string, unknown>;
  arrayBuffer?: () => Promise<ArrayBuffer>;
};

function params(id = EXPORT_ID) {
  return { params: Promise.resolve({ id }) };
}

function get(id = EXPORT_ID) {
  return GET(
    new Request(`http://t/api/parser/exports/${id}/download`),
    params(id),
  ) as unknown as Promise<Res>;
}

function headerOf(res: Res, name: string): string | null {
  if (res.headers instanceof Headers) return res.headers.get(name);
  const found = Object.entries(res.headers).find(
    ([key]) => key.toLowerCase() === name.toLowerCase(),
  );
  return found ? found[1] : null;
}

let fake: ReturnType<typeof createFakeParserDb>;

function exportRow(
  overrides: Partial<ParserExportRow> = {},
): ParserExportRow {
  return {
    id: EXPORT_ID,
    account_id: ACCOUNT,
    created_by: "user-1",
    format: "xlsx",
    filters: {},
    status: "completed",
    file_name: "documentos.xlsx",
    storage_path: `account-${ACCOUNT}/exports/${EXPORT_ID}.xlsx`,
    size_bytes: 4,
    row_count: 1,
    document_count: 1,
    expires_at: null,
    created_at: "2026-12-15T12:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("viewer");
  h.moduleAllowed = true;
  setTestFeatureFlag(true);
  fake = createFakeParserDb({
    exports: [
      exportRow(),
      exportRow({
        id: OTHER_EXPORT_ID,
        account_id: "acc-2",
        storage_path: `account-acc-2/exports/${OTHER_EXPORT_ID}.xlsx`,
      }),
      exportRow({
        id: "22222222-2222-4222-8222-222222222222",
        format: "csv",
        file_name: "documentos.csv",
        storage_path: `account-${ACCOUNT}/exports/22222222-2222-4222-8222-222222222222.csv`,
      }),
      exportRow({
        id: "33333333-3333-4333-8333-333333333333",
        storage_path: "account-acc-2/exports/evil.xlsx",
      }),
    ],
  });
  fake.storageMap.set(
    `parser-documents:account-${ACCOUNT}/exports/${EXPORT_ID}.xlsx`,
    new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
  );
  fake.storageMap.set(
    `parser-documents:account-${ACCOUNT}/exports/22222222-2222-4222-8222-222222222222.csv`,
    new TextEncoder().encode("A;B\r\n"),
  );
  h.db = fake.db;
});

describe("GET /api/parser/exports/[id]/download", () => {
  it("fails closed without session, module or kill switch", async () => {
    await expectParserGateDenials(h, () => get(), "viewer");
  });

  it("streams the tenant's XLSX export with attachment/no-store/nosniff headers", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(headerOf(res, "content-type")).toBe(EXPORT_FORMAT_XLSX_MIME);
    expect(headerOf(res, "content-disposition")).toBe(
      'attachment; filename="documentos.xlsx"',
    );
    expect(headerOf(res, "cache-control")).toContain("no-store");
    expect(headerOf(res, "x-content-type-options")).toBe("nosniff");
    const bytes = new Uint8Array(await res.arrayBuffer!());
    expect(Array.from(bytes)).toEqual([0x50, 0x4b, 0x03, 0x04]);
  });

  it("serves CSV with UTF-8 content type", async () => {
    const res = await get("22222222-2222-4222-8222-222222222222");
    expect(res.status).toBe(200);
    expect(headerOf(res, "content-type")).toBe("text/csv; charset=utf-8");
    expect(headerOf(res, "content-disposition")).toContain(
      'filename="documentos.csv"',
    );
  });

  it("returns 404 generic for invalid ids, foreign exports, unsafe paths and missing files", async () => {
    expect((await get("not-a-uuid")).status).toBe(404);
    expect((await get(OTHER_EXPORT_ID)).status).toBe(404);
    expect((await get("33333333-3333-4333-8333-333333333333")).status).toBe(404);

    __resetRateLimitForTests();
    fake.exports().push(
      exportRow({
        id: "44444444-4444-4444-8444-444444444444",
        storage_path: `account-${ACCOUNT}/exports/missing.xlsx`,
      }),
    );
    const missing = await get("44444444-4444-4444-8444-444444444444");
    expect(missing.status).toBe(404);
    expect(missing.body?.code).toBe("export_not_found");
  });
});
