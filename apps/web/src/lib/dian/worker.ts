// ============================================================
// dian/worker.ts — bounded outbox drain + provider orchestration.
//
// Claims jobs through SECURITY DEFINER RPCs, re-verifies the module/
// config before every provider call, maps provider outcomes to
// monotonic invoice transitions, stores XML/PDF in the private bucket
// and never logs secrets, certificates, raw responses or PII.
//
// Ambiguous submission failures (captured at the adapter boundary as
// `transient && ambiguous`) become `failed submission_uncertain` with
// NO automatic issue retry; a reconcile_uncertain job performs the
// provider lookup by external_id first.
// ============================================================

import { createHash, randomUUID } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import { hasModule as defaultHasModule } from "@/lib/billing/subscription";

import { getDianConfig, getDianSecrets } from "./config";
import { getContactProfile } from "./contact-profiles";
import {
  processDeliveryJob,
  type DianDeliveryDeps,
} from "./delivery";
import {
  redactSecrets,
  sanitizeProviderError,
  sanitizeProviderPayload,
} from "./credentials";
import { dianGloballyEnabled } from "./gate";
import {
  applyProviderStatus,
  configViewToIssueConfig,
  invoiceRowToTotals,
  invoiceRowsToLineInputs,
  type ApplyProviderStatusInput,
} from "./invoices";
import {
  dianBatchSize,
  dianLeaseSeconds,
  dianMaxAttempts,
  PDF_MAX_BYTES,
  XML_MAX_BYTES,
} from "./limits";
import { notifyDianInvoiceEvent } from "./notifications";
import {
  claimNextOutboxJob,
  completeOutboxJob,
  computeOutboxBackoffMs,
  deferOutboxJob,
  enqueueOrResetOutboxJob,
  failOutboxJob,
} from "./outbox";
import { resolveDianProvider } from "./provider";
import type {
  DianProvider,
  IssueCreditNoteInput,
  IssueInvoiceInput,
  ProviderContext,
  ProviderParty,
} from "./provider/types";
import {
  DIAN_BUCKET,
  buildDocumentPath,
  uploadObject,
  type DianStorageClient,
} from "./storage";
import {
  DianError,
  type DianConfigView,
  type DianInvoiceItemRow,
  type DianInvoiceRow,
  type DianOutboxRow,
  type DianSecrets,
} from "./types";
import {
  hasValidationErrors,
  validateInvoiceForIssue,
  type ContactProfileValidationInput,
} from "./validation";

export type WorkerModuleChecker = (
  accountId: string,
  module: "dian",
) => Promise<boolean>;

export interface DianWorkerDeps extends DianDeliveryDeps {
  providerFactory?: (providerName: string) => DianProvider;
  storage?: DianStorageClient;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  hasModule?: WorkerModuleChecker;
  notify?: typeof notifyDianInvoiceEvent;
}

export interface DrainDianOutboxOptions extends DianWorkerDeps {
  db: SupabaseClient;
  workerId?: string;
  batchSize?: number;
  leaseSeconds?: number;
  maxAttempts?: number;
}

export interface DrainDianOutboxResult {
  processed: number;
  jobs_ok: number;
  jobs_retried: number;
  jobs_failed: number;
  reconciled: number;
  documents_stored: number;
}

export interface ProcessDianJobOutcome {
  outcome: "ok" | "retried" | "failed" | "skipped";
  reconciled?: boolean;
  documentsStored?: boolean;
}

function logSafe(
  level: "warn" | "error",
  payload: Record<string, string | undefined>,
): void {
  const message = JSON.stringify(payload);
  if (level === "warn") console.warn("[dian worker]", message);
  else console.error("[dian worker]", message);
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function formatSafeReason(
  raw: string | null | undefined,
  secrets: readonly (string | null | undefined)[],
): string | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  const redacted = redactSecrets(raw, secrets)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return redacted ? truncate(redacted, 300) : null;
}

function secretList(secrets: DianSecrets | null): (string | null | undefined)[] {
  if (!secrets) return [];
  return [
    secrets.providerToken,
    secrets.providerWebhookSecret,
    secrets.softwarePin,
    secrets.certificateBase64,
    secrets.certificatePassword,
  ];
}

function buildProviderContext(
  secrets: DianSecrets,
  env: NodeJS.ProcessEnv,
): ProviderContext | null {
  if (!secrets.providerToken || !secrets.providerToken.trim()) return null;
  return {
    environment: secrets.environment,
    providerAccountRef: secrets.providerAccountRef,
    providerToken: secrets.providerToken,
    webhookSecret: secrets.providerWebhookSecret,
    softwareId: secrets.softwareId,
    softwarePin: secrets.softwarePin,
    companyUuid: env.MATIAS_COMPANY_UUID?.trim() || null,
    certificateBase64: secrets.certificateBase64,
    certificatePassword: secrets.certificatePassword,
  };
}

async function accountHasModule(
  deps: DianWorkerDeps,
  accountId: string,
): Promise<boolean> {
  try {
    const checker = deps.hasModule ?? defaultHasModule;
    return (await checker(accountId, "dian")) === true;
  } catch {
    return false;
  }
}

