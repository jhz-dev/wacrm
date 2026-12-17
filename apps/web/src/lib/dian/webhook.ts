// ============================================================
// dian/webhook.ts — provider webhook verification + event inbox.
//
// Security flow:
//   1. read capped raw bytes (1 MiB) — NEVER trust parsed fields yet
//   2. parse envelope only to locate provider_account_ref (untrusted)
//   3. global lookup of dian_configs by subaccount ref; unknown -> 200
//      generic no-op
//   4. load that account's encrypted webhook secret; missing/decrypt
//      failure -> 401 generic fail-closed
//   5. adapter verifies HMAC-SHA256 over the raw bytes (timing-safe);
//      invalid -> identical 401 generic body
//   6. insert deduped sanitized dian_events row ON CONFLICT DO NOTHING
//   7. return fast 200 + process applyProviderStatus/notify/docs after()
// ============================================================

import { createHash } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";

import { decryptSecret, redactSecrets, sanitizeProviderPayload } from "./credentials";
import { applyProviderStatus } from "./invoices";
import { BODY_MAX_BYTES } from "./limits";
import { notifyDianInvoiceEvent, type DianNotificationInput } from "./notifications";
import { enqueueOrResetOutboxJob } from "./outbox";
import { resolveDianProvider } from "./provider";
import type {
  DianProvider,
  ProviderDocumentStatus,
} from "./provider/types";
import type {
  DianConfigStatus,
  DianEnvironment,
  DianInvoiceRow,
  DianProviderName,
} from "./types";

type ProviderWebhookStatus = ProviderDocumentStatus;

export interface DianWebhookDeps {
  db?: SupabaseClient;
  env?: NodeJS.ProcessEnv;
  providerFactory?: (providerName: string) => DianProvider;
  now?: () => Date;
  notify?: typeof notifyDianInvoiceEvent;
}

export interface DianWebhookResult {
  status: number;
  body: Record<string, unknown>;
  process?: () => Promise<void>;
}

interface ConfigLookupRow {
  account_id: string;
  provider: DianProviderName;
  environment: DianEnvironment;
  status: DianConfigStatus;
  provider_webhook_secret_enc: string | null;
}

interface ParsedWebhookData {
  eventId: string;
  eventType: string;
  status: ProviderWebhookStatus | null;
  providerDocumentId: string | null;
  externalId: string | null;
  cufe: string | null;
  rejectionReason: string | null;
  sanitizedPayload: unknown;
}

const GENERIC_UNAUTHORIZED: Record<string, unknown> = {
  error: "Invalid signature",
};

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function readCappedBytes(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function extractAccountRef(body: Record<string, unknown>): string | null {
  const nested = asRecord(body.data);
  const sources = nested ? [body, nested] : [body];
  const keys = [
    "provider_account_ref",
    "providerAccountRef",
    "client_uuid",
    "company_uuid",
    "subaccount",
    "routing_key",
    "routingKey",
  ];
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key];
      if (typeof value === "string" && value.trim().length > 0 && value.length <= 200) {
        return value.trim();
      }
    }
  }
  return null;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function safeReason(
  raw: string | null | undefined,
  secrets: readonly (string | null | undefined)[],
): string | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  const cleaned = redactSecrets(raw, secrets)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned ? truncate(cleaned, 300) : null;
}

function normalizeCufe(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  return /^[0-9a-f]{96}$/.test(value) ? value : null;
}

async function findConfigByRef(
  db: SupabaseClient,
  ref: string,
): Promise<ConfigLookupRow | null> {
  const { data, error } = await db
    .from("dian_configs")
    .select(
      "account_id, provider, environment, status, provider_webhook_secret_enc",
    )
    .eq("provider_account_ref", ref)
    .limit(1);
  if (error) {
    throw new Error("config_lookup_failed");
  }
  const rows = Array.isArray(data) ? data : data ? [data] : [];
  const first = rows[0];
  return first ? (first as ConfigLookupRow) : null;
}

async function resolveWebhookInvoice(
  db: SupabaseClient,
  accountId: string,
  externalId: string | null,
  providerDocumentId: string | null,
): Promise<DianInvoiceRow | null> {
  if (externalId && isUuid(externalId)) {
    const { data, error } = await db
      .from("dian_invoices")
      .select("*")
      .eq("id", externalId)
      .eq("account_id", accountId)
      .maybeSingle();
    if (!error && data) return data as DianInvoiceRow;
  }
  if (providerDocumentId) {
    const { data, error } = await db
      .from("dian_invoices")
      .select("*")
      .eq("provider_document_id", providerDocumentId)
      .eq("account_id", accountId)
      .maybeSingle();
    if (!error && data) return data as DianInvoiceRow;
  }
  return null;
}

