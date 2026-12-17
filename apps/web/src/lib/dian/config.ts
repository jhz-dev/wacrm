// ============================================================
// dian/config.ts — account DIAN configuration service.
//
// Mirrors the Wompi BYOA config pattern:
//   getDianConfig()      -> safe masked view (has* booleans, no secrets)
//   getDianSecrets()     -> server-only decrypted credentials
//   upsertDianConfig()   -> admin partial patch, encrypts secrets
//   setConfigCertificate -> encrypted .p12 + password + metadata
//   markProviderVerified / markConfigReady / suspendConfig
//
// Every query is account-scoped; writes are service-role only.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  CERT_MAX_BYTES,
  MAX_WITHHOLDING_RATE_BP,
} from "./limits";
import {
  decodeBase64Bytes,
  decryptSecret,
  encryptSecret,
} from "./credentials";
import {
  computeNitDv,
  hasValidationErrors,
  isValidEmail,
  isValidMunicipalityCode,
  isValidPrefix,
  validateConfigForValidation,
} from "./validation";
import {
  DIAN_DOC_TYPES,
  DIAN_ENVIRONMENTS,
  DIAN_PROVIDER_NAMES,
  DianError,
  type DianConfigRow,
  type DianConfigStatus,
  type DianConfigView,
  type DianEnvironment,
  type DianProviderName,
  type DianSecrets,
  type ValidationIssue,
} from "./types";

const CONFIG_COLUMNS =
  "id, account_id, provider, environment, status, legal_name, trade_name, " +
  "organization_type, document_type_issuer, nit, dv, tax_level_code, " +
  "tax_responsibilities, municipality_code, municipality_name, department_name, " +
  "address, email, phone, prefix, range_from, range_to, resolution_number, " +
  "resolution_date, provider_account_ref, software_id, provider_token_enc, " +
  "provider_webhook_secret_enc, software_pin_enc, certificate_enc, " +
  "certificate_password_enc, certificate_subject, certificate_expires_at, " +
  "validated_at, provider_verified_at, test_set_completed_at, ready_at, " +
  "suspended_at, suspended_reason, last_error_code, last_error_at, created_by, " +
  "created_at, updated_at";

const PROVIDER_SET: ReadonlySet<string> = new Set(DIAN_PROVIDER_NAMES);
const ENVIRONMENT_SET: ReadonlySet<string> = new Set(DIAN_ENVIRONMENTS);
const DOC_TYPE_SET: ReadonlySet<string> = new Set(DIAN_DOC_TYPES);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface UpsertDianConfigInput {
  provider?: DianProviderName;
  environment?: DianEnvironment;
  legalName?: string | null;
  tradeName?: string | null;
  organizationType?: string | null;
  documentTypeIssuer?: string;
  nit?: string | null;
  dv?: string | null;
  taxLevelCode?: string | null;
  taxResponsibilities?: string[] | null;
  municipalityCode?: string | null;
  municipalityName?: string | null;
  departmentName?: string | null;
  address?: string | null;
  email?: string | null;
  phone?: string | null;
  prefix?: string | null;
  rangeFrom?: number | null;
  rangeTo?: number | null;
  resolutionNumber?: string | null;
  resolutionDate?: string | null;
  providerAccountRef?: string | null;
  softwareId?: string | null;
  providerToken?: string | null;
  providerWebhookSecret?: string | null;
  softwarePin?: string | null;
}

export interface SetCertificateInput {
  p12Base64: string;
  password: string;
  expiresAt?: string | null;
  subject?: string | null;
}

export interface ProviderVerifiedResult {
  providerAccountRef?: string | null;
  certificateExpiresAt?: string | null;
  verifiedAt?: string;
}

