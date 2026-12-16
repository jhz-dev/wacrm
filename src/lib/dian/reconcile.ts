// ============================================================
// dian/reconcile.ts — cron reconciliation helpers.
//
// Covers failures of the webhook/worker paths without ever calling the
// provider synchronously: processes signed provider events left
// unprocessed, requeues queued/failed-uncertain invoices with no active
// outbox job, and schedules bounded refresh_status polls for old
// submitted invoices. Only ids/codes are logged.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { isUuid } from "@/lib/api/v1/pagination";

import { applyProviderStatus } from "./invoices";
import { PENDING_DOCS_POLL_MIN } from "./limits";
import { notifyDianInvoiceEvent } from "./notifications";
import { enqueueOrResetOutboxJob } from "./outbox";
import {
  DianError,
  type DianEventRow,
  type DianInvoiceRow,
} from "./types";

export interface ReconcileDeps {
  now?: () => Date;
}

export interface ReconcileResult {
  reconciled: number;
  events_processed: number;
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function payloadString(
  payload: Record<string, unknown> | null | undefined,
  key: string,
): string | null {
  if (!payload) return null;
  const value = payload[key];
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  return null;
}

async function resolveEventInvoice(
  db: SupabaseClient,
  event: DianEventRow,
): Promise<DianInvoiceRow | null> {
  if (event.invoice_id) {
    const { data } = await db
      .from("dian_invoices")
      .select("*")
      .eq("id", event.invoice_id)
      .eq("account_id", event.account_id)
      .maybeSingle();
    if (data) return data as DianInvoiceRow;
  }
  const externalId = payloadString(event.payload, "external_id");
  if (externalId && isUuid(externalId)) {
    const { data } = await db
      .from("dian_invoices")
      .select("*")
      .eq("id", externalId)
      .eq("account_id", event.account_id)
      .maybeSingle();
    if (data) return data as DianInvoiceRow;
  }
  const providerDocumentId = payloadString(
    event.payload,
    "provider_document_id",
  );
  if (providerDocumentId) {
    const { data } = await db
      .from("dian_invoices")
      .select("*")
      .eq("provider_document_id", providerDocumentId)
      .eq("account_id", event.account_id)
      .maybeSingle();
    if (data) return data as DianInvoiceRow;
  }
  return null;
}

export async function processPendingDianEvents(
  db: SupabaseClient,
  options: ReconcileDeps & { limit?: number; notify?: typeof notifyDianInvoiceEvent } = {},
): Promise<{ events_processed: number }> {
  const now = options.now?.() ?? new Date();
  const nowIso = now.toISOString();
  const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
  const { data, error } = await db
    .from("dian_events")
    .select("*")
    .is("processed_at", null)
    .order("created_at", { ascending: true })
    .limit(limit);
  if (error) {
    throw new DianError("events_read_failed", "Could not read pending events", {
      transient: true,
    });
  }
  const rows = ((data as DianEventRow[] | null) ?? []).filter(
    (row) => typeof row.provider_event_id === "string" && row.provider_event_id.length > 0,
  );
  let processed = 0;
  const notify = options.notify ?? notifyDianInvoiceEvent;

  for (const event of rows) {
    try {
      const invoice = await resolveEventInvoice(db, event);
      const statusRaw = payloadString(event.payload, "status");
      const status =
        statusRaw === "submitted" ||
        statusRaw === "accepted" ||
        statusRaw === "rejected"
          ? statusRaw
          : null;
      if (invoice && status) {
        const applied = await applyProviderStatus(
          db,
          event.account_id,
          invoice.id,
          {
            status,
            provider: invoice.provider,
            providerEnvironment: invoice.provider_environment,
            providerDocumentId: payloadString(
              event.payload,
              "provider_document_id",
            ),
            cufe: payloadString(event.payload, "cufe"),
            rejectionReason: payloadString(event.payload, "rejection_reason"),
            source: "reconcile",
            now,
          },
        );
        if (applied.changed) {
          const updated = applied.invoice ?? invoice;
          if (status === "accepted") {
            if (!(updated.xml_path && updated.pdf_path)) {
              await enqueueOrResetOutboxJob(db, {
                accountId: event.account_id,
                invoiceId: updated.id,
                jobType: "fetch_documents",
                dedupeKey: `docs:${updated.id}`,
                payload: {},
                nextAttemptAt: nowIso,
              });
            }
            await notify(db, {
              accountId: event.account_id,
              invoiceId: updated.id,
              event: "accepted",
              prefix: updated.prefix,
              number: updated.number,
            });
          } else if (status === "rejected") {
            await notify(db, {
              accountId: event.account_id,
              invoiceId: updated.id,
              event: "rejected",
              prefix: updated.prefix,
              number: updated.number,
              reason: payloadString(event.payload, "rejection_reason"),
            });
          }
        }
      }
      const { error: updateError } = await db
        .from("dian_events")
        .update({ processed_at: nowIso, processing_error: null })
        .eq("id", event.id)
        .eq("account_id", event.account_id);
      if (updateError) {
        throw new DianError("event_update_failed", "Could not mark event processed", {
          transient: true,
        });
      }
      processed += 1;
    } catch (err) {
      const code =
        err instanceof DianError ? err.code : err instanceof Error ? err.name : "error";
      try {
        await db
          .from("dian_events")
          .update({ processing_error: truncate(code, 300) })
          .eq("id", event.id)
          .eq("account_id", event.account_id);
      } catch {
        // best effort; event stays unprocessed for next run
      }
    }
  }
  return { events_processed: processed };
}

async function hasActiveJob(
  db: SupabaseClient,
  accountId: string,
  invoiceId: string,
  jobType?: string,
): Promise<boolean> {
  let query = db
    .from("dian_outbox")
    .select("id")
    .eq("account_id", accountId)
    .eq("invoice_id", invoiceId)
    .in("status", ["pending", "processing"]);
  if (jobType) query = query.eq("job_type", jobType);
  const { data, error } = await query.limit(1);
  if (error) throw new DianError("outbox_read_failed", "Could not read outbox", {
    transient: true,
  });
  return Array.isArray(data) && data.length > 0;
}

async function hasActiveJobAnyType(
  db: SupabaseClient,
  accountId: string,
  invoiceId: string,
): Promise<boolean> {
  return hasActiveJob(db, accountId, invoiceId);
}

export async function reconcileDianOutbox(
  db: SupabaseClient,
  options: ReconcileDeps & { notify?: typeof notifyDianInvoiceEvent } = {},
): Promise<ReconcileResult> {
  const now = options.now?.() ?? new Date();
  const nowIso = now.toISOString();
  let reconciled = 0;
  let eventsProcessed = 0;

  try {
    const events = await processPendingDianEvents(db, {
      now: () => now,
      notify: options.notify,
    });
    eventsProcessed = events.events_processed;
  } catch (err) {
    console.error(
      "[dian reconcile] events failed:",
      JSON.stringify({
        code: err instanceof DianError ? err.code : "unknown",
      }),
    );
  }

  // 1) Queued invoices without an active outbox job.
  try {
    const { data } = await db
      .from("dian_invoices")
      .select("*")
      .eq("status", "queued")
      .order("updated_at", { ascending: true })
      .limit(50);
    const rows = (data as DianInvoiceRow[] | null) ?? [];
    for (const invoice of rows) {
      try {
        if (
          await hasActiveJobAnyType(
            db,
            invoice.account_id,
            invoice.id,
          )
        ) {
          continue;
        }
        await enqueueOrResetOutboxJob(db, {
          accountId: invoice.account_id,
          invoiceId: invoice.id,
          jobType:
            invoice.document_type === "credit_note"
              ? "issue_credit_note"
              : "issue_invoice",
          dedupeKey: `issue:${invoice.id}`,
          payload: { source: "reconcile_cron" },
          nextAttemptAt: nowIso,
        });
        reconciled += 1;
      } catch (err) {
        console.error(
          "[dian reconcile] queued invoice failed:",
          JSON.stringify({
            invoiceId: invoice.id,
            code: err instanceof DianError ? err.code : "unknown",
          }),
        );
      }
    }
  } catch {
    console.error("[dian reconcile] queued scan failed");
  }

  // 2) submission_uncertain invoices without an active reconcile job.
  try {
    const { data } = await db
      .from("dian_invoices")
      .select("*")
      .eq("status", "failed")
      .eq("error_code", "submission_uncertain")
      .order("updated_at", { ascending: true })
      .limit(50);
    const rows = (data as DianInvoiceRow[] | null) ?? [];
    for (const invoice of rows) {
      try {
        if (
          await hasActiveJob(
            db,
            invoice.account_id,
            invoice.id,
            "reconcile_uncertain",
          )
        ) {
          continue;
        }
        await enqueueOrResetOutboxJob(db, {
          accountId: invoice.account_id,
          invoiceId: invoice.id,
          jobType: "reconcile_uncertain",
          dedupeKey: `reconcile:${invoice.id}`,
          payload: { relaunch: false, source: "reconcile_cron" },
          nextAttemptAt: nowIso,
        });
        reconciled += 1;
      } catch (err) {
        console.error(
          "[dian reconcile] uncertain invoice failed:",
          JSON.stringify({
            invoiceId: invoice.id,
            code: err instanceof DianError ? err.code : "unknown",
          }),
        );
      }
    }
  } catch {
    console.error("[dian reconcile] uncertain scan failed");
  }

  // 3) Bounded refresh polls for older submitted invoices.
  try {
    const cutoff = new Date(
      now.getTime() - PENDING_DOCS_POLL_MIN * 60_000,
    ).toISOString();
    const slot = Math.floor(now.getTime() / (PENDING_DOCS_POLL_MIN * 60_000));
    const { data } = await db
      .from("dian_invoices")
      .select("*")
      .eq("status", "submitted")
      .order("updated_at", { ascending: true })
      .limit(50);
    const rows = (data as DianInvoiceRow[] | null) ?? [];
    for (const invoice of rows) {
      try {
        if (invoice.updated_at > cutoff) continue;
        if (
          await hasActiveJob(
            db,
            invoice.account_id,
            invoice.id,
            "refresh_status",
          )
        ) {
          continue;
        }
        await enqueueOrResetOutboxJob(db, {
          accountId: invoice.account_id,
          invoiceId: invoice.id,
          jobType: "refresh_status",
          dedupeKey: `refresh:${invoice.id}:${slot}`,
          payload: {},
          nextAttemptAt: nowIso,
        });
        reconciled += 1;
      } catch (err) {
        console.error(
          "[dian reconcile] refresh invoice failed:",
          JSON.stringify({
            invoiceId: invoice.id,
            code: err instanceof DianError ? err.code : "unknown",
          }),
        );
      }
    }
  } catch {
    console.error("[dian reconcile] submitted scan failed");
  }

  return { reconciled, events_processed: eventsProcessed };
}
