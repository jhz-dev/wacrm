import { describe, expect, it, vi } from "vitest";

import {
  createWatchChannel,
  generateWatchChannel,
  hashWatchToken,
  resolveWebhookUrl,
  stopWatchChannel,
  watchNeedsRenewal,
  watchTokenMatches,
} from "./watch";

const ENV = {
  NEXT_PUBLIC_SITE_URL: "https://app.test/",
  GOOGLE_CALENDAR_API_BASE: "https://calendar.test/v3",
} as unknown as NodeJS.ProcessEnv;

describe("watch tokens and urls", () => {
  it("hashes tokens and compares timing-safe", () => {
    const channel = generateWatchChannel();
    expect(channel.channelId).toMatch(/^chatteo-/);
    expect(channel.token).toMatch(/^[0-9a-f]{64}$/);
    expect(channel.tokenHash).toBe(hashWatchToken(channel.token));
    expect(watchTokenMatches(channel.token, channel.tokenHash)).toBe(true);
    expect(watchTokenMatches("wrong", channel.tokenHash)).toBe(false);
    expect(watchTokenMatches(channel.token, null)).toBe(false);
    expect(watchTokenMatches(channel.token, "not-hex")).toBe(false);
  });

  it("resolves the public webhook URL only when site URL is configured", () => {
    expect(resolveWebhookUrl(ENV)).toBe(
      "https://app.test/api/scheduling/calendar/google/webhook",
    );
    expect(resolveWebhookUrl({} as NodeJS.ProcessEnv)).toBeNull();
  });

  it("flags channels expiring within 24h or without expiration", () => {
    const now = new Date("2026-12-20T12:00:00Z");
    expect(watchNeedsRenewal(null, now)).toBe(true);
    expect(watchNeedsRenewal("not-a-date", now)).toBe(true);
    expect(
      watchNeedsRenewal("2026-12-21T11:00:00Z", now),
    ).toBe(true);
    expect(
      watchNeedsRenewal("2026-12-22T12:00:00Z", now),
    ).toBe(false);
  });
});

describe("watch API (fetch mocked)", () => {
  it("creates a watch channel and parses expiration", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          id: "chatteo-1",
          resourceId: "res-1",
          expiration: "1800000000000",
        }),
        { status: 200 },
      ),
    );
    const created = await createWatchChannel({
      accessToken: "access",
      calendarId: "primary",
      channelId: "chatteo-1",
      token: "raw-token",
      webhookUrl: "https://app.test/api/scheduling/calendar/google/webhook",
      now: new Date("2026-12-20T12:00:00Z"),
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(created).toEqual({
      channelId: "chatteo-1",
      resourceId: "res-1",
      expiresAt: new Date(1_800_000_000_000).toISOString(),
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      "https://calendar.test/v3/calendars/primary/events/watch",
    );
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      id: "chatteo-1",
      type: "web_hook",
      address: "https://app.test/api/scheduling/calendar/google/webhook",
      token: "raw-token",
    });
    expect(body.params.ttl).toBe(String(7 * 24 * 60 * 60));
  });

  it("fails when watch response lacks resourceId", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ id: "x" }), { status: 200 }),
    );
    await expect(
      createWatchChannel({
        accessToken: "a",
        calendarId: "primary",
        channelId: "c",
        token: "t",
        webhookUrl: "https://app.test/w",
        env: ENV,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/resourceId/);
  });

  it("stops a watch channel best-effort", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    await expect(
      stopWatchChannel({
        accessToken: "access",
        channelId: "chatteo-1",
        resourceId: "res-1",
        env: ENV,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).resolves.toBe(true);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://calendar.test/v3/channels/stop");
    expect(JSON.parse(String(init.body))).toEqual({
      id: "chatteo-1",
      resourceId: "res-1",
    });

    const failing = vi.fn(async () => {
      throw new Error("offline");
    });
    await expect(
      stopWatchChannel({
        accessToken: "access",
        channelId: "chatteo-1",
        resourceId: "res-1",
        env: ENV,
        fetchImpl: failing as unknown as typeof fetch,
      }),
    ).resolves.toBe(false);
    await expect(
      stopWatchChannel({
        accessToken: "access",
        channelId: null,
        resourceId: null,
        env: ENV,
      }),
    ).resolves.toBe(false);
  });
});
