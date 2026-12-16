import { describe, expect, it } from "vitest";

import { invoiceXml, xmlBytes } from "./__fixtures__/ubl";
import {
  containsUnsafeXmlDeclaration,
  extensionForKind,
  sanitizeParserFilename,
  sha256Hex,
  sniffBytes,
} from "./sniff";
import { ParserError } from "./types";

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
    throw new Error("expected ParserError");
  } catch (err) {
    expect(err).toBeInstanceOf(ParserError);
    expect((err as ParserError).code).toBe(code);
  }
}

describe("parser/sniff", () => {
  it("detects PDF, ZIP, JPEG, PNG, WEBP and XML by bytes", () => {
    expect(sniffBytes(new TextEncoder().encode("%PDF-1.7\nrest"))).toEqual({
      kind: "pdf",
      mime: "application/pdf",
      ext: "pdf",
    });
    expect(sniffBytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00]))).toEqual({
      kind: "zip",
      mime: "application/zip",
      ext: "zip",
    });
    expect(sniffBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toEqual({
      kind: "image",
      mime: "image/jpeg",
      ext: "jpg",
    });
    expect(
      sniffBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])),
    ).toEqual({ kind: "image", mime: "image/png", ext: "png" });
    expect(
      sniffBytes(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])),
    ).toEqual({ kind: "image", mime: "image/webp", ext: "webp" });
    expect(sniffBytes(xmlBytes(invoiceXml()))).toEqual({
      kind: "xml",
      mime: "application/xml",
      ext: "xml",
    });
  });

  it("ignores the filename and classifies PDF bytes named invoice.xml as PDF", () => {
    const result = sniffBytes(new TextEncoder().encode("%PDF-1.4 fake pdf"));
    expect(result.kind).toBe("pdf");
  });

  it("accepts BOM/whitespace-prefixed XML", () => {
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...xmlBytes("  <?xml version=\"1.0\"?><Invoice/>")]);
    expect(sniffBytes(withBom).kind).toBe("xml");
  });

  it("rejects empty and unknown/binary files", () => {
    expectCode(() => sniffBytes(new Uint8Array()), "empty");
    expectCode(() => sniffBytes(new TextEncoder().encode("hello world")), "unsupported_type");
    expectCode(() => sniffBytes(new Uint8Array([0x00, 0x01, 0x02, 0x03])), "unsupported_type");
  });

  it("rejects DOCTYPE/ENTITY declarations case-insensitively with spaces", () => {
    expect(containsUnsafeXmlDeclaration("<!DOCTYPE foo>")).toBe(true);
    expect(containsUnsafeXmlDeclaration("<!  ENTITY xxe SYSTEM \"file:///etc/passwd\">")).toBe(true);
    expect(containsUnsafeXmlDeclaration("<invoice>ok</invoice>")).toBe(false);
    expectCode(
      () =>
        sniffBytes(
          xmlBytes('<?xml version="1.0"?><!DOCTYPE Invoice [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><Invoice>&xxe;</Invoice>'),
        ),
      "xml_unsafe",
    );
  });

  it("sanitizes filenames and hashes bytes deterministically", () => {
    expect(sanitizeParserFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeParserFilename("C:\\Users\\a\\factura 1.xml")).toBe("factura 1.xml");
    expect(sanitizeParserFilename("\u0000")).toBe("document");
    expect(sanitizeParserFilename("a".repeat(400)).length).toBe(255);
    expect(sha256Hex(new TextEncoder().encode("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(extensionForKind("xml")).toBe("xml");
    expect(extensionForKind("image", "image/png")).toBe("png");
    expect(extensionForKind("image", "image/jpeg")).toBe("jpg");
  });
});
