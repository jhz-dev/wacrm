/**
 * byoa-config — capa de acceso a `wompi_configs` (migración 065).
 *
 * Aislamiento: el cliente service-role se mockea (`./admin-client`,
 * molde subscription.test.ts); la crypto es REAL — encrypt()/decrypt()
 * AES-256-GCM con el ENCRYPTION_KEY dummy de 32 bytes que fija
 * vitest.config.ts. Los contratos que blindan estos tests:
 *
 *  - Roundtrip: setWompiConfig cifra; lo almacenado NO es el
 *    plaintext, tiene forma GCM (iv:ct:tag) y decrypt() lo devuelve
 *    íntegro. getWompiSecrets hace el camino inverso.
 *  - La llave pública viaja en plaintext (no es secreto del gateway)
 *    pero getWompiConfig la enmascara: prefijo de entorno + últimos 4.
 *  - getWompiConfig NUNCA expone material privado: ni plaintext, ni
 *    ciphertext, ni campos extra (shape exacto de 4 claves).
 *  - setWompiConfig sin privateKey (o sin publicKey) → error, y NO
 *    toca la base.
 *  - webhookSecret ausente = patch parcial: preserva el secret ya
 *    guardado; string vacío o null = limpiar explícitamente.
 *  - El upsert es idempotente: onConflict 'account_id'.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { decrypt, encrypt } from "@/lib/whatsapp/encryption";

const h = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  rowError: null as { message: string } | null,
  selectCalls: [] as { table: string; columns: string | null }[],
  upsertCalls: [] as {
    table: string;
    row: Record<string, unknown>;
    options: Record<string, unknown>;
  }[],
}));

vi.mock("./admin-client", () => ({
  supabaseAdmin: () => ({
    from(table: string) {
      const chain: Record<string, unknown> = {
        select: (columns?: string) => {
          h.selectCalls.push({ table, columns: columns ?? null });
          return chain;
        },
        eq: () => chain,
        maybeSingle: async () => ({ data: h.row, error: h.rowError }),
        upsert: async (
          row: Record<string, unknown>,
          options: Record<string, unknown>,
        ) => {
          h.upsertCalls.push({ table, row, options });
          return { data: row, error: null };
        },
      };
      return chain;
    },
  }),
}));

import {
  getWompiConfig,
  getWompiSecrets,
  maskPublicKey,
  setWompiConfig,
} from "./byoa-config";

const PRIVATE_KEY = "prv_prod_0a1b2c3d4e5f6g7h8i9j";
const PUBLIC_KEY = "pub_prod_ABCDEFGH1234";
const WEBHOOK_SECRET = "events_test_9z8y7x6w5v4u";

beforeEach(() => {
  h.row = null;
  h.rowError = null;
  h.selectCalls = [];
  h.upsertCalls = [];
});

describe("setWompiConfig", () => {
  it("encrypts both secrets with real AES-256-GCM and stores the public key plaintext", async () => {
    await setWompiConfig("acc-1", {
      privateKey: PRIVATE_KEY,
      publicKey: PUBLIC_KEY,
      webhookSecret: WEBHOOK_SECRET,
    });

    expect(h.upsertCalls).toHaveLength(1);
    const stored = h.upsertCalls[0].row;
    expect(stored.account_id).toBe("acc-1");
    expect(stored.public_key).toBe(PUBLIC_KEY);

    const privEnc = String(stored.private_key_enc);
    expect(privEnc).not.toBe(PRIVATE_KEY);
    expect(privEnc).not.toContain(PRIVATE_KEY);
    expect(privEnc.split(":")).toHaveLength(3); // iv : ciphertext : authTag
    expect(decrypt(privEnc)).toBe(PRIVATE_KEY);

    const secretEnc = String(stored.webhook_secret_enc);
    expect(secretEnc.split(":")).toHaveLength(3);
    expect(decrypt(secretEnc)).toBe(WEBHOOK_SECRET);
  });

  it("is an idempotent upsert keyed on account_id, status connected by default", async () => {
    await setWompiConfig("acc-1", {
      privateKey: PRIVATE_KEY,
      publicKey: PUBLIC_KEY,
    });
    await setWompiConfig("acc-1", {
      privateKey: PRIVATE_KEY,
      publicKey: PUBLIC_KEY,
    });

    expect(h.upsertCalls).toHaveLength(2);
    for (const call of h.upsertCalls) {
      expect(call.table).toBe("wompi_configs");
      expect(call.options).toMatchObject({ onConflict: "account_id" });
      expect(call.row.status).toBe("connected");
    }
  });

  it("blank webhookSecret explicitly clears the stored secret", async () => {
    h.row = {
      status: "connected",
      public_key: PUBLIC_KEY,
      private_key_enc: encrypt(PRIVATE_KEY),
      webhook_secret_enc: encrypt(WEBHOOK_SECRET),
    };

    const view = await setWompiConfig("acc-1", {
      privateKey: PRIVATE_KEY,
      publicKey: PUBLIC_KEY,
      webhookSecret: "   ",
    });

    expect(h.upsertCalls[0].row.webhook_secret_enc).toBeNull();
    expect(view.hasWebhookSecret).toBe(false);
  });

  it("null webhookSecret explicitly clears the stored secret", async () => {
    h.row = {
      status: "connected",
      public_key: PUBLIC_KEY,
      private_key_enc: encrypt(PRIVATE_KEY),
      webhook_secret_enc: encrypt(WEBHOOK_SECRET),
    };

    const view = await setWompiConfig("acc-1", {
      privateKey: PRIVATE_KEY,
      publicKey: PUBLIC_KEY,
      webhookSecret: null,
    });

    expect(h.upsertCalls[0].row.webhook_secret_enc).toBeNull();
    expect(view.hasWebhookSecret).toBe(false);
  });

  it("omitted webhookSecret patches around the column and preserves the stored secret", async () => {
    h.row = {
      status: "connected",
      public_key: PUBLIC_KEY,
      private_key_enc: encrypt(PRIVATE_KEY),
      webhook_secret_enc: encrypt(WEBHOOK_SECRET),
    };

    const view = await setWompiConfig("acc-1", {
      privateKey: PRIVATE_KEY,
      publicKey: PUBLIC_KEY,
    });

    const stored = h.upsertCalls[0].row;
    expect(stored).not.toHaveProperty("webhook_secret_enc");
    expect(stored.private_key_enc).toBeDefined();
    expect(view.hasWebhookSecret).toBe(true);
  });

  it("omitted webhookSecret without a stored secret keeps the column out of the patch", async () => {
    const view = await setWompiConfig("acc-1", {
      privateKey: PRIVATE_KEY,
      publicKey: PUBLIC_KEY,
    });

    expect(h.upsertCalls[0].row).not.toHaveProperty("webhook_secret_enc");
    expect(view.hasWebhookSecret).toBe(false);
  });

  it("honors an explicit status", async () => {
    await setWompiConfig("acc-1", {
      privateKey: PRIVATE_KEY,
      publicKey: PUBLIC_KEY,
      status: "disconnected",
    });
    expect(h.upsertCalls[0].row.status).toBe("disconnected");
  });

  it("without privateKey throws and never touches the database", async () => {
    await expect(
      setWompiConfig("acc-1", { privateKey: "  ", publicKey: PUBLIC_KEY }),
    ).rejects.toThrow(/llave privada/i);
    expect(h.upsertCalls).toHaveLength(0);
  });

  it("without publicKey throws and never touches the database", async () => {
    await expect(
      setWompiConfig("acc-1", { privateKey: PRIVATE_KEY, publicKey: "" }),
    ).rejects.toThrow(/llave pública/i);
    expect(h.upsertCalls).toHaveLength(0);
  });

  it("returns the safe view (masked, booleans) — never the raw key", async () => {
    const view = await setWompiConfig("acc-1", {
      privateKey: PRIVATE_KEY,
      publicKey: PUBLIC_KEY,
      webhookSecret: WEBHOOK_SECRET,
    });
    expect(view).toEqual({
      status: "connected",
      publicKeyMasked: maskPublicKey(PUBLIC_KEY),
      hasPrivateKey: true,
      hasWebhookSecret: true,
    });
    expect(JSON.stringify(view)).not.toContain(PRIVATE_KEY);
  });
});

describe("getWompiConfig", () => {
  it("masks the public key: env prefix + last four only", async () => {
    h.row = {
      status: "connected",
      public_key: PUBLIC_KEY,
      private_key_enc: encrypt(PRIVATE_KEY),
      webhook_secret_enc: encrypt(WEBHOOK_SECRET),
    };
    const view = await getWompiConfig("acc-1");

    expect(view.status).toBe("connected");
    expect(view.publicKeyMasked).toContain("pub_prod_");
    expect(view.publicKeyMasked).toContain("1234");
    expect(view.publicKeyMasked).not.toBe(PUBLIC_KEY);
    expect(view.publicKeyMasked).not.toContain("ABCDEFGH");
  });

  it("never exposes private material — exact 4-key shape, no ciphertext, no plaintext", async () => {
    const privEnc = encrypt(PRIVATE_KEY);
    const secretEnc = encrypt(WEBHOOK_SECRET);
    h.row = {
      status: "connected",
      public_key: PUBLIC_KEY,
      private_key_enc: privEnc,
      webhook_secret_enc: secretEnc,
    };
    const view = await getWompiConfig("acc-1");

    expect(Object.keys(view).sort()).toEqual([
      "hasPrivateKey",
      "hasWebhookSecret",
      "publicKeyMasked",
      "status",
    ]);
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain(PRIVATE_KEY);
    expect(serialized).not.toContain(WEBHOOK_SECRET);
    expect(serialized).not.toContain(privEnc);
    expect(serialized).not.toContain(secretEnc);
    expect(view.hasPrivateKey).toBe(true);
    expect(view.hasWebhookSecret).toBe(true);
  });

  it("reports a missing webhook secret as false", async () => {
    h.row = {
      status: "connected",
      public_key: PUBLIC_KEY,
      private_key_enc: encrypt(PRIVATE_KEY),
      webhook_secret_enc: null,
    };
    const view = await getWompiConfig("acc-1");
    expect(view.hasWebhookSecret).toBe(false);
    expect(view.hasPrivateKey).toBe(true);
  });

  it("without a row returns the disconnected empty view", async () => {
    expect(await getWompiConfig("acc-1")).toEqual({
      status: "disconnected",
      publicKeyMasked: "",
      hasPrivateKey: false,
      hasWebhookSecret: false,
    });
  });

  it("propagates database errors", async () => {
    h.rowError = { message: "boom" };
    await expect(getWompiConfig("acc-1")).rejects.toThrow("boom");
  });
});

describe("getWompiSecrets (server-side only)", () => {
  it("round-trips stored ciphertext back to plaintext", async () => {
    h.row = {
      status: "connected",
      public_key: PUBLIC_KEY,
      private_key_enc: encrypt(PRIVATE_KEY),
      webhook_secret_enc: encrypt(WEBHOOK_SECRET),
    };
    expect(await getWompiSecrets("acc-1")).toEqual({
      status: "connected",
      publicKey: PUBLIC_KEY,
      privateKey: PRIVATE_KEY,
      webhookSecret: WEBHOOK_SECRET,
    });
  });

  it("returns null webhookSecret when none is stored", async () => {
    h.row = {
      status: "connected",
      public_key: PUBLIC_KEY,
      private_key_enc: encrypt(PRIVATE_KEY),
      webhook_secret_enc: null,
    };
    const secrets = await getWompiSecrets("acc-1");
    expect(secrets!.webhookSecret).toBeNull();
    expect(secrets!.privateKey).toBe(PRIVATE_KEY);
  });

  it("returns null when the account has no config", async () => {
    expect(await getWompiSecrets("acc-1")).toBeNull();
  });

  it("surfaces a decrypt failure (rotated ENCRYPTION_KEY) instead of faking 'not configured'", async () => {
    h.row = {
      status: "connected",
      public_key: PUBLIC_KEY,
      private_key_enc: "tampered:cipher:text",
      webhook_secret_enc: null,
    };
    await expect(getWompiSecrets("acc-1")).rejects.toThrow();
  });
});

describe("maskPublicKey", () => {
  it("keeps the Wompi env prefix and the last four characters", () => {
    expect(maskPublicKey("pub_test_0123456789abcdef")).toBe(
      "pub_test_••••••••cdef",
    );
    expect(maskPublicKey("pub_prod_xyz")).toBe("pub_prod_••••••••_xyz");
  });

  it("masks unknown shapes entirely except the last four", () => {
    expect(maskPublicKey("sk-live-0123456789")).toBe("••••••••6789");
  });

  it("never leaks short or empty keys", () => {
    expect(maskPublicKey("abc")).toBe("••••••••");
    expect(maskPublicKey("")).toBe("");
    expect(maskPublicKey("   ")).toBe("");
  });
});
