// ============================================================
// dian/credentials.ts — secret encryption and redaction helpers.
//
// Reuses the repository's AES-256-GCM implementation (ENCRYPTION_KEY)
// so DIAN credentials/certificates follow the same story as WhatsApp,
// calendar and Wompi tokens. Plaintext/ciphertext never leave server
// memory and never appear in logs or API responses.
// ============================================================

import { createHash, timingSafeEqual } from "node:crypto";

import { decrypt, encrypt } from "@/lib/whatsapp/encryption";

import { DianError } from "./types";

const SENSITIVE_KEY_RE =
  /(token|secret|password|passwd|pin|certificate|cert|authorization|api[_-]?key|p12)/i;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export function encryptSecret(plaintext: string): string {
  if (typeof plaintext !== "string" || plaintext.length === 0) {
    throw new DianError("invalid_secret", "Cannot encrypt an empty secret");
  }
  try {
    return encrypt(plaintext);
  } catch {
    throw new DianError(
      "encryption_failed",
      "Could not encrypt credential",
      { transient: true },
    );
  }
}

export function decryptSecret(ciphertext: string): string {
  if (typeof ciphertext !== "string" || ciphertext.length === 0) {
    throw new DianError("invalid_secret", "Cannot decrypt an empty secret");
  }
  try {
    return decrypt(ciphertext);
  } catch {
    throw new DianError(
      "decryption_failed",
      "Could not decrypt stored credential",
    );
  }
}

/** Constant-time secret comparison (length-independent via SHA-256). */
export function safeSecretEquals(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

export function redactSecrets(
  text: string,
  secrets: readonly (string | null | undefined)[] = [],
): string {
  let result = text;
  const uniqueSecrets = Array.from(
    new Set(
      secrets.filter(
        (secret): secret is string =>
          typeof secret === "string" && secret.length > 0,
      ),
    ),
  ).sort((a, b) => b.length - a.length);
  for (const secret of uniqueSecrets) {
    result = result.split(secret).join("[redacted]");
  }
  result = result.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
  return result;
}

export function sanitizeProviderError(
  error: unknown,
  secrets: readonly (string | null | undefined)[] = [],
): string {
  let raw: string;
  if (error instanceof Error) {
    raw = error.message || error.name;
  } else if (typeof error === "string") {
    raw = error;
  } else if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    raw = (error as { message: string }).message;
  } else {
    raw = "Provider error";
  }
  const redacted = redactSecrets(raw, secrets).replace(/\s+/g, " ").trim();
  return redacted.length > 300 ? redacted.slice(0, 300) : redacted || "Provider error";
}

function sanitizeValue(
  value: unknown,
  secrets: readonly (string | null | undefined)[],
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    const redacted = redactSecrets(value, secrets);
    return redacted.length > 2000 ? redacted.slice(0, 2000) : redacted;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (depth <= 0) return "[truncated]";
  if (Array.isArray(value)) {
    return value
      .slice(0, 50)
      .map((entry) => sanitizeValue(entry, secrets, depth - 1, seen));
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        output[key] = "[redacted]";
      } else {
        output[key] = sanitizeValue(entry, secrets, depth - 1, seen);
      }
    }
    return output;
  }
  return String(value);
}

export function sanitizeProviderPayload(
  value: unknown,
  secrets: readonly (string | null | undefined)[] = [],
): unknown {
  return sanitizeValue(value, secrets, 5, new WeakSet<object>());
}

export function isValidBase64(value: string): boolean {
  if (typeof value !== "string") return false;
  const compact = value.replace(/\s+/g, "");
  if (compact.length === 0 || compact.length % 4 !== 0) return false;
  return BASE64_RE.test(compact);
}

export function decodeBase64Bytes(value: string): Uint8Array | null {
  if (!isValidBase64(value)) return null;
  const compact = value.replace(/\s+/g, "");
  const bytes = Buffer.from(compact, "base64");
  if (bytes.length === 0) return null;
  // Reject non-canonical strings that decode without matching input.
  if (bytes.toString("base64") !== compact) return null;
  return new Uint8Array(bytes);
}
