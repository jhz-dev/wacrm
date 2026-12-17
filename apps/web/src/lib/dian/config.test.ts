import { describe, expect, it } from "vitest";

import {
  decryptSecret,
  encryptSecret,
} from "./credentials";
import {
  getDianConfig,
  getDianSecrets,
  markConfigReady,
  markProviderVerified,
  setConfigCertificate,
  suspendConfig,
  upsertDianConfig,
  type UpsertDianConfigInput,
} from "./config";
import {
  createFakeDianDb,
  makeConfigRow,
} from "./fake-db.test-helper";
import { DianError, type DianConfigRow } from "./types";

const VALID_INPUT: UpsertDianConfigInput = {
  legalName: "Emisor Test SAS",
  organizationType: "1",
  documentTypeIssuer: "31",
  nit: "900123456",
  dv: "8",
  taxLevelCode: "48",
  taxResponsibilities: ["O-13"],
  municipalityCode: "11001",
  municipalityName: "Bogotá",
  departmentName: "Cundinamarca",
  address: "Calle 123 # 45-67",
  email: "emisor@example.test",
  phone: "+573000000001",
  prefix: "FE",
  rangeFrom: 1,
  rangeTo: 1000,
  providerToken: "synthetic-token-secret-123",
};

function readyRow(overrides: Partial<DianConfigRow> = {}): DianConfigRow {
  return makeConfigRow({
    status: "ready",
    environment: "prod",
    legal_name: "Emisor Test SAS",
    organization_type: "1",
    document_type_issuer: "31",
    nit: "900123456",
    dv: "8",
    tax_level_code: "48",
    tax_responsibilities: ["O-13"],
    municipality_code: "11001",
    municipality_name: "Bogotá",
    department_name: "Cundinamarca",
    address: "Calle 123 # 45-67",
    email: "emisor@example.test",
    phone: "+573000000001",
    prefix: "FE",
    range_from: 1,
    range_to: 1000,
    provider_token_enc: encryptSecret("synthetic-token-secret-123"),
    certificate_enc: encryptSecret(
      Buffer.from("synthetic-p12").toString("base64"),
    ),
    certificate_password_enc: encryptSecret("cert-password"),
    certificate_expires_at: "2030-01-01",
    validated_at: "2026-12-15T00:00:00.000Z",
    provider_verified_at: "2026-12-15T00:00:00.000Z",
    test_set_completed_at: "2026-12-15T00:00:00.000Z",
    ready_at: "2026-12-15T00:00:00.000Z",
    ...overrides,
  });
}