export interface MarkConfigReadyOptions {
  markTestSetCompleted?: boolean;
  now?: Date;
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function toConfigView(row: DianConfigRow): DianConfigView {
  return {
    id: row.id,
    accountId: row.account_id,
    provider: row.provider,
    environment: row.environment,
    status: row.status,
    legalName: row.legal_name,
    tradeName: row.trade_name,
    organizationType: row.organization_type,
    documentTypeIssuer: row.document_type_issuer ?? "31",
    nit: row.nit,
    dv: row.dv,
    taxLevelCode: row.tax_level_code,
    taxResponsibilities: Array.isArray(row.tax_responsibilities)
      ? row.tax_responsibilities
      : [],
    municipalityCode: row.municipality_code,
    municipalityName: row.municipality_name,
    departmentName: row.department_name,
    address: row.address,
    email: row.email,
    phone: row.phone,
    prefix: row.prefix,
    rangeFrom: numberOrNull(row.range_from),
    rangeTo: numberOrNull(row.range_to),
    resolutionNumber: row.resolution_number,
    resolutionDate: row.resolution_date,
    providerAccountRef: row.provider_account_ref,
    softwareId: row.software_id,
    certificateSubject: row.certificate_subject,
    certificateExpiresAt: row.certificate_expires_at,
    hasProviderToken: Boolean(row.provider_token_enc),
    hasProviderWebhookSecret: Boolean(row.provider_webhook_secret_enc),
    hasSoftwarePin: Boolean(row.software_pin_enc),
    hasCertificate: Boolean(row.certificate_enc),
    hasCertificatePassword: Boolean(row.certificate_password_enc),
    validatedAt: row.validated_at,
    providerVerifiedAt: row.provider_verified_at,
    testSetCompletedAt: row.test_set_completed_at,
    readyAt: row.ready_at,
    suspendedAt: row.suspended_at,
    suspendedReason: row.suspended_reason,
    lastErrorCode: row.last_error_code,
    lastErrorAt: row.last_error_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function loadConfigRow(
  db: SupabaseClient,
  accountId: string,
): Promise<DianConfigRow | null> {
  if (!accountId) throw new DianError("invalid_account", "Account is required");
  const { data, error } = await db
    .from("dian_configs")
    .select(CONFIG_COLUMNS)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) {
    throw new DianError("config_read_failed", "Could not read DIAN config", {
      transient: true,
    });
  }
  return (data as DianConfigRow | null) ?? null;
}

export async function getDianConfig(
  db: SupabaseClient,
  accountId: string,
): Promise<DianConfigView | null> {
  const row = await loadConfigRow(db, accountId);
  return row ? toConfigView(row) : null;
}

/** Server-only: decrypted credentials for the provider adapter/worker. */
export async function getDianSecrets(
  db: SupabaseClient,
  accountId: string,
): Promise<DianSecrets | null> {
  const row = await loadConfigRow(db, accountId);
  if (!row) return null;
  return {
    provider: row.provider,
    environment: row.environment,
    status: row.status,
    providerAccountRef: row.provider_account_ref,
    softwareId: row.software_id,
    providerToken: row.provider_token_enc
      ? decryptSecret(row.provider_token_enc)
      : null,
    providerWebhookSecret: row.provider_webhook_secret_enc
      ? decryptSecret(row.provider_webhook_secret_enc)
      : null,
    softwarePin: row.software_pin_enc ? decryptSecret(row.software_pin_enc) : null,
    certificateBase64: row.certificate_enc
      ? decryptSecret(row.certificate_enc)
      : null,
    certificatePassword: row.certificate_password_enc
      ? decryptSecret(row.certificate_password_enc)
      : null,
    certificateSubject: row.certificate_subject,
    certificateExpiresAt: row.certificate_expires_at,
  };
}

function normalizeText(value: unknown, max: number, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new DianError("invalid_config", `Invalid ${field}`, {
      issues: [{ code: "invalid_config", severity: "error", field, messageKey: "invalid_config" }],
    });
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > max) {
    throw new DianError("invalid_config", `Invalid ${field}`, {
      issues: [{ code: "invalid_config", severity: "error", field, messageKey: "invalid_config" }],
    });
  }
  return trimmed;
}

function normalizeNonEmptyText(
  value: unknown,
  max: number,
  field: string,
): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DianError("invalid_config", `Invalid ${field}`);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new DianError("invalid_config", `Invalid ${field}`);
  }
  return trimmed;
}

function normalizeOptionalSecret(
  value: unknown,
  field: string,
  max = 8192,
): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new DianError("invalid_secret", `Invalid ${field}`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > max) {
    throw new DianError("invalid_secret", `Invalid ${field}`);
  }
  return trimmed;
}