async function recordWorkerEvent(
  db: SupabaseClient,
  accountId: string,
  invoiceId: string,
  eventType: string,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await db.from("dian_events").insert({
      account_id: accountId,
      invoice_id: invoiceId,
      event_type: eventType,
      payload,
    });
  } catch {
    // best-effort audit
  }
}

async function loadInvoiceAccountScoped(
  db: SupabaseClient,
  accountId: string,
  invoiceId: string,
): Promise<DianInvoiceRow | null> {
  const { data, error } = await db
    .from("dian_invoices")
    .select("*")
    .eq("id", invoiceId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) {
    throw new DianError("invoice_read_failed", "Could not read invoice", {
      transient: true,
    });
  }
  return (data as DianInvoiceRow | null) ?? null;
}

async function loadInvoiceItemsForWorker(
  db: SupabaseClient,
  accountId: string,
  invoiceId: string,
): Promise<DianInvoiceItemRow[]> {
  const { data, error } = await db
    .from("dian_invoice_items")
    .select("*")
    .eq("account_id", accountId)
    .eq("invoice_id", invoiceId)
    .order("line_number", { ascending: true });
  if (error) {
    throw new DianError("invoice_read_failed", "Could not read invoice items", {
      transient: true,
    });
  }
  return (data as DianInvoiceItemRow[] | null) ?? [];
}

async function loadContactFields(
  db: SupabaseClient,
  accountId: string,
  contactId: string | null,
): Promise<{ name: string | null; email: string | null; phone: string | null }> {
  if (!contactId) return { name: null, email: null, phone: null };
  try {
    const { data } = await db
      .from("contacts")
      .select("id, name, email, phone")
      .eq("id", contactId)
      .eq("account_id", accountId)
      .maybeSingle();
    const record = (data ?? null) as Record<string, unknown> | null;
    if (!record) return { name: null, email: null, phone: null };
    return {
      name: typeof record.name === "string" ? record.name : null,
      email: typeof record.email === "string" ? record.email : null,
      phone: typeof record.phone === "string" ? record.phone : null,
    };
  } catch {
    return { name: null, email: null, phone: null };
  }
}

function issuerParty(config: DianConfigView): ProviderParty {
  return {
    legalName: config.legalName ?? "",
    tradeName: config.tradeName,
    organizationType: config.organizationType,
    documentType: config.documentTypeIssuer || "31",
    documentNumber: config.nit ?? "",
    dv: config.dv,
    taxLevelCode: config.taxLevelCode,
    taxResponsibilities: config.taxResponsibilities,
    municipalityCode: config.municipalityCode,
    municipalityName: config.municipalityName,
    departmentName: config.departmentName,
    address: config.address,
    email: config.email,
    phone: config.phone,
  };
}

function customerParty(
  profile: {
    doc_type: string;
    doc_number: string;
    dv: string | null;
    organization_type: string | null;
    tax_level_code: string | null;
    tax_responsibilities: string[];
    municipality_code: string | null;
    municipality_name: string | null;
    department_name: string | null;
    address: string | null;
    email: string | null;
    phone: string | null;
  },
  contact: { name: string | null; email: string | null; phone: string | null },
): ProviderParty {
  return {
    legalName:
      contact.name?.trim() || profile.email?.trim() || profile.doc_number,
    organizationType: profile.organization_type,
    documentType: profile.doc_type,
    documentNumber: profile.doc_number,
    dv: profile.dv,
    taxLevelCode: profile.tax_level_code,
    taxResponsibilities: profile.tax_responsibilities,
    municipalityCode: profile.municipality_code,
    municipalityName: profile.municipality_name,
    departmentName: profile.department_name,
    address: profile.address,
    email: profile.email ?? contact.email,
    phone: profile.phone ?? contact.phone,
  };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function documentKindValid(kind: "xml" | "pdf", bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return false;
  if (kind === "pdf") {
    return (
      bytes.byteLength >= 5 &&
      bytes[0] === 0x25 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x44 &&
      bytes[3] === 0x46 &&
      bytes[4] === 0x2d
    );
  }
  const head = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, Math.min(bytes.byteLength, 64 * 1024)))
    .replace(/^\uFEFF/, "")
    .trimStart();
  if (!head.startsWith("<")) return false;
  if (/<\s*!\s*(DOCTYPE|ENTITY)\b/i.test(head)) return false;
  return /\</.test(head);
}

interface FailureClassification {
  code: string;
  message: string;
  transient: boolean;
  ambiguous: boolean;
}

function classifyError(
  err: unknown,
  secrets: readonly (string | null | undefined)[],
): FailureClassification {
  const dianError = err instanceof DianError ? err : null;
  const code = dianError?.code ?? "provider_error";
  const message = sanitizeProviderError(err, secrets);
  return {
    code: truncate(code, 80),
    message: truncate(message, 500),
    transient: dianError?.transient === true,
    ambiguous: dianError?.ambiguous === true,
  };
}

async function enqueueDocumentsIfNeeded(
  db: SupabaseClient,
  invoice: DianInvoiceRow,
  now: Date,
): Promise<void> {
  if (invoice.xml_path && invoice.pdf_path) return;
  await enqueueOrResetOutboxJob(db, {
    accountId: invoice.account_id,
    invoiceId: invoice.id,
    jobType: "fetch_documents",
    dedupeKey: `docs:${invoice.id}`,
    payload: {},
    nextAttemptAt: now.toISOString(),
  });
}

