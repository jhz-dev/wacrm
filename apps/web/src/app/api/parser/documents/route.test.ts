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
  listCalls: [] as unknown[],
  listResult: {
    ok: true,
    documents: [{ id: "doc-1" }],
    limit: 50,
    offset: 0,
    next_offset: null,
  } as unknown,
  uploadCalls: [] as Record<string, unknown>[],
  uploadResult: {
    ok: true,
    duplicate: false,
    document: { id: "doc-new", status: "queued" },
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

vi.mock("@/lib/parser/documents", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/parser/documents")>();
  return {
    ...actual,
    listDocuments: vi.fn(async (_db: unknown, accountId: string, filters: unknown) => {
      h.listCalls.push({ accountId, filters });
      return h.listResult;
    }),
    createDocumentFromUpload: vi.fn(
      async (_db: unknown, args: Record<string, unknown>) => {
        h.uploadCalls.push(args);
        return h.uploadResult;
      },
    ),
  };
});

import { GET, POST } from "./route";

type Res = RouteResponseLike;

function get(query = "") {
  return GET(
    new Request(`http://t/api/parser/documents${query}`),
  ) as unknown as Promise<Res>;
}

function postForm(file?: File) {
  const form = new FormData();
  if (file) form.append("file", file, file.name);
  return POST(
    new Request("http://t/api/parser/documents", {
      method: "POST",
      body: form,
    }),
  ) as unknown as Promise<Res>;
}

function xmlFile(name = "factura.xml", content = "<Invoice/>") {
  return new File([content], name, { type: "application/xml" });
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("agent");
  h.moduleAllowed = true;
  setTestFeatureFlag(true);
  h.listCalls = [];
  h.listResult = {
    ok: true,
    documents: [{ id: "doc-1" }],
    limit: 50,
    offset: 0,
    next_offset: null,
  };
  h.uploadCalls = [];
  h.uploadResult = {
    ok: true,
    duplicate: false,
    document: { id: "doc-new", status: "queued" },
  };
});

describe("GET /api/parser/documents", () => {
  it("fails closed without session, module or kill switch", async () => {
    await expectParserGateDenials(h, () => get(), "viewer");
  });

  it("lists documents scoped to the session account with parsed filters", async () => {
    const res = await get("?status=parsed,approved&doc_type=invoice&limit=10");
    expect(res.status).toBe(200);
    expect(res.body.documents).toEqual([{ id: "doc-1" }]);
    expect(h.listCalls).toEqual([
      {
        accountId: "acc-1",
        filters: {
          status: ["parsed", "approved"],
          doc_type: ["invoice"],
          limit: 10,
          offset: 0,
        },
      },
    ]);
  });

  it("returns 400 for invalid filters", async () => {
    const res = await get("?status=nope");
    expect(res.status).toBe(400);
    expect(h.listCalls).toEqual([]);
  });

  it("rate limits per user", async () => {
    await expectParserRateLimited(() => get(), "action");
  });
});

describe("POST /api/parser/documents", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectParserGateDenials(h, () => postForm(xmlFile()), "agent");
  });

  it("rejects non-multipart, missing and empty files with 400", async () => {
    const json = (await POST(
      new Request("http://t/api/parser/documents", {
        method: "POST",
        body: JSON.stringify({ file: "x" }),
        headers: { "content-type": "application/json" },
      }),
    )) as unknown as Res;
    expect(json.status).toBe(400);
    expect(json.body.code).toBe("invalid_form");

    const missing = await postForm();
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe("missing_file");

    const empty = await postForm(
      new File([new Uint8Array()], "empty.xml", { type: "application/xml" }),
    );
    expect(empty.status).toBe(400);
    expect(empty.body.code).toBe("empty_file");
    expect(h.uploadCalls).toEqual([]);
  });

  it("uploads the file for the session account and returns 202 queued", async () => {
    const res = await postForm(xmlFile());
    expect(res.status).toBe(202);
    expect(res.body.document).toEqual({ id: "doc-new", status: "queued" });
    expect(h.uploadCalls).toHaveLength(1);
    expect(h.uploadCalls[0]).toMatchObject({
      accountId: "acc-1",
      userId: "user-1",
      filename: "factura.xml",
      declaredMime: "application/xml",
    });
    const bytes = h.uploadCalls[0].bytes as Uint8Array;
    expect(new TextDecoder().decode(bytes)).toBe("<Invoice/>");
  });

  it("returns 200 duplicate=true for deduped uploads", async () => {
    h.uploadResult = {
      ok: true,
      duplicate: true,
      document: { id: "doc-existing", status: "parsed" },
    };
    const res = await postForm(xmlFile());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      duplicate: true,
      document: { id: "doc-existing" },
    });
  });

  it("maps domain errors to stable statuses/codes", async () => {
    const cases: Array<[string, number]> = [
      ["parser_cap_reached", 429],
      ["unsupported_type", 415],
      ["xml_unsafe", 422],
      ["too_large", 413],
      ["storage_error", 500],
    ];
    for (const [code, status] of cases) {
      __resetRateLimitForTests();
      h.uploadResult = { ok: false, code };
      const res = await postForm(xmlFile());
      expect(res.status, code).toBe(status);
      expect(res.body.code, code).toBe(code);
    }
  });

  it("rate limits uploads per user with the upload preset", async () => {
    h.uploadResult = {
      ok: true,
      duplicate: true,
      document: { id: "doc-existing", status: "parsed" },
    };
    await expectParserRateLimited(() => postForm(xmlFile()), "upload");
  });
});