function normalizeSecretEnc(
  value: unknown,
  existingEnc: string | null,
  field: string,
  max = 8192,
): { enc: string | null; changed: boolean } {
  if (value === undefined) return { enc: existingEnc, changed: false };
  const normalized = normalizeOptionalSecret(value, field, max);
  if (normalized === null) {
    return { enc: null, changed: existingEnc !== null };
  }
  const enc = encryptSecret(normalized);
  return { enc, changed: true };
}

function validateProvidedConfigFields(row: DianConfigRow): void {
  const issues: ValidationIssue[] = [];
  const push = (code: string, field: string) => {
    issues.push({ code, severity: "error", field, messageKey: code });
  };

  if (!PROVIDER_SET.has(row.provider)) push("invalid_provider", "provider");
  if (!ENVIRONMENT_SET.has(row.environment)) {
    push("invalid_environment", "environment");
  }
  if (!DOC_TYPE_SET.has(row.document_type_issuer)) {
    push("invalid_doc_type", "document_type_issuer");
  }
  if (row.nit !== null && !/^\d{5,15}$/.test(row.nit)) {
    push("invalid_nit", "nit");
  }
  if (row.dv !== null && !/^\d$/.test(row.dv)) {
    push("invalid_dv", "dv");
  }
  if (
    row.nit !== null &&
    /^\d{5,15}$/.test(row.nit) &&
    row.dv !== null &&
    computeNitDv(row.nit) !== row.dv
  ) {
    push("invalid_dv", "dv");
  }
  if (row.email !== null && !isValidEmail(row.email)) {
    push("invalid_email", "email");
  }
  if (row.municipality_code !== null && !isValidMunicipalityCode(row.municipality_code)) {
    push("invalid_municipality", "municipality_code");
  }
  if (row.prefix !== null && !isValidPrefix(row.prefix)) {
    push("invalid_prefix", "prefix");
  }
  if (
    row.range_from !== null &&
    (!Number.isSafeInteger(row.range_from) || row.range_from <= 0)
  ) {
    push("invalid_range", "range_from");
  }
  if (
    row.range_to !== null &&
    (!Number.isSafeInteger(row.range_to) || row.range_to <= 0)
  ) {
    push("invalid_range", "range_to");
  }
  if (
    row.range_from !== null &&
    row.range_to !== null &&
    row.range_to < row.range_from
  ) {
    push("invalid_range", "range");
  }
  if (row.resolution_date !== null && !ISO_DATE_RE.test(row.resolution_date)) {
    push("invalid_date", "resolution_date");
  }
  if (row.tax_responsibilities.length > 10) {
    push("invalid_config", "tax_responsibilities");
  }
  if (issues.length > 0) {
    throw new DianError(issues[0].code, "Invalid DIAN config", { issues });
  }
}

function defaultConfigRow(accountId: string, actorId: string | null): DianConfigRow {
  const now = new Date().toISOString();
  return {
    id: "",
    account_id: accountId,
    provider: "matias",
    environment: "test",
    status: "draft",
    legal_name: null,
    trade_name: null,
    organization_type: null,
    document_type_issuer: "31",
    nit: null,
    dv: null,
    tax_level_code: null,
    tax_responsibilities: [],
    municipality_code: null,
    municipality_name: null,
    department_name: null,
    address: null,
    email: null,
    phone: null,
    prefix: null,
    range_from: null,
    range_to: null,
    resolution_number: null,
    resolution_date: null,
    provider_account_ref: null,
    software_id: null,
    provider_token_enc: null,
    provider_webhook_secret_enc: null,
    software_pin_enc: null,
    certificate_enc: null,
    certificate_password_enc: null,
    certificate_subject: null,
    certificate_expires_at: null,
    validated_at: null,
    provider_verified_at: null,
    test_set_completed_at: null,
    ready_at: null,
    suspended_at: null,
    suspended_reason: null,
    last_error_code: null,
    last_error_at: null,
    created_by: actorId,
    created_at: now,
    updated_at: now,
  };
}

/**
 * Admin partial patch. Omitted fields preserve stored values; null or
 * empty string explicitly clears nullable fields/secrets. Sensitive
 * edits (provider/environment/NIT/DV/credentials/provider refs) degrade
 * status and clear provider verification/ready timestamps.
 */