async function notifySafely(
  deps: DianWorkerDeps,
  db: SupabaseClient,
  invoice: DianInvoiceRow,
  event: "accepted" | "rejected" | "failed" | "submission_uncertain",
  reason: string | null,
): Promise<void> {
  const notify = deps.notify ?? notifyDianInvoiceEvent;
  try {
    await notify(db, {
      accountId: invoice.account_id,
      invoiceId: invoice.id,
      event,
      prefix: invoice.prefix,
      number: invoice.number,
      reason,
    });
  } catch {
    // notification failure must never revert fiscal state
  }
}

async function markFailedAndNotify(
  db: SupabaseClient,
  deps: DianWorkerDeps,
  invoice: DianInvoiceRow,
  options: {
    code: string;
    message: string;
    attempts: number;
    provider?: string | null;
    providerEnvironment?: "test" | "prod" | null;
    source: "worker" | "reconcile";
    now: Date;
  },
): Promise<void> {
  const applied = await applyProviderStatus(db, invoice.account_id, invoice.id, {
    status: "failed",
    errorCode: options.code,
    errorMessage: options.message,
    attempts: options.attempts,
    nextAttemptAt: null,
    provider: options.provider as ApplyProviderStatusInput["provider"],
    providerEnvironment: options.providerEnvironment,
    source: options.source,
    now: options.now,
  });
  if (applied.changed) {
    await notifySafely(
      deps,
      db,
      invoice,
      options.code === "submission_uncertain" ? "submission_uncertain" : "failed",
      options.message,
    );
  }
}

// ------------------------------------------------------------
// Issue jobs
// ------------------------------------------------------------