async function processStoredEvent(
  db: SupabaseClient,
  deps: DianWebhookDeps,
  params: {
    accountId: string;
    providerName: DianProviderName;
    environment: DianEnvironment;
    invoiceId: string | null;
    parsed: ParsedWebhookData;
    eventSecret: string;
    now: () => Date;
  },
): Promise<void> {
  const { accountId, providerName, environment, invoiceId, parsed } = params;
  const now = params.now();
  const nowIso = now.toISOString();
  try {
    if (invoiceId && parsed.status) {
      const invoice = await resolveWebhookInvoice(
        db,
        accountId,
        invoiceId,
        null,
      );
      if (invoice) {
        const sanitizedResponse = sanitizeProviderPayload(
          parsed.sanitizedPayload ?? {},
          [params.eventSecret],
        );
        const providerResponse =
          sanitizedResponse &&
          typeof sanitizedResponse === "object" &&
          !Array.isArray(sanitizedResponse)
            ? (sanitizedResponse as Record<string, unknown>)
            : {};
        const applied = await applyProviderStatus(db, accountId, invoice.id, {
          status: parsed.status,
          provider: providerName,
          providerEnvironment: environment,
          providerDocumentId: parsed.providerDocumentId,
          cufe: parsed.cufe,
          rejectionReason: parsed.rejectionReason,
          providerResponse,
          source: "webhook",
          now,
        });
        if (applied.changed) {
          const updated = applied.invoice ?? invoice;
          const notify = deps.notify ?? notifyDianInvoiceEvent;
          if (parsed.status === "accepted") {
            if (!(updated.xml_path && updated.pdf_path)) {
              await enqueueOrResetOutboxJob(db, {
                accountId,
                invoiceId: updated.id,
                jobType: "fetch_documents",
                dedupeKey: `docs:${updated.id}`,
                payload: {},
                nextAttemptAt: nowIso,
              });
            }
            await notify(db, {
              accountId,
              invoiceId: updated.id,
              event: "accepted",
              prefix: updated.prefix,
              number: updated.number,
            } satisfies DianNotificationInput);
          } else if (parsed.status === "rejected") {
            await notify(db, {
              accountId,
              invoiceId: updated.id,
              event: "rejected",
              prefix: updated.prefix,
              number: updated.number,
              reason: parsed.rejectionReason,
            } satisfies DianNotificationInput);
          }
        }
      }
    }
    const { error } = await db
      .from("dian_events")
      .update({ processed_at: nowIso, processing_error: null })
      .eq("account_id", accountId)
      .eq("provider_event_id", parsed.eventId);
    if (error) {
      throw new Error("event_mark_failed");
    }
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code)
        : err instanceof Error
          ? err.name
          : "processing_error";
    console.error(
      "[dian webhook] processing failed:",
      JSON.stringify({ accountId, invoiceId, code }),
    );
    try {
      await db
        .from("dian_events")
        .update({ processing_error: truncate(code, 300) })
        .eq("account_id", accountId)
        .eq("provider_event_id", parsed.eventId);
    } catch {
      // leave unprocessed for the reconcile cron
    }
  }
}