export async function upsertDianConfig(
  db: SupabaseClient,
  accountId: string,
  actorId: string | null,
  input: UpsertDianConfigInput,
): Promise<DianConfigView> {
  if (!accountId) throw new DianError("invalid_account", "Account is required");
  const existing = await loadConfigRow(db, accountId);
  const base = existing ?? defaultConfigRow(accountId, actorId);
  const next: DianConfigRow = { ...base };
  let sensitiveChanged = false;

  const setNullable = (
    key: keyof DianConfigRow,
    value: unknown,
    max: number,
    field: string,
    sensitive = false,
  ): void => {
    if (value === undefined) return;
    const normalized = normalizeText(value, max, field);
    if (next[key] !== normalized) {
      if (sensitive) sensitiveChanged = true;
      (next as unknown as Record<string, unknown>)[key] = normalized;
    }
  };

  if (input.provider !== undefined) {
    if (
      typeof input.provider !== "string" ||
      !PROVIDER_SET.has(input.provider)
    ) {
      throw new DianError("invalid_provider", "Invalid DIAN provider");
    }
    if (next.provider !== input.provider) {
      next.provider = input.provider;
      sensitiveChanged = true;
    }
  }
  if (input.environment !== undefined) {
    if (
      typeof input.environment !== "string" ||
      !ENVIRONMENT_SET.has(input.environment)
    ) {
      throw new DianError("invalid_environment", "Invalid DIAN environment");
    }
    if (next.environment !== input.environment) {
      next.environment = input.environment;
      sensitiveChanged = true;
    }
  }
  if (input.documentTypeIssuer !== undefined) {
    const value = normalizeNonEmptyText(input.documentTypeIssuer, 2, "document_type_issuer");
    if (!DOC_TYPE_SET.has(value)) {
      throw new DianError("invalid_doc_type", "Invalid document type issuer");
    }
    next.document_type_issuer = value;
  }
  setNullable("legal_name", input.legalName, 300, "legal_name");
  setNullable("trade_name", input.tradeName, 300, "trade_name");
  setNullable("organization_type", input.organizationType, 20, "organization_type");
  setNullable("tax_level_code", input.taxLevelCode, 10, "tax_level_code");
  setNullable("nit", input.nit === undefined ? undefined : input.nit === null ? null : normalizeText(input.nit, 15, "nit"), 15, "nit", true);
  setNullable("dv", input.dv === undefined ? undefined : input.dv === null ? null : normalizeText(input.dv, 1, "dv"), 1, "dv", true);
  setNullable("municipality_code", input.municipalityCode, 5, "municipality_code");
  setNullable("municipality_name", input.municipalityName, 120, "municipality_name");
  setNullable("department_name", input.departmentName, 120, "department_name");
  setNullable("address", input.address, 300, "address");
  setNullable("email", input.email, 254, "email");
  setNullable("phone", input.phone, 40, "phone");
  setNullable("prefix", input.prefix, 10, "prefix");
  setNullable("resolution_number", input.resolutionNumber, 80, "resolution_number");
  setNullable(
    "resolution_date",
    input.resolutionDate,
    10,
    "resolution_date",
  );
  setNullable(
    "provider_account_ref",
    input.providerAccountRef,
    120,
    "provider_account_ref",
    true,
  );
  setNullable("software_id", input.softwareId, 80, "software_id", true);

  if (input.taxResponsibilities !== undefined) {
    if (input.taxResponsibilities === null) {
      next.tax_responsibilities = [];
    } else if (!Array.isArray(input.taxResponsibilities)) {
      throw new DianError("invalid_config", "Invalid tax responsibilities");
    } else {
      const cleaned = input.taxResponsibilities.map((entry) => {
        if (typeof entry !== "string" || entry.trim().length === 0 || entry.length > 20) {
          throw new DianError("invalid_config", "Invalid tax responsibility");
        }
        return entry.trim();
      });
      if (cleaned.length > 10) {
        throw new DianError("invalid_config", "Too many tax responsibilities");
      }
      next.tax_responsibilities = cleaned;
    }
  }

  const setNumeric = (
    key: "range_from" | "range_to",
    value: unknown,
    field: string,
  ): void => {
    if (value === undefined) return;
    if (value === null) {
      next[key] = null;
      return;
    }
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value <= 0
    ) {
      throw new DianError("invalid_range", `Invalid ${field}`);
    }
    next[key] = value;
  };
  setNumeric("range_from", input.rangeFrom, "range_from");
  setNumeric("range_to", input.rangeTo, "range_to");

  const token = normalizeSecretEnc(
    input.providerToken,
    base.provider_token_enc,
    "provider_token",
  );
  const webhook = normalizeSecretEnc(
    input.providerWebhookSecret,
    base.provider_webhook_secret_enc,
    "provider_webhook_secret",
    2048,
  );
  const pin = normalizeSecretEnc(
    input.softwarePin,
    base.software_pin_enc,
    "software_pin",
    512,
  );
  if (token.changed) sensitiveChanged = true;
  if (webhook.changed) sensitiveChanged = true;
  if (pin.changed) sensitiveChanged = true;
  next.provider_token_enc = token.enc;
  next.provider_webhook_secret_enc = webhook.enc;
  next.software_pin_enc = pin.enc;

  validateProvidedConfigFields(next);

  const now = new Date();
  const nowIso = now.toISOString();
  const localIssues = validateConfigForValidation(next);
  const localValid = !hasValidationErrors(localIssues);

  let nextStatus: DianConfigStatus;
  let validatedAt = base.validated_at;
  let providerVerifiedAt = base.provider_verified_at;
  let readyAt = base.ready_at;
  let testSetCompletedAt = base.test_set_completed_at;

  if (sensitiveChanged) {
    providerVerifiedAt = null;
    readyAt = null;
  }

  if (base.status === "suspended" && existing) {
    nextStatus = "suspended";
  } else if (!localValid) {
    nextStatus = "draft";
    readyAt = null;
    providerVerifiedAt = null;
  } else if (base.status === "ready" && !sensitiveChanged) {
    nextStatus = "ready";
  } else {
    nextStatus = "validated";
    if (!validatedAt || sensitiveChanged || base.status === "draft") {
      validatedAt = nowIso;
    }
  }
  if (nextStatus === "draft" && existing) {
    readyAt = null;
  }
  if (nextStatus === "suspended") {
    testSetCompletedAt = base.test_set_completed_at;
  }

  next.status = nextStatus;
  next.validated_at = validatedAt;
  next.provider_verified_at = providerVerifiedAt;
  next.ready_at = readyAt;
  next.test_set_completed_at = testSetCompletedAt;
  next.created_by = existing ? existing.created_by ?? actorId : actorId;
  next.updated_at = nowIso;

  const payload = {
    account_id: accountId,
    provider: next.provider,
    environment: next.environment,
    status: next.status,
    legal_name: next.legal_name,
    trade_name: next.trade_name,
    organization_type: next.organization_type,
    document_type_issuer: next.document_type_issuer,
    nit: next.nit,
    dv: next.dv,
    tax_level_code: next.tax_level_code,
    tax_responsibilities: next.tax_responsibilities,
    municipality_code: next.municipality_code,
    municipality_name: next.municipality_name,
    department_name: next.department_name,
    address: next.address,
    email: next.email,
    phone: next.phone,
    prefix: next.prefix,
    range_from: next.range_from,
    range_to: next.range_to,
    resolution_number: next.resolution_number,
    resolution_date: next.resolution_date,
    provider_account_ref: next.provider_account_ref,
    software_id: next.software_id,
    provider_token_enc: next.provider_token_enc,
    provider_webhook_secret_enc: next.provider_webhook_secret_enc,
    software_pin_enc: next.software_pin_enc,
    certificate_enc: next.certificate_enc,
    certificate_password_enc: next.certificate_password_enc,
    certificate_subject: next.certificate_subject,
    certificate_expires_at: next.certificate_expires_at,
    validated_at: next.validated_at,
    provider_verified_at: next.provider_verified_at,
    test_set_completed_at: next.test_set_completed_at,
    ready_at: next.ready_at,
    suspended_at: next.suspended_at,
    suspended_reason: next.suspended_reason,
    last_error_code: next.last_error_code,
    last_error_at: next.last_error_at,
    created_by: next.created_by,
    updated_at: nowIso,
  };

  const { error } = await db
    .from("dian_configs")
    .upsert(payload, { onConflict: "account_id" });
  if (error) {
    throw new DianError("config_write_failed", "Could not save DIAN config", {
      transient: true,
    });
  }
  const saved = await getDianConfig(db, accountId);
  if (!saved) {
    throw new DianError("config_write_failed", "Could not save DIAN config", {
      transient: true,
    });
  }
  return saved;
}

