import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  FeatureFlagsProvider,
  parseFeatureFlagsPayload,
  useFeature,
  useFeatureFlag,
  useFeatureFlags,
} from "./feature-flags-provider";

function Probe() {
  const snapshot = useFeatureFlags();
  return (
    <span>
      {[
        String(useFeatureFlag("scheduling_enabled")),
        String(useFeatureFlag("parser_enabled")),
        String(useFeatureFlag("unknown_flag")),
        String(useFeature("scheduling")),
        String(useFeature("unknown.feature")),
        String(snapshot.loading),
      ].join(":")}
    </span>
  );
}

describe("FeatureFlagsProvider — fail-closed defaults", () => {
  it("renders false/empty/loading=true on SSR before fetch and outside a provider", () => {
    const withProvider = renderToStaticMarkup(
      <FeatureFlagsProvider>
        <Probe />
      </FeatureFlagsProvider>,
    );
    expect(withProvider).toBe(
      "<span>false:false:false:false:false:true</span>",
    );

    const outside = renderToStaticMarkup(<Probe />);
    expect(outside).toBe("<span>false:false:false:false:false:true</span>");
  });

  it("exposes preloaded flags/features to hooks and fails closed on unknown keys", () => {
    const html = renderToStaticMarkup(
      <FeatureFlagsProvider
        initialFlags={{ scheduling_enabled: true, parser_enabled: false }}
        initialFeatures={{ scheduling: true, "payments.wompi_byoa": false }}
      >
        <Probe />
      </FeatureFlagsProvider>,
    );
    expect(html).toBe("<span>true:false:false:true:false:false</span>");
  });
});

describe("parseFeatureFlagsPayload", () => {
  it("keeps only known boolean flags and boolean features", () => {
    const parsed = parseFeatureFlagsPayload({
      flags: {
        scheduling_enabled: true,
        parser_enabled: "yes",
        injected: true,
      },
      features: {
        scheduling: true,
        "payments.wompi_byoa": 1,
        dian: false,
      },
      rules: [{ id: "must-not-leak" }],
    });
    expect(parsed.flags.scheduling_enabled).toBe(true);
    expect(parsed.flags.parser_enabled).toBe(false);
    expect(parsed.features).toEqual({
      scheduling: true,
      "payments.wompi_byoa": false,
      dian: false,
    });
    expect(JSON.stringify(parsed)).not.toContain("injected");
    expect(JSON.stringify(parsed)).not.toContain("must-not-leak");
  });

  it("returns fail-closed defaults for malformed payloads", () => {
    for (const payload of [null, undefined, "[]", 42, [], {}]) {
      const parsed = parseFeatureFlagsPayload(payload);
      expect(Object.values(parsed.flags).every((v) => v === false)).toBe(true);
      expect(Object.keys(parsed.flags)).toContain("scheduling_enabled");
      expect(parsed.features).toEqual({});
    }
  });
});
