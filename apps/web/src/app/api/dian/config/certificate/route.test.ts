import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  setTestFeatureFlag,
  expectDianGateDenials,
  makeCtx,
  TEST_ACCOUNT_ID,
  type RouteResponseLike,
} from "@/lib/dian/route-test-helpers";

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeCtx> | null,
  moduleAllowed: true,
  db: { tag: "admin-db" },
  calls: [] as Record<string, unknown>[],
  result: {
    id: "cfg-1",
    hasCertificate: true,
    hasCertificatePassword: true,
  } as Record<string, unknown>,
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (
      body: unknown,
      init?: { status?: number },
    ) => ({ body, status: init?.status ?? 200 }),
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

vi.mock("@/lib/dian/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dian/config")>();
  return {
    ...actual,
    setConfigCertificate: vi.fn(
      async (
        _db: unknown,
        _accountId: string,
        _actorId: string,
        input: Record<string, unknown>,
      ) => {
        h.calls.push(input);
        return h.result;
      },
    ),
  };
});

import { POST } from "./route";

type Res = RouteResponseLike;

function postJson(body: unknown) {
  return POST(
    new Request("http://t/api/dian/config/certificate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  ) as unknown as Promise<Res>;
}

function postForm(file: File, password?: string) {
  const form = new FormData();
  form.append("file", file, file.name);
  if (password !== undefined) form.append("password", password);
  return POST(
    new Request("http://t/api/dian/config/certificate", {
      method: "POST",
      body: form,
    }),
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("admin", TEST_ACCOUNT_ID);
  h.moduleAllowed = true;
  setTestFeatureFlag(true);
  h.calls = [];
});

describe("POST /api/dian/config/certificate", () => {
  it("requires admin + module + flag", async () => {
    await expectDianGateDenials(
      h,
      () => postJson({ p12Base64: "AAAA", password: "pw" }),
      "admin",
    );
  });

  it("accepts JSON base64 and passes encrypted input to the domain", async () => {
    const res = await postJson({
      p12Base64: "AAAA",
      password: "pw",
      expiresAt: "2030-01-01",
      subject: "CN=Test",
    });
    expect(res.status).toBe(200);
    expect(h.calls[0]).toMatchObject({
      p12Base64: "AAAA",
      password: "pw",
      expiresAt: "2030-01-01",
      subject: "CN=Test",
    });
    expect(JSON.stringify(res.body)).not.toContain("pw");
  });

  it("accepts multipart .p12 uploads", async () => {
    const file = new File([new Uint8Array([1, 2, 3])], "cert.p12", {
      type: "application/x-pkcs12",
    });
    const res = await postForm(file, "secret-pass");
    expect(res.status).toBe(200);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].password).toBe("secret-pass");
    expect(typeof h.calls[0].p12Base64).toBe("string");
    expect(JSON.stringify(res.body)).not.toContain("secret-pass");
  });

  it("rejects wrong certificate type, missing password and oversized payloads", async () => {
    const pem = new File(["-----BEGIN"], "cert.pem", { type: "text/plain" });
    const wrongType = await postForm(pem, "pw");
    expect(wrongType.status).toBe(415);
    expect(wrongType.body.code).toBe("invalid_certificate_type");

    const noPassword = await postJson({ p12Base64: "AAAA" });
    expect(noPassword.status).toBe(400);
    expect(noPassword.body.code).toBe("invalid_certificate");

    const huge = "A".repeat(400 * 1024);
    const tooLarge = await postJson({ p12Base64: huge, password: "pw" });
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.code).toBe("certificate_too_large");
    expect(h.calls).toEqual([]);
  });

  it("rejects empty or invalid JSON bodies", async () => {
    const res = await POST(
      new Request("http://t/api/dian/config/certificate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad",
      }),
    ) as unknown as Res;
    expect(res.status).toBe(400);
  });
});
