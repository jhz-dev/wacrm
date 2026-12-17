import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  setTestFeatureFlag,
  expectDianGateDenials,
  makeCtx,
  TEST_ACCOUNT_ID,
  TEST_INVOICE_ID,
  type RouteResponseLike,
} from "@/lib/dian/route-test-helpers";

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeCtx> | null,
  moduleAllowed: true,
  invoice: null as Record<string, unknown> | null,
  getCalls: [] as Record<string, unknown>[],
  downloadCalls: [] as Record<string, unknown>[],
  bytes: new TextEncoder().encode("<Invoice/>"),
  downloadError: null as Error | null,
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
  supabaseAdmin: () => ({ tag: "admin-db" }),
}));

vi.mock("@/lib/dian/invoices", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dian/invoices")>();
  return {
    ...actual,
    getInvoice: vi.fn(async (_db: unknown, accountId: string, id: string) => {
      h.getCalls.push({ accountId, id });
      return h.invoice;
    }),
  };
});

vi.mock("@/lib/dian/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dian/storage")>();
  return {
    ...actual,
    downloadObject: vi.fn(
      async (
        _db: unknown,
        _bucket: string,
        path: string,
        maxBytes: number,
      ) => {
        h.downloadCalls.push({ path, maxBytes });
        if (h.downloadError) throw h.downloadError;
        return h.bytes;
      },
    ),
  };
});

import { GET } from "./route";
import { DianError } from "@/lib/dian/types";

type Res = RouteResponseLike | Response;
type Params = { params: Promise<{ id: string }> };

function params(id = TEST_INVOICE_ID): Params {
  return { params: Promise.resolve({ id }) };
}

function get(kind?: string, id = TEST_INVOICE_ID) {
  const query = kind === undefined ? "" : `?kind=${kind}`;
  return GET(
    new Request(`http://t/api/dian/invoices/${id}/file${query}`),
    params(id),
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("viewer", TEST_ACCOUNT_ID);
  h.moduleAllowed = true;
  setTestFeatureFlag(true);
  h.invoice = {
    id: TEST_INVOICE_ID,
    xml_path: `account-${TEST_ACCOUNT_ID}/invoices/${TEST_INVOICE_ID}/document.xml`,
    pdf_path: `account-${TEST_ACCOUNT_ID}/invoices/${TEST_INVOICE_ID}/document.pdf`,
  };
  h.getCalls = [];
  h.downloadCalls = [];
  h.downloadError = null;
});

describe("GET /api/dian/invoices/[id]/file", () => {
  it("fails closed for viewer + module + flag", async () => {
    await expectDianGateDenials(h, () => get("xml") as Promise<{ status: number }>, "viewer");
  });

  it("validates kind and returns 404 for unknown invoices/cross-tenant", async () => {
    expect(((await get("docx")) as RouteResponseLike).status).toBe(400);
    expect(((await get(undefined)) as RouteResponseLike).status).toBe(400);
    h.invoice = null;
    expect(((await get("xml")) as unknown as RouteResponseLike).status).toBe(404);
    expect(h.downloadCalls).toEqual([]);
  });

  it("serves XML/PDF with attachment, no-store and nosniff headers", async () => {
    const res = (await get("xml")) as Response;
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/xml");
    expect(res.headers.get("Content-Disposition")).toContain("attachment;");
    expect(res.headers.get("Cache-Control")).toBe("no-store, max-age=0");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(h.downloadCalls[0]).toMatchObject({
      path: h.invoice?.xml_path,
    });
    const text = new TextDecoder().decode(new Uint8Array(await res.arrayBuffer()));
    expect(text).toBe("<Invoice/>");
  });

  it("rejects cross-account paths and too-large documents", async () => {
    h.invoice = {
      id: TEST_INVOICE_ID,
      xml_path: "account-other/invoices/x/document.xml",
      pdf_path: null,
    };
    const cross = await get("xml");
    expect((cross as Response).status).toBe(404);
    expect(h.downloadCalls).toEqual([]);

    h.invoice = {
      id: TEST_INVOICE_ID,
      xml_path: `account-${TEST_ACCOUNT_ID}/invoices/${TEST_INVOICE_ID}/document.xml`,
      pdf_path: null,
    };
    h.downloadError = new DianError("too_large", "too big");
    const tooLarge = (await get("xml")) as unknown as RouteResponseLike;
    expect(tooLarge.status).toBe(413);
  });
});
