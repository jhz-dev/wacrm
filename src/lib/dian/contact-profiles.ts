// ============================================================
// dian/contact-profiles.ts — fiscal profile CRUD for contacts.
//
// Every read/write is account-scoped (service role); the DB same-account
// trigger is the second wall. Contact lookups reject cross-tenant ids.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  hasValidationErrors,
  validateContactProfile,
} from "./validation";
import {
  DIAN_DOC_TYPES,
  DianError,
  type DianContactProfileRow,
  type DianDocType,
} from "./types";

const DOC_TYPE_SET: ReadonlySet<string> = new Set(DIAN_DOC_TYPES);

export interface UpsertContactProfileInput {
  doc_type?: DianDocType | string;
  doc_number?: string;
  dv?: string | null;
  organization_type?: string | null;
  tax_level_code?: string | null;
  tax_responsibilities?: string[] | null;
  municipality_code?: string | null;
  municipality_name?: string | null;
  department_name?: string | null;
  address?: string | null;
  email?: string | null;
  phone?: string | null;
  country_code?: string;
}

function readProfileField(
  body: Record<string, unknown>,
  snake: string,
  camel: string,
): unknown {
  if (Object.prototype.hasOwnProperty.call(body, snake)) return body[snake];
  if (Object.prototype.hasOwnProperty.call(body, camel)) return body[camel];
  return undefined;
}

/** Route-safe camelCase/snake_case body mapping (unknown keys ignored). */
export function parseContactProfileBody(
  body: Record<string, unknown>,
): UpsertContactProfileInput | null {
  const input: UpsertContactProfileInput = {};
  const fields: ReadonlyArray<[
    string,
    string,
    keyof UpsertContactProfileInput,
  ]> = [
    ["doc_type", "docType", "doc_type"],
    ["doc_number", "docNumber", "doc_number"],
    ["dv", "dv", "dv"],
    ["organization_type", "organizationType", "organization_type"],
    ["tax_level_code", "taxLevelCode", "tax_level_code"],
    ["tax_responsibilities", "taxResponsibilities", "tax_responsibilities"],
    ["municipality_code", "municipalityCode", "municipality_code"],
    ["municipality_name", "municipalityName", "municipality_name"],
    ["department_name", "departmentName", "department_name"],
    ["address", "address", "address"],
    ["email", "email", "email"],
    ["phone", "phone", "phone"],
    ["country_code", "countryCode", "country_code"],
  ];
  for (const [snake, camel, target] of fields) {
    const value = readProfileField(body, snake, camel);
    if (value === undefined) continue;
    if (value !== null && typeof value !== "string" && !Array.isArray(value)) {
      return null;
    }
    if (Array.isArray(value) && target !== "tax_responsibilities") return null;
    if (
      target === "tax_responsibilities" &&
      value !== null &&
      !Array.isArray(value) &&
      typeof value !== "string"
    ) {
      return null;
    }
    (input as Record<string, unknown>)[target] = value;
  }
  return input;
}

async function assertContactInAccount(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
): Promise<void> {
  if (!accountId || !contactId) {
    throw new DianError("contact_not_found", "Contact does not exist");
  }
  const { data, error } = await db
    .from("contacts")
    .select("id")
    .eq("id", contactId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) {
    throw new DianError("contact_lookup_failed", "Could not verify contact", {
      transient: true,
    });
  }
  if (!data) {
    throw new DianError("contact_not_found", "Contact does not exist");
  }
}

export async function getContactProfile(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
): Promise<DianContactProfileRow | null> {
  if (!accountId || !contactId) return null;
  const { data, error } = await db
    .from("dian_contact_profiles")
    .select("*")
    .eq("account_id", accountId)
    .eq("contact_id", contactId)
    .maybeSingle();
  if (error) {
    throw new DianError("profile_read_failed", "Could not read fiscal profile", {
      transient: true,
    });
  }
  return (data as DianContactProfileRow | null) ?? null;
}

export async function listContactProfiles(
  db: SupabaseClient,
  accountId: string,
): Promise<DianContactProfileRow[]> {
  if (!accountId) return [];
  const { data, error } = await db
    .from("dian_contact_profiles")
    .select("*")
    .eq("account_id", accountId)
    .order("updated_at", { ascending: false });
  if (error) {
    throw new DianError("profile_read_failed", "Could not list fiscal profiles", {
      transient: true,
    });
  }
  return (data as DianContactProfileRow[] | null) ?? [];
}

function normalizeOptionalText(
  value: unknown,
  max: number,
  field: string,
): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new DianError("invalid_contact_profile", `Invalid ${field}`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > max) {
    throw new DianError("invalid_contact_profile", `Invalid ${field}`);
  }
  return trimmed;
}

