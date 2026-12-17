// ============================================================
// parser/limits.ts — hard limits and env-driven operational knobs.
//
// Pure constants/readers; safe to import in tests. Secret-free.
// ============================================================

import type { ParserInputKind } from "./types";

export const XML_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
export const ZIP_MAX_BYTES = 20 * 1024 * 1024; // 20 MiB
export const PDF_MAX_BYTES = 15 * 1024 * 1024; // 15 MiB
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
export const STORAGE_MAX_BYTES = 20 * 1024 * 1024; // bucket cap (DB check)
export const ZIP_MAX_ENTRIES = 20;
export const ZIP_MAX_ENTRY_BYTES = 5 * 1024 * 1024;
export const ZIP_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
export const PDF_MAX_PAGES = 10;
export const PDF_MIN_TEXT_CHARS = 100;
export const PDF_MAX_TEXT_CHARS = 60_000;
export const MAX_LINES = 5_000;
export const MAX_ATTEMPTS = 3;
export const LEASE_SECONDS = 180;
export const BATCH_SIZE = 3;
export const VISION_TIMEOUT_MS = 45_000;
export const TEXT_TIMEOUT_MS = 30_000;
export const AI_MONTHLY_CAP = 300;
export const XML_MONTHLY_CAP = 2000;
export const EXPORT_MAX_DOCUMENTS = 2000;
export const EXPORT_MAX_LINES = 10_000;
export const BACKOFF_MS: readonly number[] = [60_000, 300_000, 900_000];

export type ParserQuotaBucket = "ai" | "xml";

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

export function parserMaxAttempts(env: NodeJS.ProcessEnv = process.env): number {
  return readInt(env, "PARSER_MAX_ATTEMPTS", MAX_ATTEMPTS, 1, 5);
}

export function parserLeaseSeconds(env: NodeJS.ProcessEnv = process.env): number {
  return readInt(env, "PARSER_LEASE_SECONDS", LEASE_SECONDS, 30, 600);
}

export function parserBatchSize(env: NodeJS.ProcessEnv = process.env): number {
  return readInt(env, "PARSER_BATCH_SIZE", BATCH_SIZE, 1, 10);
}

export function parserMaxPdfPages(env: NodeJS.ProcessEnv = process.env): number {
  return readInt(env, "PARSER_MAX_PDF_PAGES", PDF_MAX_PAGES, 1, 20);
}

export function parserVisionTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return readInt(env, "PARSER_VISION_TIMEOUT_MS", VISION_TIMEOUT_MS, 1_000, 120_000);
}

export function parserTextTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return readInt(env, "PARSER_TEXT_TIMEOUT_MS", TEXT_TIMEOUT_MS, 1_000, 120_000);
}

export function parserAiMonthlyCap(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return readInt(env, "PARSER_AI_MONTHLY_CAP", AI_MONTHLY_CAP, 0, 1_000_000);
}

export function parserXmlMonthlyCap(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return readInt(env, "PARSER_XML_MONTHLY_CAP", XML_MONTHLY_CAP, 0, 1_000_000);
}

export function parserKindLimit(kind: ParserInputKind): number {
  switch (kind) {
    case "xml":
      return XML_MAX_BYTES;
    case "zip":
      return ZIP_MAX_BYTES;
    case "pdf":
      return PDF_MAX_BYTES;
    case "image":
      return IMAGE_MAX_BYTES;
  }
}

export function parserQuotaBucket(kind: ParserInputKind): ParserQuotaBucket {
  return kind === "pdf" || kind === "image" ? "ai" : "xml";
}

export function parserMonthlyCap(
  kind: ParserInputKind,
  env: NodeJS.ProcessEnv = process.env,
): number {
  return parserQuotaBucket(kind) === "ai"
    ? parserAiMonthlyCap(env)
    : parserXmlMonthlyCap(env);
}

/** True when a monthly upload count is still within the kind cap. */
export function isWithinParserMonthlyCap(
  usedCount: number,
  kind: ParserInputKind,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const used = Number.isFinite(usedCount) && usedCount > 0 ? Math.floor(usedCount) : 0;
  const cap = parserMonthlyCap(kind, env);
  if (cap <= 0) return false;
  return used < cap;
}
