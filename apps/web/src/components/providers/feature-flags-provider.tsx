"use client";

import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import {
  FLAG_KEYS,
  isKnownFlagKey,
  type FlagKey,
  type FlagSet,
} from "@chatteo/feature-flags";

export interface FeatureFlagsSnapshot {
  flags: FlagSet;
  features: Record<string, boolean>;
  loading: boolean;
}

export interface FeatureFlagsProviderProps {
  children: ReactNode;
  /** Optional preloaded snapshot (SSR/tests). Defaults to fail-closed empty. */
  initialFlags?: Partial<FlagSet>;
  initialFeatures?: Record<string, boolean>;
}

function emptyFlagSet(): FlagSet {
  const flags = {} as FlagSet;
  for (const key of FLAG_KEYS) flags[key] = false;
  return flags;
}

function normalizeFlags(raw: unknown): FlagSet {
  const flags = emptyFlagSet();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return flags;
  const record = raw as Record<string, unknown>;
  for (const key of FLAG_KEYS) {
    flags[key] = record[key] === true;
  }
  return flags;
}

function normalizeFeatures(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const features: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key === "string" && key.length > 0) {
      features[key] = value === true;
    }
  }
  return features;
}

/** Parse the API payload into fail-closed client state. */
export function parseFeatureFlagsPayload(payload: unknown): {
  flags: FlagSet;
  features: Record<string, boolean>;
} {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { flags: emptyFlagSet(), features: {} };
  }
  const record = payload as Record<string, unknown>;
  return {
    flags: normalizeFlags(record.flags),
    features: normalizeFeatures(record.features),
  };
}

const FeatureFlagsContext = createContext<FeatureFlagsSnapshot>({
  flags: emptyFlagSet(),
  features: {},
  loading: true,
});

export function FeatureFlagsProvider({
  children,
  initialFlags,
  initialFeatures,
}: FeatureFlagsProviderProps) {
  const preloaded = initialFlags !== undefined || initialFeatures !== undefined;
  const [snapshot, setSnapshot] = useState<FeatureFlagsSnapshot>(() => ({
    flags: { ...emptyFlagSet(), ...(initialFlags ?? {}) },
    features: initialFeatures ? { ...initialFeatures } : {},
    loading: !preloaded,
  }));

  useEffect(() => {
    if (preloaded) return;
    let active = true;
    const controller = new AbortController();

    const load = async () => {
      try {
        const response = await fetch("/api/feature-flags", {
          credentials: "same-origin",
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("feature_flags_unavailable");
        const payload: unknown = await response.json();
        if (!active) return;
        setSnapshot({ ...parseFeatureFlagsPayload(payload), loading: false });
      } catch {
        if (!active) return;
        setSnapshot({ flags: emptyFlagSet(), features: {}, loading: false });
      }
    };

    void load();
    return () => {
      active = false;
      controller.abort();
    };
  }, [preloaded]);

  return (
    <FeatureFlagsContext.Provider value={snapshot}>
      {children}
    </FeatureFlagsContext.Provider>
  );
}

/** Full snapshot (flags, features, loading). */
export function useFeatureFlags(): FeatureFlagsSnapshot {
  return useContext(FeatureFlagsContext);
}

/** Typed flag hook; unknown keys fail closed to false. */
export function useFeatureFlag(key: FlagKey | string): boolean {
  const snapshot = useContext(FeatureFlagsContext);
  if (!isKnownFlagKey(key)) return false;
  return snapshot.flags[key] === true;
}

/** Plan entitlement hook; unknown/missing keys fail closed to false. */
export function useFeature(featureKey: string): boolean {
  const snapshot = useContext(FeatureFlagsContext);
  if (!featureKey) return false;
  return snapshot.features[featureKey] === true;
}
