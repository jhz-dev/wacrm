import { describe, expect, it } from "vitest";

import { decryptToken, encryptToken } from "./encrypt";

describe("scheduling calendar token encryption", () => {
  it("roundtrips encrypted OAuth tokens with AES-256-GCM", () => {
    const encrypted = encryptToken("ya29.secret-access-token");
    expect(encrypted.split(":")).toHaveLength(3);
    expect(encrypted).not.toContain("secret-access-token");
    expect(decryptToken(encrypted)).toBe("ya29.secret-access-token");
  });

  it("uses a fresh IV per encryption", () => {
    const a = encryptToken("same-token");
    const b = encryptToken("same-token");
    expect(a).not.toBe(b);
    expect(decryptToken(a)).toBe("same-token");
    expect(decryptToken(b)).toBe("same-token");
  });

  it("rejects tampered ciphertext", () => {
    const encrypted = encryptToken("refresh-token");
    const [iv, ct, tag] = encrypted.split(":");
    const tampered = `${iv}:${ct.slice(0, -2)}00:${tag}`;
    expect(() => decryptToken(tampered)).toThrow();
  });

  it("refuses empty tokens", () => {
    expect(() => encryptToken("")).toThrow(/empty token/i);
    expect(() => decryptToken("")).toThrow(/empty token/i);
  });
});