export async function upsertContactProfile(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  input: UpsertContactProfileInput,
  actorId: string | null = null,
): Promise<DianContactProfileRow> {
  await assertContactInAccount(db, accountId, contactId);
  const existing = await getContactProfile(db, accountId, contactId);

  const docTypeRaw =
    input.doc_type !== undefined ? input.doc_type : existing?.doc_type ?? "31";
  if (typeof docTypeRaw !== "string" || !DOC_TYPE_SET.has(docTypeRaw)) {
    throw new DianError("invalid_doc_type", "Invalid document type", {
      issues: [
        {
          code: "invalid_doc_type",
          severity: "error",
          field: "doc_type",
          messageKey: "invalid_doc_type",
        },
      ],
    });
  }
  const docType = docTypeRaw as DianDocType;

  const docNumberRaw =
    input.doc_number !== undefined
      ? input.doc_number
      : existing?.doc_number ?? "";
  if (typeof docNumberRaw !== "string") {
    throw new DianError("invalid_doc_number", "Invalid document number");
  }
  const docNumber = docNumberRaw.trim();
  if (docNumber.length === 0) {
    throw new DianError("invalid_doc_number", "Document number is required");
  }

  const dv =
    input.dv !== undefined
      ? normalizeOptionalText(input.dv, 1, "dv")
      : existing?.dv ?? null;
  const organizationType =
    input.organization_type !== undefined
      ? normalizeOptionalText(input.organization_type, 20, "organization_type")
      : existing?.organization_type ?? null;
  const taxLevelCode =
    input.tax_level_code !== undefined
      ? normalizeOptionalText(input.tax_level_code, 10, "tax_level_code")
      : existing?.tax_level_code ?? null;

  let taxResponsibilities: string[];
  if (input.tax_responsibilities === undefined) {
    taxResponsibilities = existing?.tax_responsibilities ?? [];
  } else if (input.tax_responsibilities === null) {
    taxResponsibilities = [];
  } else if (!Array.isArray(input.tax_responsibilities)) {
    throw new DianError("invalid_contact_profile", "Invalid tax responsibilities");
  } else {
    taxResponsibilities = input.tax_responsibilities.map((entry) => {
      if (
        typeof entry !== "string" ||
        entry.trim().length === 0 ||
        entry.trim().length > 20
      ) {
        throw new DianError("invalid_contact_profile", "Invalid tax responsibility");
      }
      return entry.trim();
    });
    if (taxResponsibilities.length > 10) {
      throw new DianError("invalid_contact_profile", "Too many tax responsibilities");
    }
  }

  const municipalityCode =
    input.municipality_code !== undefined
      ? normalizeOptionalText(input.municipality_code, 5, "municipality_code")
      : existing?.municipality_code ?? null;
  const municipalityName =
    input.municipality_name !== undefined
      ? normalizeOptionalText(input.municipality_name, 120, "municipality_name")
      : existing?.municipality_name ?? null;
  const departmentName =
    input.department_name !== undefined
      ? normalizeOptionalText(input.department_name, 120, "department_name")
      : existing?.department_name ?? null;
  const address =
    input.address !== undefined
      ? normalizeOptionalText(input.address, 300, "address")
      : existing?.address ?? null;
  const email =
    input.email !== undefined
      ? normalizeOptionalText(input.email, 254, "email")
      : existing?.email ?? null;
  const phone =
    input.phone !== undefined
      ? normalizeOptionalText(input.phone, 40, "phone")
      : existing?.phone ?? null;
  const countryCodeRaw =
    input.country_code !== undefined
      ? input.country_code
      : existing?.country_code ?? "CO";
  if (typeof countryCodeRaw !== "string") {
    throw new DianError("invalid_country", "Invalid country code");
  }
  const countryCode = countryCodeRaw.trim().toUpperCase();

  const merged: Partial<DianContactProfileRow> = {
    account_id: accountId,
    contact_id: contactId,
    doc_type: docType,
    doc_number: docNumber,
    dv,
    organization_type: organizationType,
    tax_level_code: taxLevelCode,
    tax_responsibilities: taxResponsibilities,
    municipality_code: municipalityCode,
    municipality_name: municipalityName,
    department_name: departmentName,
    address,
    email,
    phone,
    country_code: countryCode,
  };

  const issues = validateContactProfile(merged);
  if (hasValidationErrors(issues)) {
    throw new DianError(
      issues[0].code,
      "Invalid fiscal profile",
      { issues },
    );
  }

  const nowIso = new Date().toISOString();
  const payload = {
    account_id: accountId,
    contact_id: contactId,
    doc_type: docType,
    doc_number: docNumber,
    dv,
    organization_type: organizationType,
    tax_level_code: taxLevelCode,
    tax_responsibilities: taxResponsibilities,
    municipality_code: municipalityCode,
    municipality_name: municipalityName,
    department_name: departmentName,
    address,
    email,
    phone,
    country_code: countryCode,
    created_by: existing ? existing.created_by ?? actorId : actorId,
    updated_at: nowIso,
  };
  const { error } = await db
    .from("dian_contact_profiles")
    .upsert(payload, { onConflict: "contact_id" });
  if (error) {
    throw new DianError("profile_write_failed", "Could not save fiscal profile", {
      transient: true,
    });
  }
  const saved = await getContactProfile(db, accountId, contactId);
  if (!saved) {
    throw new DianError("profile_write_failed", "Could not save fiscal profile", {
      transient: true,
    });
  }
  return saved;
}

export async function deleteContactProfile(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
): Promise<boolean> {
  if (!accountId || !contactId) return false;
  const existing = await getContactProfile(db, accountId, contactId);
  if (!existing) return false;
  const { error } = await db
    .from("dian_contact_profiles")
    .delete()
    .eq("account_id", accountId)
    .eq("contact_id", contactId);
  if (error) {
    throw new DianError("profile_delete_failed", "Could not delete fiscal profile", {
      transient: true,
    });
  }
  return true;
}