async function processIssueJob(
  db: SupabaseClient,
  job: DianOutboxRow,
  deps: DianWorkerDeps,
): Promise<ProcessDianJobOutcome> {
  const env = deps.env ?? process.env;
  const now = deps.now?.() ?? new Date();
  const jobMaxAttempts = job.max_attempts ?? dianMaxAttempts(env);

  const invoice = job.invoice_id
    ? await loadInvoiceAccountScoped(db, job.account_id, job.invoice_id)
    : null;
  if (!invoice) {
    await failOutboxJob(
      db,
      job,
      { code: "invoice_not_found", transient: false, message: "Invoice not found" },
      { now, maxAttempts: jobMaxAttempts },
    );
    return { outcome: "failed" };
  }
  if (
    invoice.status === "accepted" ||
    invoice.status === "rejected" ||
    invoice.status === "cancelled" ||
    invoice.status === "submitted" ||
    invoice.status === "failed" ||
    invoice.status === "draft"
  ) {
    await completeOutboxJob(db, job, { now });
    return { outcome: "ok" };
  }

  if (!(await accountHasModule(deps, job.account_id))) {
    await markFailedAndNotify(db, deps, invoice, {
      code: "module_disabled",
      message: "DIAN module is not enabled for this account",
      attempts: invoice.attempts + 1,
      source: "worker",
      now,
    });
    await completeOutboxJob(db, job, { now });
    return { outcome: "failed" };
  }

  let config: DianConfigView | null = null;
  let secrets: DianSecrets | null = null;
  try {
    config = await getDianConfig(db, job.account_id);
    secrets = await getDianSecrets(db, job.account_id);
  } catch {
    await markFailedAndNotify(db, deps, invoice, {
      code: "config_not_ready",
      message: "Could not read DIAN configuration",
      attempts: invoice.attempts + 1,
      source: "worker",
      now,
    });
    await completeOutboxJob(db, job, { now });
    return { outcome: "failed" };
  }
  const sensitive = secretList(secrets);
  if (!config || !secrets) {
    await markFailedAndNotify(db, deps, invoice, {
      code: "config_not_ready",
      message: "DIAN configuration is missing",
      attempts: invoice.attempts + 1,
      source: "worker",
      now,
    });
    await completeOutboxJob(db, job, { now });
    return { outcome: "failed" };
  }

  const items = await loadInvoiceItemsForWorker(
    db,
    job.account_id,
    invoice.id,
  );
  const profile = invoice.contact_id
    ? await getContactProfile(db, job.account_id, invoice.contact_id)
    : null;
  let referredInvoice:
    | { status?: string; document_type?: "invoice" | "credit_note"; total_cents?: number }
    | null = null;
  if (invoice.document_type === "credit_note" && invoice.referred_invoice_id) {
    const referred = await loadInvoiceAccountScoped(
      db,
      job.account_id,
      invoice.referred_invoice_id,
    );
    if (referred) {
      referredInvoice = {
        status: referred.status,
        document_type: referred.document_type,
        total_cents: referred.total_cents,
      };
    }
  }
  const issues = validateInvoiceForIssue(
    invoice,
    invoiceRowsToLineInputs(items),
    configViewToIssueConfig(config),
    profile as ContactProfileValidationInput | null,
    now,
    { referredInvoice },
  );
  if (hasValidationErrors(issues) || !profile) {
    const first =
      issues.find((entry) => entry.code === "config_not_ready") ??
      issues.find((entry) => entry.severity === "error") ??
      issues[0];
    const code = first?.code ?? "config_not_ready";
    await markFailedAndNotify(db, deps, invoice, {
      code,
      message: `Invoice validation failed: ${code}`,
      attempts: invoice.attempts + 1,
      provider: config.provider,
      providerEnvironment: config.environment,
      source: "worker",
      now,
    });
    await completeOutboxJob(db, job, { now });
    return { outcome: "failed" };
  }

  const providerContext = buildProviderContext(secrets, env);
  if (!providerContext) {
    await markFailedAndNotify(db, deps, invoice, {
      code: "config_not_ready",
      message: "DIAN provider token is missing",
      attempts: invoice.attempts + 1,
      provider: config.provider,
      providerEnvironment: config.environment,
      source: "worker",
      now,
    });
    await completeOutboxJob(db, job, { now });
    return { outcome: "failed" };
  }

  const contact = await loadContactFields(
    db,
    job.account_id,
    invoice.contact_id,
  );
  const baseInput: IssueInvoiceInput = {
    externalId: invoice.id,
    idempotencyKey: invoice.id,
    documentType: invoice.document_type,
    issueDate: invoice.issue_date,
    currency: "COP",
    issuer: issuerParty(config),
    customer: customerParty(profile, contact),
    items: items
      .slice()
      .sort((a, b) => a.line_number - b.line_number)
      .map((item) => ({
        lineNumber: item.line_number,
        description: item.description,
        itemCode: item.item_code,
        unitCode: item.unit_code,
        quantityMicros: item.quantity_micros,
        unitPriceCents: item.unit_price_cents,
        grossCents: item.gross_cents,
        discountCents: item.discount_cents,
        taxBaseCents: item.tax_base_cents,
        taxType: item.tax_type,
        taxRateBp: item.tax_rate_bp,
        taxCents: item.tax_cents,
        lineTotalCents: item.line_total_cents,
      })),
    totals: invoiceRowToTotals(invoice),
    withholdingRates: invoice.withholding_rates,
    notes: invoice.notes,
    referred:
      invoice.document_type === "credit_note" &&
      invoice.referred_invoice_id &&
      invoice.referred_cufe
        ? {
            invoiceId: invoice.referred_invoice_id,
            cufe: invoice.referred_cufe,
            reason: invoice.credit_note_reason,
          }
        : null,
  };

  let provider: DianProvider;
  try {
    provider = (deps.providerFactory ?? resolveDianProvider)(config.provider);
  } catch (err) {
    const failure = classifyError(err, sensitive);
    await markFailedAndNotify(db, deps, invoice, {
      code: failure.code,
      message: failure.message,
      attempts: invoice.attempts + 1,
      provider: config.provider,
      providerEnvironment: config.environment,
      source: "worker",
      now,
    });
    await failOutboxJob(
      db,
      job,
      { code: failure.code, transient: false, message: failure.message },
      { now, maxAttempts: jobMaxAttempts },
    );
    return { outcome: "failed" };
  }

  let result;
  try {
    if (invoice.document_type === "credit_note") {
      if (!baseInput.referred) {
        throw new DianError(
          "credit_note_requires_accepted_invoice",
          "Credit note reference is missing",
        );
      }
      const creditInput: IssueCreditNoteInput = {
        ...baseInput,
        documentType: "credit_note",
        referred: baseInput.referred,
      };
      result = await provider.issueCreditNote(creditInput, providerContext);
    } else {
      result = await provider.issueInvoice(baseInput, providerContext);
    }
  } catch (err) {
    return handleIssueProviderError(
      db,
      deps,
      job,
      invoice,
      config,
      err,
      sensitive,
      now,
      jobMaxAttempts,
    );
  }

  try {
    if (result.status === "accepted" && !result.cufe && !invoice.cufe) {
      throw new DianError(
        "missing_cufe",
        "Provider accepted the invoice without a CUFE",
        { transient: true, ambiguous: true },
      );
    }
    const sanitizedResponse = sanitizeProviderPayload(
      result.sanitizedResponse ?? {},
      sensitive,
    );
    const providerResponse =
      sanitizedResponse &&
      typeof sanitizedResponse === "object" &&
      !Array.isArray(sanitizedResponse)
        ? (sanitizedResponse as Record<string, unknown>)
        : {};
    const rejectionReason = formatSafeReason(
      result.rejectionReason ?? null,
      sensitive,
    );
    const applied = await applyProviderStatus(
      db,
      job.account_id,
      invoice.id,
      {
        status: result.status,
        provider: config.provider,
        providerEnvironment: config.environment,
        providerDocumentId: result.providerDocumentId,
        prefix: result.prefix,
        number: result.number,
        cufe: result.cufe,
        rejectionReason,
        providerResponse,
        attempts: invoice.attempts + 1,
        source: "worker",
        now,
      },
    );
    if (applied.changed) {
      const updated = applied.invoice ?? invoice;
      if (result.status === "accepted") {
        await enqueueDocumentsIfNeeded(db, updated, now);
        await notifySafely(deps, db, updated, "accepted", null);
      } else if (result.status === "rejected") {
        await notifySafely(deps, db, updated, "rejected", rejectionReason);
      }
    }
    await completeOutboxJob(db, job, { now });
    return { outcome: "ok" };
  } catch (err) {
    const failure = classifyError(err, sensitive);
    if (failure.ambiguous) {
      return handleIssueProviderError(
        db,
        deps,
        job,
        invoice,
        config,
        err,
        sensitive,
        now,
        jobMaxAttempts,
      );
    }
    const nextStatus = await failOutboxJob(
      db,
      job,
      {
        code: failure.code,
        transient: true,
        message: failure.message,
      },
      { now, maxAttempts: jobMaxAttempts },
    );
    return { outcome: nextStatus === "pending" ? "retried" : "failed" };
  }
}

