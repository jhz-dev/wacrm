// ============================================================
// scheduling/calendar/watch.ts — Google Calendar push channels.
//
// Events.watch creates a channel that expires (~7 days). We persist
// only the channel id/resource id/expiration and a SHA-256 hash of the
// channel token — never the raw token. The public webhook compares the
// supplied token hash timing-safe against the stored hash, verifies the
// channel/resource ids match, then only flags sync_requested_at for the
// cron worker (fast 200 response, no Google call in the request path).
//
// Polling via the scheduling cron remains the fallback: if
// NEXT_PUBLIC_SITE_URL is unset (no public webhook URL) watches are
// skipped and busy sync still runs every few minutes.
// ============================================================

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { googleApiRequest, parseWatchExpiration } from "./client";
import type { GoogleFetch } from "./oauth";

export const GOOGLE_WATCH_TTL_SECONDS = 7 * 24 * 60 * 60;
export const GOOGLE_WATCH_RENEW_BEFORE_MS = 24 * 60 * 60 * 1000;

export function hashWatchToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function watchTokenMatches(
  supplied: string,
  storedHash: string | null | undefined,
): boolean {
  if (!supplied || !storedHash) return false;
  if (!/^[0-9a-f]{64}$/i.test(storedHash)) return false;
  const suppliedHash = Buffer.from(hashWatchToken(supplied), "hex");
  const expected = Buffer.from(storedHash, "hex");
  if (suppliedHash.length !== expected.length) return false;
  return timingSafeEqual(suppliedHash, expected);
}

export function generateWatchChannel(): {
  channelId: string;
  token: string;
  tokenHash: string;
} {
  const token = randomBytes(32).toString("hex");
  return {
    channelId: `chatteo-${randomUUID()}`,
    token,
    tokenHash: hashWatchToken(token),
  };
}

export function resolveWebhookUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const site = env.NEXT_PUBLIC_SITE_URL?.trim();
  if (!site) return null;
  return `${site.replace(/\/+$/, "")}/api/scheduling/calendar/google/webhook`;
}

export function watchNeedsRenewal(
  expiresAt: string | null | undefined,
  now: Date = new Date(),
  renewBeforeMs: number = GOOGLE_WATCH_RENEW_BEFORE_MS,
): boolean {
  if (!expiresAt) return true;
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return true;
  return ms <= now.getTime() + renewBeforeMs;
}

export interface CreateWatchArgs {
  accessToken: string;
  calendarId: string;
  channelId: string;
  token: string;
  webhookUrl: string;
  ttlSeconds?: number;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: GoogleFetch;
}

export interface CreatedWatch {
  channelId: string;
  resourceId: string;
  expiresAt: string;
}

export async function createWatchChannel(
  args: CreateWatchArgs,
): Promise<CreatedWatch> {
  const ttlSeconds = args.ttlSeconds ?? GOOGLE_WATCH_TTL_SECONDS;
  const result = await googleApiRequest<Record<string, unknown>>({
    path: `/calendars/${encodeURIComponent(args.calendarId)}/events/watch`,
    method: "POST",
    body: {
      id: args.channelId,
      type: "web_hook",
      address: args.webhookUrl,
      token: args.token,
      params: { ttl: String(ttlSeconds) },
    },
    accessToken: args.accessToken,
    env: args.env,
    fetchImpl: args.fetchImpl,
  });
  if (!result || typeof result !== "object") {
    throw new Error("Invalid watch response");
  }
  const channelId =
    typeof result.id === "string" && result.id.length > 0
      ? result.id
      : args.channelId;
  const resourceId =
    typeof result.resourceId === "string" ? result.resourceId : "";
  if (!resourceId) throw new Error("Watch response missing resourceId");
  const now = args.now ?? new Date();
  const expiresAt =
    parseWatchExpiration(result.expiration) ??
    new Date(now.getTime() + ttlSeconds * 1000).toISOString();
  return { channelId, resourceId, expiresAt };
}

export async function stopWatchChannel(args: {
  accessToken: string;
  channelId: string | null | undefined;
  resourceId: string | null | undefined;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: GoogleFetch;
}): Promise<boolean> {
  if (!args.channelId || !args.resourceId) return false;
  try {
    await googleApiRequest<null>({
      path: "/channels/stop",
      method: "POST",
      body: { id: args.channelId, resourceId: args.resourceId },
      accessToken: args.accessToken,
      env: args.env,
      fetchImpl: args.fetchImpl,
    });
    return true;
  } catch {
    return false;
  }
}
