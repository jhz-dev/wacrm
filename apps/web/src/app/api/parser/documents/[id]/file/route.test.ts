import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  createFakeParserDb,
  makeDocumentRow,
} from "@/lib/parser/fake-db.test-helper";
import {
  setTestFeatureFlag,
  expectParserGateDenials,
  makeCtx,
} from "@/lib/parser/route-test-helpers";
import { xmlBytes, invoiceXml } from "@/lib/parser/__fixtures__/ubl";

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
const DOC_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "99999999-9999-4999-8999-999999999999";

type Res = {
  status: number;
  headers: Headers | Record<string, string>;
  body?: Record<string, unknown>;
  arrayBuffer?: () => Promise<ArrayBuffer>;
};

function params(id = DOC_ID) {
  return { params: Promise.resolve({ id }) };
}

function get(id = DOC_ID, url = `http://t/api/parser/documents/${id}/file`) {
  return GET(new Request(url), params(id)) as unknown as Promise<Res>;
}

function headerOf(res: Res, name: string): string | null {
  if (res.headers instanceof Headers) return res.headers.get(name);
  const entries = Object.entries(res.headers);
  const found = entries.find(
    ([key]) => key.toLowerCase() === name.toLowerCase(),
  );
  return found ? found[1] : null;
}

let fake: ReturnType<typeof createFakeParserDb>;

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("viewer");
  h.moduleAllowed = true;
  setTestFeatureFlag(true);
  const pdfPath = `account-${ACCOUNT}/documents/${DOC_ID}.pdf`;
  const xmlPath = `account-${ACCOUNT}/documents/${OTHER_ID}.xml`;
  const mediaPath = `account-${ACCOUNT}/inbound/foto.jpg`;
  fake = createFakeParserDb({
    documents: [
      makeDocumentRow({
        id: DOC_ID,
        account_id: ACCOUNT,
        storage_path: pdfPath,
        detected_mime: "application/pdf",
        original_filename: "invoice.pdf",
      }),
      makeDocumentRow({
        id: OTHER_ID,
        account_id: ACCOUNT,
        input_kind: "xml",
        storage_path: xmlPath,
        detected_mime: "application/xml",
        original_filename: '../factura "1".xml',
      }),
      makeDocumentRow({
        id: "22222222-2222-4222-8222-222222222222",
        account_id: ACCOUNT,
        source_channel: "whatsapp_media",
        storage_bucket: "chat-media",
        storage_path: mediaPath,
        input_kind: "image",
        detected_mime: "image/jpeg",
        original_filename: null,
      }),
      makeDocumentRow({
        id: "33333333-3333-4333-8333-333333333333",
        account_id: "acc-2",
        storage_path: "account-acc-2/documents/x.pdf",
      }),
      makeDocumentRow({
        id: "44444444-4444-4444-8444-444444444444",
        account_id: ACCOUNT,
        purpose: "payment_receipt",
        input_kind: "pdf",
        doc_type: null,
        storage_path: `account-${ACCOUNT}/documents/receipt.pdf`,
        detected_mime: "application/pdf",
        original_filename: "comprobante.pdf",
      }),
    ],
  });
  fake.storageMap.set(
    `parser-documents:${pdfPath}`,
    new TextEncoder().encode("%PDF-1.4\n%fake"),
  );
  fake.storageMap.set(`parser-documents:${xmlPath}`, xmlBytes(invoiceXml()));
  fake.storageMap.set(
    `chat-media:${mediaPath}`,
    new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  );
  h.db = fake.db;
});

describe("GET /api/parser/documents/[id]/file", () => {
  it("fails closed without session, module or kill switch", async () => {
    await expectParserGateDenials(h, () => get(), "viewer");
  });

  it("streams the row's own PDF with inline/no-store/nosniff headers", async () => {
    const res = await get(
      DOC_ID,
      `http://t/api/parser/documents/${DOC_ID}/file?path=account-acc-2/hack.pdf`,
    );
    expect(res.status).toBe(200);
    expect(headerOf(res, "content-type")).toBe("application/pdf");
    expect(headerOf(res, "content-disposition")).toContain("inline");
    expect(headerOf(res, "content-disposition")).toContain(
      'filename="invoice.pdf"',
    );
    expect(headerOf(res, "cache-control")).toContain("no-store");
    expect(headerOf(res, "x-content-type-options")).toBe("nosniff");
    const bytes = new Uint8Array(await res.arrayBuffer!());
    expect(new TextDecoder().decode(bytes)).toContain("%PDF-1.4");
  });

  it("serves XML as a sanitized attachment and chat-media image inline", async () => {
    const xmlRes = await get(OTHER_ID);
    expect(xmlRes.status).toBe(200);
    expect(headerOf(xmlRes, "content-type")).toBe("application/xml");
    expect(headerOf(xmlRes, "content-disposition")).toBe(
      'attachment; filename="factura _1_.xml"',
    );

    __resetRateLimitForTests();
    const imageRes = await get("22222222-2222-4222-8222-222222222222");
    expect(imageRes.status).toBe(200);
    expect(headerOf(imageRes, "content-type")).toBe("image/jpeg");
    expect(headerOf(imageRes, "content-disposition")).toContain("inline");
  });

  it("returns 404 generic for invalid ids, foreign rows and unsafe paths", async () => {
    expect((await get("not-a-uuid")).status).toBe(404);
    expect((await get("33333333-3333-4333-8333-333333333333")).status).toBe(404);
    // payment_receipt purpose docs never leak through the parser file proxy.
    expect((await get("44444444-4444-4444-8444-444444444444")).status).toBe(404);
    expect(fake.uploads).toHaveLength(0);

    const evil = createFakeParserDb({
      documents: [
        makeDocumentRow({
          id: DOC_ID,
          account_id: ACCOUNT,
          storage_path: "account-acc-2/documents/other.pdf",
        }),
      ],
    });
    h.db = evil.db;
    const res = await get(DOC_ID);
    expect(res.status).toBe(404);
    expect(res.body?.code).toBe("not_found");
  });
});
