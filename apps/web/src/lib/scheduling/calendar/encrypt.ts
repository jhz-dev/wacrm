// ============================================================
// scheduling/calendar/encrypt.ts — app-level token encryption for
// Google Calendar OAuth credentials.
//
// Reuses the repository's AES-256-GCM implementation (ENCRYPTION_KEY)
// so calendar tokens follow the same authenticated-encryption and key
// rotation story as WhatsApp tokens. Ciphertexts are stored in
// `calendar_integrations.*_token_enc`; plaintext tokens never leave the
// server process or appear in logs/API responses.
// ============================================================

import { decrypt, encrypt } from "@/lib/whatsapp/encryption";

export function encryptToken(plaintext: string): string {
  if (typeof plaintext !== "string" || plaintext.length === 0) {
    throw new Error("Cannot encrypt an empty token");
  }
  return encrypt(plaintext);
}

export function decryptToken(ciphertext: string): string {
  if (typeof ciphertext !== "string" || ciphertext.length === 0) {
    throw new Error("Cannot decrypt an empty token");
  }
  return decrypt(ciphertext);
}