async function handleIssueProviderError(
  db: SupabaseClient,
  deps: DianWorkerDeps,
  job: DianOutboxRow,
  invoice: DianInvoiceRow,
  config: DianConfigView,
  err: unknown,
  sensitive: readonly (string | null | undefined)[],
  now: Date,
  maxAttempts: number,
): Promise<ProcessDianJobOutcome> {
  const failure = classifyError(err, sensitive);
  if (failure.ambiguous) {
    await markFailedAndNotify(db, deps, invoice, {
      code: "submission_uncertain",
      message: failure.message,
      attempts: invoice.attempts + 1,
      provider: config.provider,
      providerEnvironment: config.environment,
      source: "worker",
      now,
    });
    await enqueueOrResetOutboxJob(db, {
      accountId: job.account_id,
      invoiceId: invoice.id,
      jobType: "reconcile_uncertain",
      dedupeKey: `reconcile:${invoice.id}`,
      payload: { relaunch: false, source: "worker_uncertain" },
      nextAttemptAt: now.toISOString(),
    });
    await failOutboxJob(
      db,
      job,
      {
        code: "submission_uncertain",
        transient: false,
        message: failure.message,
      },
      { now, maxAttempts },
    );
    return { outcome: "failed" };
  }

  if (failure.transient) {
    const nextStatus = await failOutboxJob(
      db,
      job,
      { code: failure.code, transient: true, message: failure.message },
      { now, maxAttempts },
    );
    if (nextStatus === "pending") {
      const nextAttemptAt = new Date(
        now.getTime() + computeOutboxBackoffMs(job.attempts),
      ).toISOString();
      await db
        .from("dian_invoices")
        .update({
          error_code: failure.code,
          error_message: failure.message,
          attempts: invoice.attempts + 1,
          next_attempt_at: nextAttemptAt,
          provider: config.provider,
          provider_environment: config.environment,
          updated_at: now.toISOString(),
        })
        .eq("id", invoice.id)
        .eq("account_id", invoice.account_id);
      await recordWorkerEvent(
        db,
        invoice.account_id,
        invoice.id,
        "retry_scheduled",
        { code: failure.code, attempt: job.attempts },
      );
      return { outcome: "retried" };
    }
    await markFailedAndNotify(db, deps, invoice, {
      code: failure.code,
      message: failure.message,
      attempts: invoice.attempts + 1,
      provider: config.provider,
      providerEnvironment: config.environment,
      source: "worker",
      now,
    });
    return { outcome: "failed" };
  }

  await markFailedAndNotify(db, deps, invoice, {
    code: failure.code,
    message: failure.message,
    attempts: invoice.attempts + 1,
    provider: config.provider,
    providerEnvironment: config.environment,
    source: "worker",
    now,
  });
  await failOutboxJob(
    db,
    job,
    { code: failure.code, transient: false, message: failure.message },
    { now, maxAttempts },
  );
  return { outcome: "failed" };
}

// ------------------------------------------------------------
// fetch_documents
// ------------------------------------------------------------