export async function handleDianWebhook(
  request: Request,
  deps: DianWebhookDeps = {},
): Promise<DianWebhookResult> {
  const db = deps.db ?? supabaseAdmin();
  const rawBytes = await readCappedBytes(request, BODY_MAX_BYTES);
  if (rawBytes === null) {
    return { status: 413, body: { error: "Payload too large" } };
  }
  let envelope: Record<string, unknown> | null = null;
  try {
    const text = new TextDecoder().decode(rawBytes);
    const parsed: unknown = JSON.parse(text);
    envelope = asRecord(parsed);
  } catch {
    envelope = null;
  }
  if (!envelope) {
    return { status: 400, body: { error: "Invalid payload" } };
  }
  const accountRef = extractAccountRef(envelope);
  if (!accountRef) {
    return { status: 200, body: { received: true } };
  }

  let configRow: ConfigLookupRow | null = null;
  try {
    configRow = await findConfigByRef(db, accountRef);
  } catch {
    console.error("[dian webhook] config lookup failed");
    return { status: 500, body: { error: "internal error" } };
  }
  if (!configRow) {
    return { status: 200, body: { received: true } };
  }
  if (!configRow.provider_webhook_secret_enc) {
    console.warn(
      "[dian webhook] missing webhook secret",
      JSON.stringify({ accountId: configRow.account_id, code: "webhook_secret_missing" }),
    );
    return { status: 401, body: { ...GENERIC_UNAUTHORIZED } };
  }

  let secret: string;
  try {
    secret = decryptSecret(configRow.provider_webhook_secret_enc);
  } catch {
    console.warn(
      "[dian webhook] webhook secret decrypt failed",
      JSON.stringify({ accountId: configRow.account_id, code: "webhook_secret_invalid" }),
    );
    return { status: 401, body: { ...GENERIC_UNAUTHORIZED } };
  }

  let parsedWebhook;
  try {
    const provider = (deps.providerFactory ?? resolveDianProvider)(
      configRow.provider,
    );
    parsedWebhook = await provider.parseWebhook({
      rawBody: rawBytes,
      headers: request.headers,
      secret,
    });
  } catch {
    console.warn(
      "[dian webhook] signature verification failed to run",
      JSON.stringify({ accountId: configRow.account_id, code: "webhook_parse_error" }),
    );
    return { status: 401, body: { ...GENERIC_UNAUTHORIZED } };
  }
  if (!parsedWebhook.valid) {
    return { status: 401, body: { ...GENERIC_UNAUTHORIZED } };
  }

  const eventId =
    typeof parsedWebhook.eventId === "string" &&
    parsedWebhook.eventId.trim().length > 0
      ? truncate(parsedWebhook.eventId.trim(), 160)
      : `evt_${sha256Hex(rawBytes).slice(0, 64)}`;
  const eventTypeRaw =
    typeof parsedWebhook.eventType === "string" &&
    parsedWebhook.eventType.trim().length > 0
      ? parsedWebhook.eventType.trim()
      : "provider_event";
  const eventType = truncate(eventTypeRaw, 80);
  const status: ProviderWebhookStatus | null =
    parsedWebhook.status === "submitted" ||
    parsedWebhook.status === "accepted" ||
    parsedWebhook.status === "rejected"
      ? parsedWebhook.status
      : null;
  const providerDocumentId =
    typeof parsedWebhook.providerDocumentId === "string" &&
    parsedWebhook.providerDocumentId.trim().length > 0
      ? truncate(parsedWebhook.providerDocumentId.trim(), 120)
      : null;
  const externalId =
    typeof parsedWebhook.externalId === "string" &&
    parsedWebhook.externalId.trim().length > 0
      ? truncate(parsedWebhook.externalId.trim(), 120)
      : null;
  const cufe = normalizeCufe(parsedWebhook.cufe);
  const rejectionReason = safeReason(parsedWebhook.rejectionReason, [secret]);
  const sanitizedPayload = sanitizeProviderPayload(
    parsedWebhook.sanitizedPayload ?? {},
    [secret],
  );

  const invoice = await resolveWebhookInvoice(
    db,
    configRow.account_id,
    externalId,
    providerDocumentId,
  );
  const invoiceId = invoice?.id ?? null;
  const parsedData: ParsedWebhookData = {
    eventId,
    eventType,
    status,
    providerDocumentId,
    externalId,
    cufe,
    rejectionReason,
    sanitizedPayload,
  };

  // Dedupe pre-check + unique index fallback handle replays idempotently.
  const existing = await db
    .from("dian_events")
    .select("id")
    .eq("account_id", configRow.account_id)
    .eq("provider_event_id", eventId)
    .maybeSingle();
  if (!existing.error && existing.data) {
    return { status: 200, body: { received: true } };
  }

  const payload: Record<string, unknown> = {
    event_type: eventType,
    status,
    provider_document_id: providerDocumentId,
    external_id: externalId,
    cufe,
    rejection_reason: rejectionReason,
    provider_payload: sanitizedPayload,
  };
  const insert = await db
    .from("dian_events")
    .insert({
      account_id: configRow.account_id,
      invoice_id: invoiceId,
      event_type: eventType,
      provider_event_id: eventId,
      payload,
      signature_verified: true,
      processed_at: null,
      processing_error: null,
    })
    .select("id")
    .maybeSingle();
  if (insert.error) {
    const code =
      insert.error && typeof insert.error === "object" && "code" in insert.error
        ? String((insert.error as { code?: unknown }).code)
        : "";
    if (code === "23505") {
      return { status: 200, body: { received: true } };
    }
    throw new Error("event_insert_failed");
  }

  const now = deps.now ?? (() => new Date());
  return {
    status: 200,
    body: { received: true },
    process: async () => {
      await processStoredEvent(db, deps, {
        accountId: configRow.account_id,
        providerName: configRow.provider,
        environment: configRow.environment,
        invoiceId,
        parsed: parsedData,
        eventSecret: secret,
        now,
      });
    },
  };
}
