import { describe, expect, it } from "vitest";

import { decrypt } from "@/lib/whatsapp/encryption";

import {
  decodeBase64Bytes,
  decryptSecret,
  encryptSecret,
  isValidBase64,
  redactSecrets,
  safeSecretEquals,
  sanitizeProviderError,
  sanitizeProviderPayload,
} from "./credentials";
import { DianError } from "./types";

describe("dian/credentials — AES-256-GCM wrapper", () => {
  it("encrypts with the repository GCM format and round-trips", () => {
    const secret = "synthetic-provider-token-123";
    const encrypted = encryptSecret(secret);
    expect(encrypted).not.toContain(secret);
    expect(encrypted.split(":")).toHaveLength(3);
    expect(decryptSecret(encrypted)).toBe(secret);
    expect(decrypt(encrypted)).toBe(secret);
  });

  it("rejects empty plaintext/ciphertext and corrupt ciphertext", () => {
    expect(() => encryptSecret("")).toThrow(DianError);
    expect(() => decryptSecret("")).toThrow(DianError);
    expect(() => decryptSecret("not:valid:gcm")).toThrow(DianError);
  });
});

describe("dian/credentials — comparison/redaction/sanitization", () => {
  it("compares secrets safely (including length differences)", () => {
    expect(safeSecretEquals("abc", "abc")).toBe(true);
    expect(safeSecretEquals("abc", "abd")).toBe(false);
    expect(safeSecretEquals("abc", "abcdef")).toBe(false);
    expect(safeSecretEquals(null, "abc")).toBe(false);
  });

  it("redacts secrets and bearer tokens from error text", () => {
    const token = "super-secret-token";
    const text = `failed Bearer ${token} using ${token}`;
    const redacted = redactSecrets(text, [token]);
    expect(redacted).not.toContain(token);
    expect(redacted).toContain("[redacted]");
    expect(redacted).toContain("Bearer [redacted]");
  });

  it("sanitizes provider errors without leaking secrets or oversized text", () => {
    const token = "synthetic-token-xyz";
    const message = sanitizeProviderError(
      new Error(`401 invalid token ${token} ${"x".repeat(500)}`),
      [token],
    );
    expect(message).not.toContain(token);
    expect(message.length).toBeLessThanOrEqual(300);
  });

  it("sanitizes provider payloads recursively (sensitive keys + values)", () => {
    const secret = "synthetic-secret-value";
    const payload = sanitizeProviderPayload(
      {
        status: "accepted",
        cufe: "a".repeat(96),
        token: "should-be-redacted-by-key",
        nested: {
          password: "hidden",
          note: `echo ${secret}`,
          certificate: "certificate-bytes",
        },
        list: [{ authorization: "Bearer abc" }],
      },
      [secret],
    );
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("should-be-redacted-by-key");
    expect(serialized).not.toContain("hidden");
    expect(serialized).not.toContain("certificate-bytes");
    expect((payload as { token: string }).token).toBe("[redacted]");
  });

  it("validates/decodes canonical base64", () => {
    const bytes = Buffer.from("synthetic-p12-bytes");
    const encoded = bytes.toString("base64");
    expect(isValidBase64(encoded)).toBe(true);
    expect(Array.from(decodeBase64Bytes(encoded) ?? [])).toEqual(
      Array.from(bytes),
    );
    expect(decodeBase64Bytes("not-base64!")).toBeNull();
    expect(decodeBase64Bytes("")).toBeNull();
    expect(isValidBase64("abc")).toBe(false);
  });
});