async function processFetchDocumentsJob(
  db: SupabaseClient,
  job: DianOutboxRow,
  deps: DianWorkerDeps,
): Promise<ProcessDianJobOutcome> {
  const env = deps.env ?? process.env;
  const now = deps.now?.() ?? new Date();
  const maxAttempts = job.max_attempts ?? dianMaxAttempts(env);
  const invoice = job.invoice_id
    ? await loadInvoiceAccountScoped(db, job.account_id, job.invoice_id)
    : null;
  if (!invoice) {
    await failOutboxJob(
      db,
      job,
      { code: "invoice_not_found", transient: false, message: "Invoice not found" },
      { now, maxAttempts },
    );
    return { outcome: "failed" };
  }
  if (invoice.xml_path && invoice.pdf_path) {
    await completeOutboxJob(db, job, { now });
    return { outcome: "ok" };
  }
  if (!(await accountHasModule(deps, job.account_id))) {
    await deferOutboxJob(db, job, { now });
    return { outcome: "retried" };
  }
  let secrets: DianSecrets | null = null;
  let config: DianConfigView | null = null;
  try {
    config = await getDianConfig(db, job.account_id);
    secrets = await getDianSecrets(db, job.account_id);
  } catch {
    secrets = null;
  }
  const sensitive = secretList(secrets);
  const providerContext = secrets ? buildProviderContext(secrets, env) : null;
  if (!secrets || !providerContext || !config) {
    await recordWorkerEvent(db, job.account_id, invoice.id, "docs_failed", {
      code: "config_not_ready",
    });
    await failOutboxJob(
      db,
      job,
      { code: "config_not_ready", transient: false, message: "DIAN configuration is missing" },
      { now, maxAttempts },
    );
    return { outcome: "failed" };
  }

  try {
    const provider = (deps.providerFactory ?? resolveDianProvider)(config.provider);
    const documents = await provider.fetchDocuments(
      {
        providerDocumentId: invoice.provider_document_id ?? invoice.id,
        externalId: invoice.id,
        documentType: invoice.document_type,
      },
      providerContext,
    );
    const xml = documents.xml;
    const pdf = documents.pdf;
    if (
      xml.byteLength > XML_MAX_BYTES ||
      pdf.byteLength > PDF_MAX_BYTES
    ) {
      throw new DianError("too_large", "Provider document exceeds size limit");
    }
    if (!documentKindValid("xml", xml) || !documentKindValid("pdf", pdf)) {
      throw new DianError("invalid_documents", "Provider returned invalid documents");
    }
    const xmlSha = sha256Hex(xml);
    const pdfSha = sha256Hex(pdf);
    const storage =
      deps.storage ?? (db as unknown as DianStorageClient);
    const xmlPath = buildDocumentPath(job.account_id, invoice.id, "xml");
    const pdfPath = buildDocumentPath(job.account_id, invoice.id, "pdf");
    await uploadObject(
      storage,
      DIAN_BUCKET,
      xmlPath,
      new Uint8Array(xml),
      "application/xml",
      { maxBytes: XML_MAX_BYTES, upsert: true },
    );
    await uploadObject(
      storage,
      DIAN_BUCKET,
      pdfPath,
      new Uint8Array(pdf),
      "application/pdf",
      { maxBytes: PDF_MAX_BYTES, upsert: true },
    );
    const nowIso = now.toISOString();
    let nextCufe = invoice.cufe;
    if (!nextCufe && typeof documents.cufe === "string") {
      const candidate = documents.cufe.trim().toLowerCase();
      if (/^[0-9a-f]{96}$/.test(candidate)) nextCufe = candidate;
    }
    const patch: Record<string, unknown> = {
      xml_path: xmlPath,
      pdf_path: pdfPath,
      xml_sha256: xmlSha,
      pdf_sha256: pdfSha,
      documents_stored_at: nowIso,
      updated_at: nowIso,
    };
    if (nextCufe && nextCufe !== invoice.cufe) patch.cufe = nextCufe;
    const { error } = await db
      .from("dian_invoices")
      .update(patch)
      .eq("id", invoice.id)
      .eq("account_id", invoice.account_id);
    if (error) {
      throw new DianError("invoice_update_failed", "Could not store document paths", {
        transient: true,
      });
    }
    await recordWorkerEvent(db, job.account_id, invoice.id, "docs_stored", {
      xml_sha256: xmlSha,
      pdf_sha256: pdfSha,
      xml_bytes: xml.byteLength,
      pdf_bytes: pdf.byteLength,
    });
    await completeOutboxJob(db, job, { now });
    return { outcome: "ok", documentsStored: true };
  } catch (err) {
    const failure = classifyError(err, sensitive);
    await recordWorkerEvent(db, job.account_id, invoice.id, "docs_failed", {
      code: failure.code,
    });
    const next = await failOutboxJob(
      db,
      job,
      { code: failure.code, transient: failure.transient, message: failure.message },
      { now, maxAttempts },
    );
    return { outcome: next === "pending" ? "retried" : "failed" };
  }
}

// ------------------------------------------------------------
// refresh_status
// ------------------------------------------------------------

async function processRefreshStatusJob(
  db: SupabaseClient,
  job: DianOutboxRow,
  deps: DianWorkerDeps,
): Promise<ProcessDianJobOutcome> {
  const env = deps.env ?? process.env;
  const now = deps.now?.() ?? new Date();
  const maxAttempts = job.max_attempts ?? dianMaxAttempts(env);
  const invoice = job.invoice_id
    ? await loadInvoiceAccountScoped(db, job.account_id, job.invoice_id)
    : null;
  if (!invoice) {
    await failOutboxJob(
      db,
      job,
      { code: "invoice_not_found", transient: false, message: "Invoice not found" },
      { now, maxAttempts },
    );
    return { outcome: "failed" };
  }
  if (
    invoice.status !== "queued" &&
    invoice.status !== "submitted" &&
    !(invoice.status === "failed" && invoice.error_code === "submission_uncertain")
  ) {
    await completeOutboxJob(db, job, { now });
    return { outcome: "ok" };
  }
  if (!(await accountHasModule(deps, job.account_id))) {
    await deferOutboxJob(db, job, { now });
    return { outcome: "retried" };
  }
  let secrets: DianSecrets | null = null;
  let config: DianConfigView | null = null;
  try {
    config = await getDianConfig(db, job.account_id);
    secrets = await getDianSecrets(db, job.account_id);
  } catch {
    secrets = null;
  }
  const sensitive = secretList(secrets);
  const providerContext = secrets ? buildProviderContext(secrets, env) : null;
  if (!secrets || !providerContext || !config) {
    await failOutboxJob(
      db,
      job,
      { code: "config_not_ready", transient: false, message: "DIAN configuration is missing" },
      { now, maxAttempts },
    );
    return { outcome: "failed" };
  }
  try {
    const provider = (deps.providerFactory ?? resolveDianProvider)(config.provider);
    const status = await provider.getInvoiceStatus(
      {
        providerDocumentId: invoice.provider_document_id,
        externalId: invoice.id,
      },
      providerContext,
    );
    if (status.status === "not_found") {
      await completeOutboxJob(db, job, { now });
      return { outcome: "ok" };
    }
    const sanitized = sanitizeProviderPayload(
      status.sanitizedResponse ?? {},
      sensitive,
    );
    const providerResponse =
      sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)
        ? (sanitized as Record<string, unknown>)
        : {};
    const rejectionReason = formatSafeReason(status.rejectionReason ?? null, sensitive);
    const applied = await applyProviderStatus(db, job.account_id, invoice.id, {
      status: status.status,
      provider: config.provider,
      providerEnvironment: config.environment,
      providerDocumentId: status.providerDocumentId,
      prefix: status.prefix,
      number: status.number,
      cufe: status.cufe,
      rejectionReason,
      providerResponse,
      source: "reconcile",
      now,
    });
    if (applied.changed) {
      const updated = applied.invoice ?? invoice;
      if (status.status === "accepted") {
        await enqueueDocumentsIfNeeded(db, updated, now);
        await notifySafely(deps, db, updated, "accepted", null);
      } else if (status.status === "rejected") {
        await notifySafely(deps, db, updated, "rejected", rejectionReason);
      }
    }
    await completeOutboxJob(db, job, { now });
    return { outcome: "ok", reconciled: applied.changed };
  } catch (err) {
    const failure = classifyError(err, sensitive);
    const next = await failOutboxJob(
      db,
      job,
      { code: failure.code, transient: failure.transient, message: failure.message },
      { now, maxAttempts },
    );
    return { outcome: next === "pending" ? "retried" : "failed" };
  }
}