export async function setConfigCertificate(
  db: SupabaseClient,
  accountId: string,
  actorId: string | null,
  input: SetCertificateInput,
): Promise<DianConfigView> {
  if (!accountId) throw new DianError("invalid_account", "Account is required");
  const existing = await loadConfigRow(db, accountId);
  if (!existing) {
    throw new DianError("config_not_found", "DIAN config does not exist");
  }
  const bytes = decodeBase64Bytes(input.p12Base64);
  if (!bytes) {
    throw new DianError("invalid_certificate", "Certificate must be valid base64");
  }
  if (bytes.byteLength > CERT_MAX_BYTES) {
    throw new DianError("certificate_too_large", "Certificate exceeds size limit");
  }
  if (typeof input.password !== "string" || input.password.length === 0) {
    throw new DianError("invalid_certificate", "Certificate password is required");
  }
  if (input.password.length > 1024) {
    throw new DianError("invalid_certificate", "Certificate password is too long");
  }
  let expiresAt = existing.certificate_expires_at;
  if (input.expiresAt !== undefined) {
    if (input.expiresAt === null || input.expiresAt.trim() === "") {
      expiresAt = null;
    } else if (!ISO_DATE_RE.test(input.expiresAt.trim())) {
      throw new DianError("invalid_date", "Certificate expiry must be YYYY-MM-DD");
    } else {
      expiresAt = input.expiresAt.trim();
    }
  }
  const subject =
    input.subject === undefined
      ? existing.certificate_subject
      : normalizeText(input.subject, 300, "certificate_subject");

  const compactBase64 = input.p12Base64.replace(/\s+/g, "");
  const certificateEnc = encryptSecret(compactBase64);
  const passwordEnc = encryptSecret(input.password);
  const nowIso = new Date().toISOString();

  const merged: DianConfigRow = {
    ...existing,
    certificate_enc: certificateEnc,
    certificate_password_enc: passwordEnc,
    certificate_expires_at: expiresAt,
    certificate_subject: subject,
  };
  const localValid = !hasValidationErrors(validateConfigForValidation(merged));
  let status: DianConfigStatus;
  if (existing.status === "suspended") {
    status = "suspended";
  } else if (!localValid) {
    status = "draft";
  } else {
    status = "validated";
  }
  const validatedAt =
    status === "validated" && !existing.validated_at
      ? nowIso
      : existing.validated_at;

  const { error } = await db
    .from("dian_configs")
    .update({
      certificate_enc: certificateEnc,
      certificate_password_enc: passwordEnc,
      certificate_expires_at: expiresAt,
      certificate_subject: subject,
      status,
      validated_at: validatedAt,
      provider_verified_at: null,
      ready_at: null,
      updated_at: nowIso,
    })
    .eq("account_id", accountId);
  if (error) {
    throw new DianError("config_write_failed", "Could not save certificate", {
      transient: true,
    });
  }
  void actorId;
  const saved = await getDianConfig(db, accountId);
  if (!saved) {
    throw new DianError("config_write_failed", "Could not save certificate", {
      transient: true,
    });
  }
  return saved;
}

