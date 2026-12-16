import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";

import { invoiceXml } from "./__fixtures__/ubl";
import { ParserError } from "./types";
import { extractSingleXmlFromZip } from "./zip";

const encoder = new TextEncoder();

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
    throw new Error("expected ParserError");
  } catch (err) {
    expect(err).toBeInstanceOf(ParserError);
    expect((err as ParserError).code).toBe(code);
  }
}

function centralEntries(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("no eocd");
  const count = view.getUint16(eocd + 10, true);
  let pos = view.getUint32(eocd + 16, true);
  const offsets: number[] = [];
  for (let i = 0; i < count; i += 1) {
    offsets.push(pos);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return offsets;
}

function patchCentral(bytes: Uint8Array, fn: (view: DataView, offset: number) => void): Uint8Array {
  const copy = new Uint8Array(bytes);
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  for (const offset of centralEntries(copy)) fn(view, offset);
  return copy;
}

describe("parser/zip", () => {
  it("extracts the single XML entry and ignores PDFs/other files", () => {
    const xml = invoiceXml();
    const zip = zipSync({
      "factura.pdf": encoder.encode("%PDF-1.4 fake"),
      "factura.xml": encoder.encode(xml),
      "leeme.txt": encoder.encode("hola"),
    });
    const out = extractSingleXmlFromZip(zip);
    expect(new TextDecoder().decode(out)).toBe(xml);
  });

  it("returns zip_no_xml for empty or non-XML archives", () => {
    expectCode(() => extractSingleXmlFromZip(zipSync({})), "zip_no_xml");
    expectCode(
      () => extractSingleXmlFromZip(zipSync({ "a.pdf": encoder.encode("%PDF-1.4") })),
      "zip_no_xml",
    );
  });

  it("rejects ZIPs with multiple XML files (MVP)", () => {
    const zip = zipSync({
      "a.xml": encoder.encode(invoiceXml()),
      "b.xml": encoder.encode(invoiceXml()),
    });
    expectCode(() => extractSingleXmlFromZip(zip), "zip_multiple_xml_unsupported");
  });

  it("rejects too many entries", () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < 21; i += 1) files[`f${i}.txt`] = encoder.encode("x");
    expectCode(() => extractSingleXmlFromZip(zipSync(files)), "zip_limit");
  });

  it("rejects an entry whose declared uncompressed size exceeds 5 MiB", () => {
    const zip = zipSync({ "a.xml": encoder.encode(invoiceXml()) });
    const patched = patchCentral(zip, (view, offset) => {
      view.setUint32(offset + 24, 5 * 1024 * 1024 + 1, true);
    });
    expectCode(() => extractSingleXmlFromZip(patched), "zip_limit");
  });

  it("rejects total declared uncompressed size above 50 MiB", () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < 15; i += 1) files[`f${i}.txt`] = encoder.encode("x");
    const patched = patchCentral(zipSync(files), (view, offset) => {
      view.setUint32(offset + 24, 4 * 1024 * 1024, true);
    });
    expectCode(() => extractSingleXmlFromZip(patched), "zip_limit");
  });

  it("rejects traversal and absolute/Windows paths", () => {
    const base = zipSync({ "factura.xml": encoder.encode(invoiceXml()) });
    const traversal = new Uint8Array(base);
    const entries = centralEntries(traversal);
    const nameOffset = entries[0] + 46;
    traversal.set(encoder.encode("../evil.xml"), nameOffset);
    expectCode(() => extractSingleXmlFromZip(traversal), "zip_unsafe_path");

    const absolute = new Uint8Array(base);
    absolute.set(encoder.encode("C:\\evil.xml"), nameOffset);
    expectCode(() => extractSingleXmlFromZip(absolute), "zip_unsafe_path");
  });

  it("rejects encrypted entries", () => {
    const base = zipSync({ "factura.xml": encoder.encode(invoiceXml()) });
    const encrypted = patchCentral(base, (view, offset) => {
      view.setUint16(offset + 8, view.getUint16(offset + 8, true) | 0x1, true);
    });
    expectCode(() => extractSingleXmlFromZip(encrypted), "zip_encrypted");
  });

  it("rejects corrupt/non-ZIP bytes", () => {
    expectCode(
      () => extractSingleXmlFromZip(encoder.encode("PK\x03\x04not really a zip")),
      "zip_invalid",
    );
  });
});
