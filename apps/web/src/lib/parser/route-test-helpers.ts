// Test-only helpers shared by parser route tests. Not imported by
// production code.
import { expect } from "vitest";

import { RATE_LIMITS } from "@/lib/rate-limit";
import type { AccountRole } from "@/lib/auth/roles";
import { __setFeatureFlagForTests } from "@/lib/feature-flags/server";

export interface AccountContextFixture {
  supabase: unknown;
  userId: string;
  accountId: string;
  role: AccountRole;
  account: { id: string; name: string };
}

export interface RouteGateState {
  ctx: AccountContextFixture | null;
  moduleAllowed: boolean;
}

export interface RouteResponseLike {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

export function setTestFeatureFlag(enabled: boolean): void {
  __setFeatureFlagForTests("parser_enabled", enabled);
}

export function makeCtx(
  role: AccountRole = "admin",
  accountId = "acc-1",
  userId = "user-1",
): AccountContextFixture {
  return {
    supabase: {},
    userId,
    accountId,
    role,
    account: { id: accountId, name: "Test" },
  };
}

export async function expectParserGateDenials(
  state: RouteGateState,
  call: () => Promise<{ status: number }>,
  minRole: "viewer" | "agent" | "admin",
): Promise<void> {
  try {
    state.moduleAllowed = true;
    setTestFeatureFlag(true);

    state.ctx = null;
    expect((await call()).status).toBe(401);

    if (minRole !== "viewer") {
      state.ctx = makeCtx(minRole === "admin" ? "agent" : "viewer");
      expect((await call()).status).toBe(403);
    }

    state.ctx = makeCtx(minRole);
    state.moduleAllowed = false;
    expect((await call()).status).toBe(403);

    state.moduleAllowed = true;
    setTestFeatureFlag(false);
    expect((await call()).status).toBe(403);
  } finally {
    setTestFeatureFlag(true);
    state.moduleAllowed = true;
  }
}

export async function expectParserRateLimited(
  call: () => Promise<{ status: number }>,
  preset: "action" | "upload" | "export" = "action",
): Promise<void> {
  const max = RATE_LIMITS[`parser${preset[0].toUpperCase()}${preset.slice(1)}` as
    | "parserAction"
    | "parserUpload"
    | "parserExport"].limit;
  for (let i = 0; i < max; i += 1) {
    const res = await call();
    expect(res.status, `request ${i + 1} should be allowed`).not.toBe(429);
  }
  const blocked = await call();
  expect(blocked.status).toBe(429);
}
