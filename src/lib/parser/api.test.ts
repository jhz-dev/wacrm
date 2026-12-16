import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  ForbiddenError,
  UnauthorizedError,
  type AccountContext,
} from "@/lib/auth/account";

const h = vi.hoisted(() => ({
  ctx: null as AccountContext | null,
  requireModuleImpl: null as (() => Promise<AccountContext>) | null,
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

vi.mock("@/lib/billing/require-module", () => ({
  requireModule: async () => {
    if (h.requireModuleImpl) return h.requireModuleImpl();
    if (!h.ctx) throw new UnauthorizedError();
    return h.ctx;
  },
}));

import {
  enforceParserRateLimit,
  isValidDateOnly,
  parseJsonBody,
  parserErrorResponse,
  parserErrorStatus,
  parserRateLimitPreset,
  requireParserContext,
} from "./api";

function makeCtx(role: AccountContext["role"]): AccountContext {
  return {
    supabase: {},
    userId: "user-1",
    accountId: "acc-1",
    role,
    account: { id: "acc-1", name: "Test" },
  } as unknown as AccountContext;
}

function forEachLocaleFlag(value: string | undefined) {
  if (value === undefined) delete process.env.PARSER_ENABLED;
  else process.env.PARSER_ENABLED = value;
}

const previousFlag = process.env.PARSER_ENABLED;

beforeEach(() => {
  __resetRateLimitForTests();
  h.ctx = makeCtx("admin");
  h.requireModuleImpl = null;
  process.env.PARSER_ENABLED = "true";
});

afterEach(() => {
  forEachLocaleFlag(previousFlag);
  vi.restoreAllMocks();
});

describe("parser/api — gating", () => {
  it("requires minimum role, module and kill switch", async () => {
    h.ctx = makeCtx("viewer");
    await expect(requireParserContext("agent")).rejects.toBeInstanceOf(
      ForbiddenError,
    );

    h.ctx = makeCtx("admin");
    process.env.PARSER_ENABLED = "false";
    await expect(requireParserContext("viewer")).rejects.toBeInstanceOf(
      ForbiddenError,
    );

    process.env.PARSER_ENABLED = "true";
    await expect(requireParserContext("viewer")).resolves.toMatchObject({
      accountId: "acc-1",
      role: "admin",
    });
  });

  it("propagates 401 and fails closed when the module checker throws", async () => {
    h.requireModuleImpl = async () => {
      throw new UnauthorizedError();
    };
    await expect(requireParserContext("viewer")).rejects.toBeInstanceOf(
      UnauthorizedError,
    );

    h.requireModuleImpl = async () => {
      throw new Error("module RPC exploded");
    };
    await expect(requireParserContext("viewer")).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });
});

describe("parser/api — errors and rate limits", () => {
  it("maps stable error codes to HTTP statuses", () => {
    expect(parserErrorStatus("not_found")).toBe(404);
    expect(parserErrorStatus("invalid_status")).toBe(409);
    expect(parserErrorStatus("duplicate_cufe")).toBe(409);
    expect(parserErrorStatus("too_large")).toBe(413);
    expect(parserErrorStatus("unsupported_type")).toBe(415);
    expect(parserErrorStatus("xml_unsafe")).toBe(422);
    expect(parserErrorStatus("parser_cap_reached")).toBe(429);
    expect(parserErrorStatus("export_too_large")).toBe(400);
    expect(parserErrorStatus("unknown_code")).toBe(500);
  });

  it("builds localized JSON error responses with code", () => {
    const res = parserErrorResponse("not_found") as unknown as {
      status: number;
      body: { error: string; code: string };
    };
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("not_found");
    expect(res.body.error).toBe("Document not found.");

    const tooLarge = parserErrorResponse("export_too_large") as unknown as {
      status: number;
      body: { error: string; code: string };
    };
    expect(tooLarge.status).toBe(400);
    expect(tooLarge.body.error).toContain("2000");
    expect(tooLarge.body.error).toContain("10000");
  });

  it("selects rate-limit presets and enforces per-user buckets", () => {
    expect(parserRateLimitPreset("upload").limit).toBe(20);
    expect(parserRateLimitPreset("export").limit).toBe(10);
    expect(parserRateLimitPreset("documents-list").limit).toBe(60);

    for (let i = 0; i < 20; i += 1) {
      expect(enforceParserRateLimit("upload", "user-1")).toBeNull();
    }
    const blocked = enforceParserRateLimit("upload", "user-1") as unknown as {
      status: number;
    };
    expect(blocked.status).toBe(429);
    expect(enforceParserRateLimit("upload", "user-2")).toBeNull();
  });

  it("parses JSON bodies and validates dates", async () => {
    expect(
      await parseJsonBody(
        new Request("http://t/api", { method: "POST", body: '{"a":1}' }),
      ),
    ).toEqual({ ok: true, value: { a: 1 } });
    expect(
      await parseJsonBody(
        new Request("http://t/api", { method: "POST", body: "[1]" }),
      ),
    ).toEqual({ ok: false });
    expect(
      await parseJsonBody(new Request("http://t/api", { method: "POST" }), {
        allowEmpty: true,
      }),
    ).toEqual({ ok: true, value: {} });
    expect(isValidDateOnly("2026-12-15")).toBe(true);
    expect(isValidDateOnly("2026-02-30")).toBe(false);
    expect(isValidDateOnly("15-12-2026")).toBe(false);
  });
});
