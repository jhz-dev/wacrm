// ============================================================
// dian/provider/index.ts — provider factory.
//
// Default provider is `matias` (env DIAN_PROVIDER). Unimplemented
// providers fail explicitly with `provider_not_supported`.
// ============================================================

import type { DianProviderName } from "../types";
import { MatiasDianProvider, type MatiasProviderOptions } from "./matias";
import {
  DianProviderError,
  type DianProvider,
} from "./types";

export function getDianProviderName(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (env.DIAN_PROVIDER ?? "").trim().toLowerCase() || "matias";
}

export function resolveDianProvider(
  name?: string | null,
  options: MatiasProviderOptions = {},
): DianProvider {
  const env = options.env ?? process.env;
  const resolved = (name ?? getDianProviderName(env)).trim().toLowerCase();
  switch (resolved) {
    case "matias":
      return new MatiasDianProvider(options);
    case "gravamenex":
    case "alanube":
      throw new DianProviderError(
        "provider_not_supported",
        `DIAN provider "${resolved}" is not implemented yet`,
      );
    default:
      throw new DianProviderError(
        "provider_not_supported",
        `Unknown DIAN provider "${resolved}"`,
      );
  }
}

export type { DianProvider, DianProviderName };
