// ============================================================
// dian/limits.ts — hard limits and env-driven operational knobs.
//
// Pure constants/readers; safe to import in tests. Secret-free.
// ============================================================

export const XML_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
export const PDF_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
export const CERT_MAX_BYTES = 256 * 1024; // 256 KiB
export const BODY_MAX_BYTES = 1024 * 1024; // 1 MiB
export const MAX_ITEMS = 500;
export const MAX_ATTEMPTS = 5;
export const LEASE_SECONDS = 120;
export const BATCH_SIZE = 5;
export const BACKOFF_MS: readonly number[] = [
  30_000,
  120_000,
  600_000,
  3_600_000,
  21_600_000,
];
export const SIGNED_URL_TTL_SEC = 600;
export const RETENTION_YEARS = 5;
export const PENDING_DOCS_POLL_MIN = 5;
export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_WITHHOLDING_RATE_BP = 10_000;
export const TEXTS_MAX = 1000;

function readInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (!raw || !raw.trim()) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  const int = Math.floor(value);
  if (int < min) return min;
  if (int > max) return max;
  return int;
}

export function dianMaxAttempts(env: NodeJS.ProcessEnv = process.env): number {
  return readInt(env, "DIAN_MAX_ATTEMPTS", MAX_ATTEMPTS, 1, 10);
}

export function dianLeaseSeconds(env: NodeJS.ProcessEnv = process.env): number {
  return readInt(env, "DIAN_LEASE_SECONDS", LEASE_SECONDS, 30, 600);
}

export function dianBatchSize(env: NodeJS.ProcessEnv = process.env): number {
  return readInt(env, "DIAN_BATCH_SIZE", BATCH_SIZE, 1, 20);
}

export function dianRequestTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return readInt(
    env,
    "DIAN_REQUEST_TIMEOUT_MS",
    REQUEST_TIMEOUT_MS,
    1_000,
    120_000,
  );
}