describe("dian/config — masked view and secrets", () => {
  it("returns null when no config exists", async () => {
    const { db } = createFakeDianDb();
    await expect(getDianConfig(db, "acc-1")).resolves.toBeNull();
    await expect(getDianSecrets(db, "acc-1")).resolves.toBeNull();
  });

  it("saves an incomplete config as draft, then completes to validated", async () => {
    const fake = createFakeDianDb();
    const draft = await upsertDianConfig(fake.db, "acc-1", "user-1", {
      legalName: "Emisor Test SAS",
    });
    expect(draft.status).toBe("draft");
    expect(draft.hasProviderToken).toBe(false);
    expect(draft.legalName).toBe("Emisor Test SAS");

    const validated = await upsertDianConfig(
      fake.db,
      "acc-1",
      "user-1",
      VALID_INPUT,
    );
    expect(validated.status).toBe("validated");
    expect(validated.hasProviderToken).toBe(true);
    expect(validated.validatedAt).toBeTruthy();
    expect(validated.rangeFrom).toBe(1);
    expect(validated.rangeTo).toBe(1000);
  });

  it("encrypts secrets and never exposes plaintext/ciphertext in the public view", async () => {
    const fake = createFakeDianDb();
    const view = await upsertDianConfig(fake.db, "acc-1", "user-1", {
      ...VALID_INPUT,
      providerWebhookSecret: "synthetic-webhook-secret",
      softwarePin: "pin-987654",
    });
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain(VALID_INPUT.providerToken);
    expect(serialized).not.toContain("synthetic-webhook-secret");
    expect(serialized).not.toContain("pin-987654");
    expect(serialized).not.toContain("provider_token_enc");
    expect(serialized).not.toContain("certificate_password_enc");
    expect(view.hasProviderToken).toBe(true);
    expect(view.hasProviderWebhookSecret).toBe(true);
    expect(view.hasSoftwarePin).toBe(true);
    expect(view.hasCertificate).toBe(false);

    const stored = fake.tableRows("dian_configs")[0];
    const tokenEnc = String(stored.provider_token_enc);
    expect(tokenEnc).not.toContain(VALID_INPUT.providerToken);
    expect(tokenEnc.split(":")).toHaveLength(3);
    expect(decryptSecret(tokenEnc)).toBe(VALID_INPUT.providerToken);

    const secrets = await getDianSecrets(fake.db, "acc-1");
    expect(secrets?.providerToken).toBe(VALID_INPUT.providerToken);
    expect(secrets?.providerWebhookSecret).toBe("synthetic-webhook-secret");
    expect(secrets?.softwarePin).toBe("pin-987654");
  });

  it("preserves omitted secrets on partial patch and clears with empty/null", async () => {
    const fake = createFakeDianDb();
    await upsertDianConfig(fake.db, "acc-1", "user-1", VALID_INPUT);
    const originalEnc = String(
      fake.tableRows("dian_configs")[0].provider_token_enc,
    );

    const patched = await upsertDianConfig(fake.db, "acc-1", "user-1", {
      tradeName: "Comercial Test",
    });
    expect(patched.status).toBe("validated");
    expect(patched.hasProviderToken).toBe(true);
    expect(patched.tradeName).toBe("Comercial Test");
    expect(fake.tableRows("dian_configs")[0].provider_token_enc).toBe(originalEnc);

    const cleared = await upsertDianConfig(fake.db, "acc-1", "user-1", {
      providerToken: null,
    });
    expect(cleared.status).toBe("draft");
    expect(cleared.hasProviderToken).toBe(false);
    expect(fake.tableRows("dian_configs")[0].provider_token_enc).toBeNull();
  });

  it("validates provided fiscal fields on save", async () => {
    const fake = createFakeDianDb();
    await expect(
      upsertDianConfig(fake.db, "acc-1", "user-1", {
        ...VALID_INPUT,
        dv: "4",
      }),
    ).rejects.toMatchObject({ code: "invalid_dv" });
    await expect(
      upsertDianConfig(fake.db, "acc-1", "user-1", {
        ...VALID_INPUT,
        email: "not-an-email",
      }),
    ).rejects.toMatchObject({ code: "invalid_email" });
    await expect(
      upsertDianConfig(fake.db, "acc-1", "user-1", {
        ...VALID_INPUT,
        municipalityCode: "123",
      }),
    ).rejects.toMatchObject({ code: "invalid_municipality" });
    await expect(
      upsertDianConfig(fake.db, "acc-1", "user-1", {
        ...VALID_INPUT,
        rangeFrom: 10,
        rangeTo: 1,
      }),
    ).rejects.toMatchObject({ code: "invalid_range" });
  });

  it("degrades ready to validated and clears verification on sensitive edits", async () => {
    const fake = createFakeDianDb({
      dian_configs: [readyRow()],
    });
    const metadataOnly = await upsertDianConfig(fake.db, "acc-1", "user-1", {
      tradeName: "Commercial",
    });
    expect(metadataOnly.status).toBe("ready");
    expect(metadataOnly.providerVerifiedAt).toBe("2026-12-15T00:00:00.000Z");
    expect(metadataOnly.readyAt).toBe("2026-12-15T00:00:00.000Z");

    const sensitive = await upsertDianConfig(fake.db, "acc-1", "user-1", {
      providerToken: "rotated-token",
    });
    expect(sensitive.status).toBe("validated");
    expect(sensitive.providerVerifiedAt).toBeNull();
    expect(sensitive.readyAt).toBeNull();
    expect(sensitive.hasProviderToken).toBe(true);
  });
});

