// ============================================================
// parser/storage.ts — private bucket paths + bounded storage I/O.
//
// Paths are always `account-<accountId>/...`; assertAccountPath rejects
// other tenants and traversal. Downloads are bounded before/after
// reading bytes. DB/storage access is injected so tests never hit the
// network.
// ============================================================

import { STORAGE_MAX_BYTES } from "./limits";
import { ParserError } from "./types";

export const PARSER_BUCKET = "parser-documents";
export const INBOUND_BUCKET = "chat-media";

interface StorageDownloadResult {
  data: Blob | null;
  error: unknown;
}

interface StorageMutationResult {
  error: unknown;
}

export interface ParserStorageBucket {
  download(path: string): PromiseLike<StorageDownloadResult>;
  upload(
    path: string,
    body: Uint8Array,
    options?: { contentType?: string; upsert?: boolean },
  ): PromiseLike<StorageMutationResult>;
  remove(paths: string[]): PromiseLike<StorageMutationResult>;
}

export interface ParserStorageClient {
  storage: {
    from(bucket: string): ParserStorageBucket;
  };
}

function safeSegment(value: string, label: string): string {
  if (!value || /[\\/]/.test(value) || value.includes("..")) {
    throw new ParserError("invalid_path", `Invalid ${label}`);
  }
  return value;
}

function safeExt(ext: string): string {
  const cleaned = ext.trim().toLowerCase().replace(/^\./, "");
  if (!/^[a-z0-9]{1,10}$/.test(cleaned)) {
    throw new ParserError("invalid_path", "Invalid file extension");
  }
  return cleaned;
}

export function buildDocumentPath(
  accountId: string,
  docId: string,
  ext: string,
): string {
  return `account-${safeSegment(accountId, "account id")}/documents/${safeSegment(docId, "document id")}.${safeExt(ext)}`;
}

export function buildExportPath(
  accountId: string,
  exportId: string,
  ext: string,
): string {
  return `account-${safeSegment(accountId, "account id")}/exports/${safeSegment(exportId, "export id")}.${safeExt(ext)}`;
}

export function assertAccountPath(path: string, accountId: string): string {
  if (typeof path !== "string" || !path) {
    throw new ParserError("invalid_path", "Empty storage path");
  }
  if (path.startsWith("/") || path.startsWith("\\") || path.includes("\u0000")) {
    throw new ParserError("invalid_path", "Invalid storage path");
  }
  if (path.split(/[\\/]/).some((segment) => segment === "..")) {
    throw new ParserError("invalid_path", "Storage path traversal");
  }
  const prefix = `account-${accountId}/`;
  if (!path.startsWith(prefix)) {
    throw new ParserError("invalid_path", "Storage path belongs to another account");
  }
  return path;
}

export async function downloadObject(
  db: ParserStorageClient,
  bucket: string,
  path: string,
  maxBytes: number = STORAGE_MAX_BYTES,
): Promise<Uint8Array> {
  let result: StorageDownloadResult;
  try {
    result = await db.storage.from(bucket).download(path);
  } catch {
    throw new ParserError("storage_error", "Could not download document", {
      transient: true,
    });
  }
  if (result.error || !result.data) {
    throw new ParserError("storage_error", "Could not download document", {
      transient: true,
    });
  }
  const declared = typeof result.data.size === "number" ? result.data.size : 0;
  if (declared > maxBytes) {
    throw new ParserError("too_large", "Document exceeds size limit");
  }
  const buffer = await result.data.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new ParserError("too_large", "Document exceeds size limit");
  }
  return new Uint8Array(buffer);
}

export async function uploadObject(
  db: ParserStorageClient,
  bucket: string,
  path: string,
  bytes: Uint8Array,
  contentType?: string,
): Promise<void> {
  if (bytes.byteLength > STORAGE_MAX_BYTES) {
    throw new ParserError("too_large", "Document exceeds size limit");
  }
  let result: StorageMutationResult;
  try {
    result = await db.storage.from(bucket).upload(path, bytes, {
      ...(contentType ? { contentType } : {}),
      upsert: false,
    });
  } catch {
    throw new ParserError("storage_error", "Could not upload document", {
      transient: true,
    });
  }
  if (result.error) {
    throw new ParserError("storage_error", "Could not upload document", {
      transient: true,
    });
  }
}

export async function removeObject(
  db: ParserStorageClient,
  bucket: string,
  path: string,
): Promise<void> {
  let result: StorageMutationResult;
  try {
    result = await db.storage.from(bucket).remove([path]);
  } catch {
    throw new ParserError("storage_error", "Could not remove document", {
      transient: true,
    });
  }
  if (result.error) {
    throw new ParserError("storage_error", "Could not remove document", {
      transient: true,
    });
  }
}
