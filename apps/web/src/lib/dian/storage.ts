// ============================================================
// dian/storage.ts — private bucket paths + bounded storage I/O.
//
// Paths are always `account-<accountId>/invoices/<invoiceId>/...`;
// assertAccountPath rejects other tenants and traversal. Storage I/O
// is injected for tests and never uses a public URL.
// ============================================================

import { PDF_MAX_BYTES, SIGNED_URL_TTL_SEC, XML_MAX_BYTES } from "./limits";
import { DianError } from "./types";

export const DIAN_BUCKET = "dian-documents";
export const DIAN_XML_CONTENT_TYPE = "application/xml";
export const DIAN_PDF_CONTENT_TYPE = "application/pdf";

export type DianDocumentKind = "xml" | "pdf";

interface StorageDownloadResult {
  data: Blob | null;
  error: unknown;
}

interface StorageMutationResult {
  error: unknown;
}

interface StorageSignedUrlResult {
  data: { signedUrl?: string; signedURL?: string } | null;
  error: unknown;
}

export interface DianStorageBucket {
  download(path: string): PromiseLike<StorageDownloadResult>;
  upload(
    path: string,
    body: Uint8Array,
    options?: { contentType?: string; upsert?: boolean },
  ): PromiseLike<StorageMutationResult>;
  remove(paths: string[]): PromiseLike<StorageMutationResult>;
  createSignedUrl?(
    path: string,
    expiresIn: number,
  ): PromiseLike<StorageSignedUrlResult>;
}

export interface DianStorageClient {
  storage: {
    from(bucket: string): DianStorageBucket;
  };
}

function safeSegment(value: string, label: string): string {
  if (!value || /[\\/]/.test(value) || value.includes("..")) {
    throw new DianError("invalid_path", `Invalid ${label}`);
  }
  return value;
}

export function buildInvoiceDocumentPath(
  accountId: string,
  invoiceId: string,
  kind: DianDocumentKind,
): string {
  return `account-${safeSegment(accountId, "account id")}/invoices/${safeSegment(invoiceId, "invoice id")}/document.${kind}`;
}

export function buildDocumentPath(
  accountId: string,
  invoiceId: string,
  kind: DianDocumentKind,
): string {
  return buildInvoiceDocumentPath(accountId, invoiceId, kind);
}

export function assertAccountPath(path: string, accountId: string): string {
  if (typeof path !== "string" || !path) {
    throw new DianError("invalid_path", "Empty storage path");
  }
  if (path.startsWith("/") || path.startsWith("\\") || path.includes("\u0000")) {
    throw new DianError("invalid_path", "Invalid storage path");
  }
  if (path.split(/[\\/]/).some((segment) => segment === "..")) {
    throw new DianError("invalid_path", "Storage path traversal");
  }
  const prefix = `account-${accountId}/`;
  if (!path.startsWith(prefix)) {
    throw new DianError("invalid_path", "Storage path belongs to another account");
  }
  return path;
}

export function maxBytesForKind(kind: DianDocumentKind): number {
  return kind === "xml" ? XML_MAX_BYTES : PDF_MAX_BYTES;
}

export async function downloadObject(
  db: DianStorageClient,
  bucket: string,
  path: string,
  maxBytes: number = XML_MAX_BYTES,
): Promise<Uint8Array> {
  let result: StorageDownloadResult;
  try {
    result = await db.storage.from(bucket).download(path);
  } catch {
    throw new DianError("storage_error", "Could not download document", {
      transient: true,
    });
  }
  if (result.error || !result.data) {
    throw new DianError("storage_error", "Could not download document", {
      transient: true,
    });
  }
  const declared = typeof result.data.size === "number" ? result.data.size : 0;
  if (declared > maxBytes) {
    throw new DianError("too_large", "Document exceeds size limit");
  }
  const buffer = await result.data.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new DianError("too_large", "Document exceeds size limit");
  }
  return new Uint8Array(buffer);
}

export async function uploadObject(
  db: DianStorageClient,
  bucket: string,
  path: string,
  bytes: Uint8Array,
  contentType?: string,
  options: { maxBytes?: number; upsert?: boolean } = {},
): Promise<void> {
  const maxBytes = options.maxBytes ?? XML_MAX_BYTES;
  if (bytes.byteLength > maxBytes) {
    throw new DianError("too_large", "Document exceeds size limit");
  }
  let result: StorageMutationResult;
  try {
    result = await db.storage.from(bucket).upload(path, bytes, {
      ...(contentType ? { contentType } : {}),
      upsert: options.upsert === true,
    });
  } catch {
    throw new DianError("storage_error", "Could not upload document", {
      transient: true,
    });
  }
  if (result.error) {
    throw new DianError("storage_error", "Could not upload document", {
      transient: true,
    });
  }
}

export async function removeObject(
  db: DianStorageClient,
  bucket: string,
  path: string,
): Promise<void> {
  let result: StorageMutationResult;
  try {
    result = await db.storage.from(bucket).remove([path]);
  } catch {
    throw new DianError("storage_error", "Could not remove document", {
      transient: true,
    });
  }
  if (result.error) {
    throw new DianError("storage_error", "Could not remove document", {
      transient: true,
    });
  }
}

export async function createSignedUrl(
  db: DianStorageClient,
  bucket: string,
  path: string,
  ttlSeconds: number = SIGNED_URL_TTL_SEC,
): Promise<string> {
  if (
    !Number.isSafeInteger(ttlSeconds) ||
    ttlSeconds < 60 ||
    ttlSeconds > 3600
  ) {
    throw new DianError("invalid_ttl", "Signed URL TTL must be 60..3600 seconds");
  }
  const storageBucket = db.storage.from(bucket);
  if (!storageBucket.createSignedUrl) {
    throw new DianError("storage_error", "Signed URLs are not supported", {
      transient: true,
    });
  }
  let result: StorageSignedUrlResult;
  try {
    result = await storageBucket.createSignedUrl(path, ttlSeconds);
  } catch {
    throw new DianError("storage_error", "Could not sign document URL", {
      transient: true,
    });
  }
  const url = result.data?.signedUrl ?? result.data?.signedURL;
  if (result.error || !url) {
    throw new DianError("storage_error", "Could not sign document URL", {
      transient: true,
    });
  }
  return url;
}
