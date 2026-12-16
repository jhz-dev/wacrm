// ============================================================
// parser/sniff.ts — byte-level file type sniffing + safe helpers.
//
// Never trust filename extensions or client-declared MIME types.
// Detects PDF/ZIP/JPEG/PNG/WEBP/XML by magic bytes/structure, rejects
// XML carrying DOCTYPE/ENTITY declarations (XXE/billion laughs) and
// returns a safe filename/hash for persistence.
// ============================================================

import { createHash } from "node:crypto";

import { ParserError, type ParserInputKind } from "./types";

export interface SniffResult {
  kind: ParserInputKind;
  mime: string;
  ext: string;
}

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  let out = "";
  const end = Math.min(bytes.length, start + length);
  for (let i = start; i < end; i += 1) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

/** Case-insensitive DOCTYPE/ENTITY declaration check (spaces tolerated). */
export function containsUnsafeXmlDeclaration(text: string): boolean {
  return /<\s*!\s*(DOCTYPE|ENTITY)\b/i.test(text);
}

function sniffXml(bytes: Uint8Array): SniffResult | null {
  if (bytes.length === 0) return null;
  // Reject NUL/control-heavy binary payloads outright.
  const sampleEnd = Math.min(bytes.length, 4096);
  let nulCount = 0;
  let controlCount = 0;
  for (let i = 0; i < sampleEnd; i += 1) {
    const b = bytes[i];
    if (b === 0) nulCount += 1;
    else if (b < 0x09 || (b > 0x0d && b < 0x20)) controlCount += 1;
  }
  if (nulCount > 0 || controlCount > 0) return null;

  // Decode the head for structure checks. XML is ASCII-compatible in
  // the declarations/root names for UTF-8 and windows-1252/latin-1.
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const head = decoder
    .decode(bytes.subarray(0, Math.min(bytes.length, 64 * 1024)))
    .replace(/^\uFEFF/, "")
    .trimStart();

  if (!head.startsWith("<")) return null;
  if (containsUnsafeXmlDeclaration(head)) {
    throw new ParserError("xml_unsafe", "XML declarations are not allowed");
  }

  const xmlDecl = /^<\?xml[\s>]/i.test(head);
  const rootMatch = /^<([A-Za-z_][A-Za-z0-9_.:-]*)(\s|\/?>|$)/.exec(head);
  if (!xmlDecl && !rootMatch) return null;

  // Reject content that looks binary in the whole file: a NUL byte
  // anywhere means it is not a supported text XML document.
  for (let i = sampleEnd; i < bytes.length; i += 1) {
    if (bytes[i] === 0) return null;
  }

  return { kind: "xml", mime: "application/xml", ext: "xml" };
}

export function sniffBytes(bytes: Uint8Array): SniffResult {
  if (bytes.length === 0) {
    throw new ParserError("empty", "Empty file");
  }

  // PDF: %PDF-
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return { kind: "pdf", mime: "application/pdf", ext: "pdf" };
  }

  // ZIP local file header (also accept empty archive EOCD).
  if (
    startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]) ||
    startsWith(bytes, [0x50, 0x4b, 0x05, 0x06])
  ) {
    return { kind: "zip", mime: "application/zip", ext: "zip" };
  }

  // JPEG: FF D8 FF
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return { kind: "image", mime: "image/jpeg", ext: "jpg" };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  ) {
    return { kind: "image", mime: "image/png", ext: "png" };
  }

  // WEBP: RIFF....WEBP
  if (
    ascii(bytes, 0, 4) === "RIFF" &&
    ascii(bytes, 8, 4) === "WEBP"
  ) {
    return { kind: "image", mime: "image/webp", ext: "webp" };
  }

  const xml = sniffXml(bytes);
  if (xml) return xml;

  throw new ParserError("unsupported_type", "Unsupported file type");
}

/** Strip path segments/control chars and bound length for storage metadata. */
export function sanitizeParserFilename(
  raw: string | null | undefined,
  fallback = "document",
): string {
  if (typeof raw !== "string") return fallback;
  let name = raw.trim();
  if (!name) return fallback;
  const parts = name.split(/[\\/]/);
  name = parts[parts.length - 1] ?? "";
  // Remove control characters and NULs.
  name = name.replace(/[\u0000-\u001f\u007f]/g, "");
  // Collapse whitespace and strip leading dots.
  name = name.replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  if (!name) return fallback;
  if (name.length > 255) name = name.slice(0, 255);
  return name;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function extensionForKind(kind: ParserInputKind, mime?: string): string {
  switch (kind) {
    case "xml":
      return "xml";
    case "zip":
      return "zip";
    case "pdf":
      return "pdf";
    case "image":
      if (mime === "image/png") return "png";
      if (mime === "image/webp") return "webp";
      if (mime === "image/svg+xml") return "svg";
      return "jpg";
  }
}