// ------------------------------------------------------------
// reconcile_uncertain
// ------------------------------------------------------------

async function processReconcileJob(
  db: SupabaseClient,
  job: DianOutboxRow,
  deps: DianWorkerDeps,
): Promise<ProcessDianJobOutcome> {
  const env = deps.env ?? process.env;
  const now = deps.now?.() ?? new Date();
  const nowIso = now.toISOString();
  const maxAttempts = job.max_attempts ?? dianMaxAttempts(env);
  const invoice = job.invoice_id
    ? await loadInvoiceAccountScoped(db, job.account_id, job.invoice_id)
    : null;
  if (!invoice) {
    await failOutboxJob(
      db,
      job,
      { code: "invoice_not_found", transient: false, message: "Invoice not found" },
      { now, maxAttempts },
    );
    return { outcome: "failed" };
  }
  if (
    invoice.status === "accepted" ||
    invoice.status === "rejected" ||
    invoice.status === "cancelled" ||
    invoice.status === "draft"
  ) {
    await completeOutboxJob(db, job, { now });
    return { outcome: "ok" };
  }
  if (!(await accountHasModule(deps, job.account_id))) {
    await deferOutboxJob(db, job, { now });
    return { outcome: "retried" };
  }
  let secrets: DianSecrets | null = null;
  let config: DianConfigView | null = null;
  try {
    config = await getDianConfig(db, job.account_id);
    secrets = await getDianSecrets(db, job.account_id);
  } catch {
    secrets = null;
  }
  const sensitive = secretList(secrets);
  const providerContext = secrets ? buildProviderContext(secrets, env) : null;
  if (!secrets || !providerContext || !config) {
    await failOutboxJob(
      db,
      job,
      { code: "config_not_ready", transient: false, message: "DIAN configuration is missing" },
      { now, maxAttempts },
    );
    return { outcome: "failed" };
  }

  try {
    const provider = (deps.providerFactory ?? resolveDianProvider)(config.provider);
    const status = await provider.getInvoiceStatus(
      {
        providerDocumentId: invoice.provider_document_id,
        externalId: invoice.id,
      },
      providerContext,
    );
    if (status.status === "not_found") {
      const relaunch = job.payload?.relaunch === true;
      if (relaunch) {
        const jobType =
          invoice.document_type === "credit_note"
            ? "issue_credit_note"
            : "issue_invoice";
        await enqueueOrResetOutboxJob(db, {
          accountId: job.account_id,
          invoiceId: invoice.id,
          jobType,
          dedupeKey: `issue:${invoice.id}`,
          payload: { relaunch_from_reconcile: true },
          nextAttemptAt: nowIso,
        });
        const { error } = await db
          .from("dian_invoices")
          .update({
            status: "queued",
            error_code: null,
            error_message: null,
            next_attempt_at: null,
            updated_at: nowIso,
          })
          .eq("id", invoice.id)
          .eq("account_id", invoice.account_id);
        if (error) {
          throw new DianError("invoice_update_failed", "Could not relaunch invoice", {
            transient: true,
          });
        }
        await recordWorkerEvent(
          db,
          job.account_id,
          invoice.id,
          "retry_requested",
          { mode: "reconcile_relaunch" },
        );
      } else {
        await recordWorkerEvent(
          db,
          job.account_id,
          invoice.id,
          "reconcile_not_found",
          { source: typeof job.payload?.source === "string" ? job.payload.source : "cron" },
        );
      }
      await completeOutboxJob(db, job, { now });
      return { outcome: "ok", reconciled: true };
    }

    const sanitized = sanitizeProviderPayload(
      status.sanitizedResponse ?? {},
      sensitive,
    );
    const providerResponse =
      sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)
        ? (sanitized as Record<string, unknown>)
        : {};
    const rejectionReason = formatSafeReason(status.rejectionReason ?? null, sensitive);
    const applied = await applyProviderStatus(db, job.account_id, invoice.id, {
      status: status.status,
      provider: config.provider,
      providerEnvironment: config.environment,
      providerDocumentId: status.providerDocumentId,
      prefix: status.prefix,
      number: status.number,
      cufe: status.cufe,
      rejectionReason,
      providerResponse,
      source: "reconcile",
      now,
    });
    if (applied.changed) {
      const updated = applied.invoice ?? invoice;
      if (status.status === "accepted") {
        await enqueueDocumentsIfNeeded(db, updated, now);
        await notifySafely(deps, db, updated, "accepted", null);
      } else if (status.status === "rejected") {
        await notifySafely(deps, db, updated, "rejected", rejectionReason);
      }
    }
    await completeOutboxJob(db, job, { now });
    return { outcome: "ok", reconciled: applied.changed };
  } catch (err) {
    const failure = classifyError(err, sensitive);
    const next = await failOutboxJob(
      db,
      job,
      { code: failure.code, transient: failure.transient, message: failure.message },
      { now, maxAttempts },
    );
    return { outcome: next === "pending" ? "retried" : "failed" };
  }
}

