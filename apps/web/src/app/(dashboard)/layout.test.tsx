import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  failAccount: false,
  props: [] as Array<{
    initialFlags?: unknown;
    initialFeatures?: unknown;
  }>,
  flagContexts: [] as unknown[],
}));

vi.mock("./dashboard-shell", async () => {
  const ReactModule = await import("react");
  return {
    DashboardShell: (props: {
      children: React.ReactNode;
      initialFlags?: unknown;
      initialFeatures?: unknown;
    }) => {
      h.props.push({
        initialFlags: props.initialFlags,
        initialFeatures: props.initialFeatures,
      });
      return ReactModule.createElement(
        "div",
        { "data-shell": "true" },
        props.children,
      );
    },
  };
});

vi.mock("@/lib/auth/account", () => ({
  getCurrentAccount: vi.fn(async () => {
    if (h.failAccount) throw new Error("no session");
    return { userId: "user-1", accountId: "acc-1" };
  }),
}));

vi.mock("@/lib/feature-flags/server", () => ({
  getFeatureFlags: vi.fn(async (ctx: unknown) => {
    h.flagContexts.push(ctx);
    return { scheduling_enabled: true, parser_enabled: true };
  }),
  getAccountFeatures: vi.fn(async () => ({
    scheduling: true,
    parser: true,
    dian: false,
  })),
}));

import DashboardLayout from "./layout";

beforeEach(() => {
  h.failAccount = false;
  h.props = [];
  h.flagContexts = [];
});

describe("DashboardLayout — server preload of flags and entitlements", () => {
  it("passes the account's evaluated flags and features to DashboardShell", async () => {
    const element = await DashboardLayout({
      children: <span>contenido</span>,
    });
    const html = renderToStaticMarkup(element);
    expect(html).toContain("data-shell");
    expect(html).toContain("contenido");
    expect(h.flagContexts).toEqual([{ userId: "user-1", accountId: "acc-1" }]);
    expect(h.props).toHaveLength(1);
    expect(h.props[0].initialFlags).toEqual({
      scheduling_enabled: true,
      parser_enabled: true,
    });
    expect(h.props[0].initialFeatures).toEqual({
      scheduling: true,
      parser: true,
      dian: false,
    });
  });

  it("falls back to client-side loading when the account cannot be resolved", async () => {
    h.failAccount = true;
    const element = await DashboardLayout({
      children: <span>contenido</span>,
    });
    renderToStaticMarkup(element);
    expect(h.props).toHaveLength(1);
    expect(h.props[0].initialFlags).toBeUndefined();
    expect(h.props[0].initialFeatures).toBeUndefined();
  });
});
