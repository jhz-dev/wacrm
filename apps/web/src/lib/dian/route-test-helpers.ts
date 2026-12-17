// Test-only helpers shared by DIAN route tests. Not imported by production.
import { expect } from "vitest";

import type { AccountRole } from "@/lib/auth/roles";
import { __setFeatureFlagForTests } from "@/lib/feature-flags/server";
import { RATE_LIMITS } from "@/lib/rate-limit";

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
  __setFeatureFlagForTests("dian_enabled", enabled);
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

export async function expectDianGateDenials(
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

export async function expectDianRateLimited(
  call: () => Promise<{ status: number }>,
  preset: "read" | "write" | "issue" = "read",
): Promise<void> {
  const limitKey =
    preset === "read"
      ? "dianRead"
      : preset === "write"
        ? "dianWrite"
        : "dianIssue";
  const max = RATE_LIMITS[limitKey].limit;
  for (let i = 0; i < max; i += 1) {
    const res = await call();
    expect(res.status, `request ${i + 1} should be allowed`).not.toBe(429);
  }
  const blocked = await call();
  expect(blocked.status).toBe(429);
}

export const TEST_ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
export const TEST_CONTACT_ID = "22222222-2222-4222-8222-222222222222";
export const TEST_INVOICE_ID = "33333333-3333-4333-8333-333333333333";