describe("dian/config — certificate and lifecycle", () => {
  it("stores an encrypted certificate with metadata and degrades ready", async () => {
    const fake = createFakeDianDb({ dian_configs: [readyRow()] });
    const base64 = Buffer.from("synthetic-p12-bytes").toString("base64");
    const view = await setConfigCertificate(fake.db, "acc-1", "user-1", {
      p12Base64: base64,
      password: "cert-password",
      expiresAt: "2031-06-30",
      subject: "CN=Emisor Test SAS",
    });
    expect(view.hasCertificate).toBe(true);
    expect(view.hasCertificatePassword).toBe(true);
    expect(view.certificateExpiresAt).toBe("2031-06-30");
    expect(view.certificateSubject).toBe("CN=Emisor Test SAS");
    expect(view.status).toBe("validated");
    expect(view.providerVerifiedAt).toBeNull();
    expect(view.readyAt).toBeNull();
    expect(JSON.stringify(view)).not.toContain(base64);
    expect(JSON.stringify(view)).not.toContain("cert-password");

    const stored = fake.tableRows("dian_configs")[0];
    expect(String(stored.certificate_enc)).not.toContain(base64);
    expect(decryptSecret(String(stored.certificate_enc))).toBe(base64);
    const secrets = await getDianSecrets(fake.db, "acc-1");
    expect(secrets?.certificateBase64).toBe(base64);
    expect(secrets?.certificatePassword).toBe("cert-password");
  });

  it("rejects invalid/oversized certificates and missing password", async () => {
    const fake = createFakeDianDb({ dian_configs: [readyRow()] });
    await expect(
      setConfigCertificate(fake.db, "acc-1", "user-1", {
        p12Base64: "not valid base64!",
        password: "x",
      }),
    ).rejects.toMatchObject({ code: "invalid_certificate" });
    const huge = Buffer.alloc(256 * 1024 + 1, 1).toString("base64");
    await expect(
      setConfigCertificate(fake.db, "acc-1", "user-1", {
        p12Base64: huge,
        password: "x",
      }),
    ).rejects.toMatchObject({ code: "certificate_too_large" });
    await expect(
      setConfigCertificate(fake.db, "acc-1", "user-1", {
        p12Base64: Buffer.from("p12").toString("base64"),
        password: "",
      }),
    ).rejects.toMatchObject({ code: "invalid_certificate" });
  });

  it("marks provider verification only from validated/ready", async () => {
    const fake = createFakeDianDb({ dian_configs: [readyRow({ status: "validated", environment: "test", provider_verified_at: null })] });
    const view = await markProviderVerified(fake.db, "acc-1", {
      providerAccountRef: "subaccount-1",
      certificateExpiresAt: "2031-01-01",
      verifiedAt: "2026-12-15T10:00:00.000Z",
    });
    expect(view.providerVerifiedAt).toBe("2026-12-15T10:00:00.000Z");
    expect(view.providerAccountRef).toBe("subaccount-1");
    expect(view.certificateExpiresAt).toBe("2031-01-01");

    const draftFake = createFakeDianDb({ dian_configs: [makeConfigRow()] });
    await expect(
      markProviderVerified(draftFake.db, "acc-1", {}),
    ).rejects.toMatchObject({ code: "config_not_ready" });
  });

  it("marks ready only with validated + verified + test set + valid cert + prod", async () => {
    const readyCandidate = readyRow({
      status: "validated",
      ready_at: null,
      provider_verified_at: "2026-12-15T00:00:00.000Z",
      test_set_completed_at: null,
    });
    const fake = createFakeDianDb({ dian_configs: [readyCandidate] });
    const view = await markConfigReady(fake.db, "acc-1", "admin-1", {
      markTestSetCompleted: true,
      now: new Date("2026-12-15T12:00:00Z"),
    });
    expect(view.status).toBe("ready");
    expect(view.readyAt).toBe("2026-12-15T12:00:00.000Z");
    expect(view.testSetCompletedAt).toBe("2026-12-15T12:00:00.000Z");

    const testFake = createFakeDianDb({
      dian_configs: [readyRow({ status: "validated", environment: "test" })],
    });
    await expect(
      markConfigReady(testFake.db, "acc-1", "admin-1", {
        markTestSetCompleted: true,
      }),
    ).rejects.toMatchObject({ code: "environment_prod_required" });

    const unverifiedFake = createFakeDianDb({
      dian_configs: [
        readyRow({
          status: "validated",
          provider_verified_at: null,
        }),
      ],
    });
    await expect(
      markConfigReady(unverifiedFake.db, "acc-1", "admin-1", {
        markTestSetCompleted: true,
      }),
    ).rejects.toMatchObject({ code: "provider_not_verified" });

    const noTestSetFake = createFakeDianDb({
      dian_configs: [
        readyRow({
          status: "validated",
          test_set_completed_at: null,
        }),
      ],
    });
    await expect(
      markConfigReady(noTestSetFake.db, "acc-1", "admin-1"),
    ).rejects.toMatchObject({ code: "test_set_required" });

    const expiredFake = createFakeDianDb({
      dian_configs: [
        readyRow({
          status: "validated",
          certificate_expires_at: "2020-01-01",
        }),
      ],
    });
    await expect(
      markConfigReady(expiredFake.db, "acc-1", "admin-1", {
        markTestSetCompleted: true,
        now: new Date("2026-12-15T12:00:00Z"),
      }),
    ).rejects.toMatchObject({ code: "certificate_expired" });

    await expect(
      markConfigReady(fake.db, "acc-1", "admin-1", {
        markTestSetCompleted: true,
      }),
    ).rejects.toMatchObject({ code: "invalid_status" });
  });

  it("suspends config with reason and blocks ready checks", async () => {
    const fake = createFakeDianDb({ dian_configs: [readyRow()] });
    const view = await suspendConfig(fake.db, "acc-1", "admin-1", "Cupo agotado");
    expect(view.status).toBe("suspended");
    expect(view.suspendedReason).toBe("Cupo agotado");
    expect(view.suspendedAt).toBeTruthy();
    await expect(
      markConfigReady(fake.db, "acc-1", "admin-1", { markTestSetCompleted: true }),
    ).rejects.toBeInstanceOf(DianError);
  });
});