export async function markProviderVerified(
  db: SupabaseClient,
  accountId: string,
  result: ProviderVerifiedResult,
): Promise<DianConfigView> {
  if (!accountId) throw new DianError("invalid_account", "Account is required");
  const existing = await loadConfigRow(db, accountId);
  if (!existing) {
    throw new DianError("config_not_found", "DIAN config does not exist");
  }
  if (existing.status !== "validated" && existing.status !== "ready") {
    throw new DianError("config_not_ready", "DIAN config is not ready to verify");
  }
  const nowIso = result.verifiedAt ?? new Date().toISOString();
  const patch: Record<string, unknown> = {
    provider_verified_at: nowIso,
    last_error_code: null,
    last_error_at: null,
    updated_at: nowIso,
  };
  if (result.providerAccountRef !== undefined) {
    patch.provider_account_ref = normalizeText(
      result.providerAccountRef,
      120,
      "provider_account_ref",
    );
  }
  if (result.certificateExpiresAt !== undefined) {
    if (
      result.certificateExpiresAt !== null &&
      result.certificateExpiresAt.trim() !== "" &&
      !ISO_DATE_RE.test(result.certificateExpiresAt.trim())
    ) {
      throw new DianError("invalid_date", "Invalid certificate expiry");
    }
    patch.certificate_expires_at =
      result.certificateExpiresAt === null ||
      result.certificateExpiresAt.trim() === ""
        ? null
        : result.certificateExpiresAt.trim();
  }
  const { error } = await db
    .from("dian_configs")
    .update(patch)
    .eq("account_id", accountId);
  if (error) {
    throw new DianError("config_write_failed", "Could not save verification", {
      transient: true,
    });
  }
  const saved = await getDianConfig(db, accountId);
  if (!saved) {
    throw new DianError("config_write_failed", "Could not save verification", {
      transient: true,
    });
  }
  return saved;
}