// ------------------------------------------------------------
// Public entry points
// ------------------------------------------------------------

export async function processDianJob(
  db: SupabaseClient,
  job: DianOutboxRow,
  deps: DianWorkerDeps = {},
): Promise<ProcessDianJobOutcome> {
  const env = deps.env ?? process.env;
  const now = deps.now?.() ?? new Date();
  const enabled = await dianGloballyEnabled(
    { accountId: job.account_id },
    deps.isEnabled ? { isEnabled: deps.isEnabled } : {},
  );
  if (!enabled) {
    await deferOutboxJob(db, job, { now });
    return { outcome: "skipped" };
  }
  switch (job.job_type) {
    case "issue_invoice":
    case "issue_credit_note":
      return processIssueJob(db, job, deps);
    case "fetch_documents":
      return processFetchDocumentsJob(db, job, deps);
    case "refresh_status":
      return processRefreshStatusJob(db, job, deps);
    case "reconcile_uncertain":
      return processReconcileJob(db, job, deps);
    case "send_whatsapp":
    case "send_email":
      return processDeliveryJob(db, job, deps);
    default: {
      const maxAttempts = job.max_attempts ?? dianMaxAttempts(env);
      await failOutboxJob(
        db,
        job,
        {
          code: "delivery_unavailable",
          transient: false,
          message: "Unsupported outbox job type",
        },
        { now, maxAttempts },
      );
      return { outcome: "failed" };
    }
  }
}

export async function drainDianOutbox(
  options: DrainDianOutboxOptions,
): Promise<DrainDianOutboxResult> {
  const env = options.env ?? process.env;
  const result: DrainDianOutboxResult = {
    processed: 0,
    jobs_ok: 0,
    jobs_retried: 0,
    jobs_failed: 0,
    reconciled: 0,
    documents_stored: 0,
  };
  const globallyEnabled = await dianGloballyEnabled(
    {},
    options.isEnabled ? { isEnabled: options.isEnabled } : {},
  );
  if (!globallyEnabled) return result;
  const workerId = options.workerId ?? `worker-${randomUUID()}`;
  const batchSize = options.batchSize ?? dianBatchSize(env);
  const leaseSeconds = options.leaseSeconds ?? dianLeaseSeconds(env);
  const maxAttempts = options.maxAttempts ?? dianMaxAttempts(env);

  for (let i = 0; i < batchSize; i += 1) {
    let job: DianOutboxRow | null;
    try {
      job = await claimNextOutboxJob(options.db, workerId, leaseSeconds);
    } catch {
      logSafe("warn", { code: "claim_failed" });
      break;
    }
    if (!job) break;
    result.processed += 1;
    try {
      const outcome = await processDianJob(options.db, job, {
        ...options,
        env,
      });
      if (outcome.outcome === "ok") result.jobs_ok += 1;
      else if (outcome.outcome === "retried") result.jobs_retried += 1;
      else if (outcome.outcome === "failed") result.jobs_failed += 1;
      if (outcome.reconciled) result.reconciled += 1;
      if (outcome.documentsStored) result.documents_stored += 1;
    } catch (err) {
      const dianError = err instanceof DianError ? err : null;
      const code = dianError?.code ?? "unexpected_error";
      const transient = dianError?.transient === true;
      try {
        const next = await failOutboxJob(
          options.db,
          job,
          { code, transient, message: code },
          { now: options.now?.(), maxAttempts },
        );
        if (next === "pending") result.jobs_retried += 1;
        else result.jobs_failed += 1;
      } catch {
        result.jobs_failed += 1;
      }
      logSafe("warn", {
        jobId: job.id,
        accountId: job.account_id,
        jobType: job.job_type,
        code,
      });
    }
  }
  return result;
}

export const runDianOutboxBatch = drainDianOutbox;

export type { DianWorkerDeps as DianWorkerOptions };
