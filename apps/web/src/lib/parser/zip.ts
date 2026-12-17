// ============================================================
// parser/zip.ts — safe single-XML extraction from a ZIP archive.
//
// The central directory is inspected BEFORE decompressing anything:
// entry count, declared sizes, encryption flags, compression methods
// and path traversal are rejected with stable error codes. fflate is
// then used to extract only the single selected XML entry (PDFs and
// other files inside the archive are ignored).
// ============================================================

import { unzipSync } from "fflate";

import {
  ZIP_MAX_BYTES,
  ZIP_MAX_ENTRIES,
  ZIP_MAX_ENTRY_BYTES,
  ZIP_MAX_TOTAL_BYTES,
} from "./limits";
import { ParserError } from "./types";

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;

interface CentralEntry {
  name: string;
  method: number;
  flags: number;
  uncompressedSize: number;
  compressedSize: number;
}

function readU16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

function findEocd(view: DataView): number {
  const length = view.byteLength;
  if (length < 22) return -1;
  const min = Math.max(0, length - 22 - 0xffff);
  for (let offset = length - 22; offset >= min; offset -= 1) {
    if (readU32(view, offset) === EOCD_SIGNATURE) return offset;
  }
  return -1;
}

function decodeName(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function validateName(name: string): void {
  if (!name || name.includes("\u0000")) {
    throw new ParserError("zip_unsafe_path", "Invalid ZIP entry name");
  }
  if (
    name.startsWith("/") ||
    name.startsWith("\\") ||
    /^[A-Za-z]:/.test(name)
  ) {
    throw new ParserError("zip_unsafe_path", "Absolute ZIP entry path");
  }
  if (name.split(/[\\/]/).some((segment) => segment === "..")) {
    throw new ParserError("zip_unsafe_path", "ZIP entry path traversal");
  }
}

function readCentralDirectory(bytes: Uint8Array): {
  entries: CentralEntry[];
  xmlEntries: CentralEntry[];
} {
  if (
    bytes.length < 4 ||
    !(
      (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x05 && bytes[3] === 0x06)
    )
  ) {
    throw new ParserError("zip_invalid", "Not a ZIP archive");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEocd(view);
  if (eocd < 0) throw new ParserError("zip_invalid", "ZIP EOCD not found");

  const totalEntries = readU16(view, eocd + 10);
  const cdSize = readU32(view, eocd + 12);
  const cdOffset = readU32(view, eocd + 16);

  if (
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new ParserError("zip_unsupported", "ZIP64 archives are not supported");
  }
  if (totalEntries > ZIP_MAX_ENTRIES) {
    throw new ParserError("zip_limit", "ZIP has too many entries");
  }
  if (cdOffset + cdSize > bytes.length) {
    throw new ParserError("zip_invalid", "ZIP central directory out of bounds");
  }

  const entries: CentralEntry[] = [];
  const xmlEntries: CentralEntry[] = [];
  let pos = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > bytes.length || readU32(view, pos) !== CENTRAL_SIGNATURE) {
      throw new ParserError("zip_invalid", "Corrupt ZIP central directory");
    }
    const flags = readU16(view, pos + 8);
    const method = readU16(view, pos + 10);
    const compressedSize = readU32(view, pos + 20);
    const uncompressedSize = readU32(view, pos + 24);
    const nameLen = readU16(view, pos + 28);
    const extraLen = readU16(view, pos + 30);
    const commentLen = readU16(view, pos + 32);
    const entryEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > bytes.length) {
      throw new ParserError("zip_invalid", "Corrupt ZIP entry header");
    }
    const nameBytes = bytes.subarray(pos + 46, pos + 46 + nameLen);
    const name = decodeName(nameBytes);

    if ((flags & 0x1) !== 0 || (flags & 0x40) !== 0 || method === 99) {
      throw new ParserError("zip_encrypted", "Encrypted ZIP entries are not supported");
    }
    validateName(name);
    if (method !== 0 && method !== 8) {
      throw new ParserError("zip_unsupported", "Unsupported ZIP compression method");
    }
    if (uncompressedSize > ZIP_MAX_ENTRY_BYTES) {
      throw new ParserError("zip_limit", "ZIP entry exceeds size limit");
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > ZIP_MAX_TOTAL_BYTES) {
      throw new ParserError("zip_limit", "ZIP total uncompressed size exceeds limit");
    }

    const entry: CentralEntry = {
      name,
      method,
      flags,
      uncompressedSize,
      compressedSize,
    };
    entries.push(entry);
    if (!name.endsWith("/") && name.toLowerCase().endsWith(".xml")) {
      xmlEntries.push(entry);
    }

    pos = entryEnd;
  }

  return { entries, xmlEntries };
}

/** Extracts the single XML contained in a ZIP archive (MVP). */
export function extractSingleXmlFromZip(bytes: Uint8Array): Uint8Array {
  if (bytes.length === 0) {
    throw new ParserError("empty", "Empty ZIP archive");
  }
  if (bytes.length > ZIP_MAX_BYTES) {
    throw new ParserError("too_large", "ZIP exceeds size limit");
  }

  const { xmlEntries } = readCentralDirectory(bytes);
  if (xmlEntries.length === 0) {
    throw new ParserError("zip_no_xml", "ZIP does not contain an XML file");
  }
  if (xmlEntries.length > 1) {
    throw new ParserError(
      "zip_multiple_xml_unsupported",
      "ZIP with multiple XML files is not supported yet",
    );
  }
  const selected = xmlEntries[0];

  let extracted: { [path: string]: Uint8Array };
  try {
    extracted = unzipSync(bytes, {
      filter: (file) =>
        file.name === selected.name ||
        file.name.replace(/\\/g, "/") === selected.name.replace(/\\/g, "/"),
    });
  } catch {
    throw new ParserError("zip_invalid", "Could not extract ZIP archive");
  }

  const keys = Object.keys(extracted);
  if (keys.length !== 1) {
    throw new ParserError("zip_invalid", "Could not extract the XML entry");
  }
  const content = extracted[keys[0]];
  if (!(content instanceof Uint8Array)) {
    throw new ParserError("zip_invalid", "Could not extract the XML entry");
  }
  if (content.byteLength > ZIP_MAX_ENTRY_BYTES) {
    throw new ParserError("zip_limit", "ZIP entry exceeds size limit");
  }
  return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
}