export async function markConfigReady(
  db: SupabaseClient,
  accountId: string,
  actorId: string | null,
  options: MarkConfigReadyOptions = {},
): Promise<DianConfigView> {
  if (!accountId) throw new DianError("invalid_account", "Account is required");
  if (!actorId) throw new DianError("invalid_actor", "Actor is required");
  const existing = await loadConfigRow(db, accountId);
  if (!existing) {
    throw new DianError("config_not_found", "DIAN config does not exist");
  }
  if (existing.status !== "validated") {
    throw new DianError("invalid_status", "DIAN config must be validated first");
  }
  if (existing.environment !== "prod") {
    throw new DianError(
      "environment_prod_required",
      "DIAN config must use production environment to be marked ready",
    );
  }
  if (!existing.provider_verified_at) {
    throw new DianError(
      "provider_not_verified",
      "DIAN provider connection must be verified first",
    );
  }
  if (!existing.test_set_completed_at && options.markTestSetCompleted !== true) {
    throw new DianError(
      "test_set_required",
      "DIAN test set must be completed before marking ready",
    );
  }
  if (!existing.certificate_enc || !existing.certificate_password_enc) {
    throw new DianError("certificate_missing", "DIAN certificate is required");
  }
  if (!existing.certificate_expires_at) {
    throw new DianError(
      "certificate_missing",
      "DIAN certificate expiry is required",
    );
  }
  const now = options.now ?? new Date();
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  if (existing.certificate_expires_at.trim() < today) {
    throw new DianError("certificate_expired", "DIAN certificate has expired");
  }
  if (hasValidationErrors(validateConfigForValidation(existing))) {
    throw new DianError("config_not_ready", "DIAN config is incomplete");
  }
  const nowIso = now.toISOString();
  const { error } = await db
    .from("dian_configs")
    .update({
      status: "ready",
      test_set_completed_at:
        existing.test_set_completed_at ??
        (options.markTestSetCompleted ? nowIso : null),
      ready_at: nowIso,
      updated_at: nowIso,
    })
    .eq("account_id", accountId);
  if (error) {
    throw new DianError("config_write_failed", "Could not mark DIAN config ready", {
      transient: true,
    });
  }
  const saved = await getDianConfig(db, accountId);
  if (!saved) {
    throw new DianError("config_write_failed", "Could not mark DIAN config ready", {
      transient: true,
    });
  }
  return saved;
}

export async function suspendConfig(
  db: SupabaseClient,
  accountId: string,
  actorId: string | null,
  reason?: string | null,
): Promise<DianConfigView> {
  if (!accountId) throw new DianError("invalid_account", "Account is required");
  const existing = await loadConfigRow(db, accountId);
  if (!existing) {
    throw new DianError("config_not_found", "DIAN config does not exist");
  }
  const normalizedReason = normalizeText(reason ?? null, 300, "suspended_reason");
  const nowIso = new Date().toISOString();
  const { error } = await db
    .from("dian_configs")
    .update({
      status: "suspended",
      suspended_at: nowIso,
      suspended_reason: normalizedReason,
      updated_at: nowIso,
    })
    .eq("account_id", accountId);
  if (error) {
    throw new DianError("config_write_failed", "Could not suspend DIAN config", {
      transient: true,
    });
  }
  void actorId;
  const saved = await getDianConfig(db, accountId);
  if (!saved) {
    throw new DianError("config_write_failed", "Could not suspend DIAN config", {
      transient: true,
    });
  }
  return saved;
}

export const DIAN_CONFIG_MAX_WITHHOLDING_RATE_BP = MAX_WITHHOLDING_RATE_BP;
