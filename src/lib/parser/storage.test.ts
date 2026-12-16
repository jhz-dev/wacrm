import { describe, expect, it, vi } from "vitest";

import {
  INBOUND_BUCKET,
  PARSER_BUCKET,
  assertAccountPath,
  buildDocumentPath,
  buildExportPath,
  downloadObject,
  removeObject,
  uploadObject,
  type ParserStorageClient,
} from "./storage";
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

describe("parser/storage", () => {
  it("builds account-scoped paths and rejects traversal/other accounts", () => {
    expect(PARSER_BUCKET).toBe("parser-documents");
    expect(INBOUND_BUCKET).toBe("chat-media");
    expect(buildDocumentPath("acc-1", "doc-1", "xml")).toBe(
      "account-acc-1/documents/doc-1.xml",
    );
    expect(buildExportPath("acc-1", "exp-1", ".xlsx")).toBe(
      "account-acc-1/exports/exp-1.xlsx",
    );
    expectCode(() => buildDocumentPath("acc/1", "doc", "xml"), "invalid_path");
    expectCode(() => buildDocumentPath("acc-1", "doc", "../xml"), "invalid_path");

    expect(assertAccountPath("account-acc-1/documents/a.xml", "acc-1")).toBe(
      "account-acc-1/documents/a.xml",
    );
    expectCode(
      () => assertAccountPath("account-acc-2/documents/a.xml", "acc-1"),
      "invalid_path",
    );
    expectCode(
      () => assertAccountPath("account-acc-1/../acc-2/a.xml", "acc-1"),
      "invalid_path",
    );
    expectCode(
      () => assertAccountPath("/account-acc-1/a.xml", "acc-1"),
      "invalid_path",
    );
  });

  it("downloads bounded blobs and rejects oversized objects", async () => {
    const download = vi.fn();
    const db: ParserStorageClient = {
      storage: {
        from: () => ({
          download,
          upload: vi.fn(),
          remove: vi.fn(),
        }),
      },
    };
    download.mockResolvedValueOnce({
      data: new Blob([new Uint8Array([1, 2, 3])]),
      error: null,
    });
    const bytes = await downloadObject(db, PARSER_BUCKET, "account-a/x.xml", 10);
    expect(Array.from(bytes)).toEqual([1, 2, 3]);

    download.mockResolvedValueOnce({
      data: new Blob([new Uint8Array(11)]),
      error: null,
    });
    await expect(
      downloadObject(db, PARSER_BUCKET, "account-a/x.xml", 10),
    ).rejects.toMatchObject({ code: "too_large" });

    download.mockResolvedValueOnce({ data: null, error: { message: "boom" } });
    await expect(
      downloadObject(db, PARSER_BUCKET, "account-a/x.xml", 10),
    ).rejects.toMatchObject({ code: "storage_error", transient: true });
  });

  it("uploads/removes and maps storage errors to transient ParserError", async () => {
    const upload = vi.fn().mockResolvedValue({ error: null });
    const remove = vi.fn().mockResolvedValue({ error: null });
    const db: ParserStorageClient = {
      storage: {
        from: () => ({
          download: vi.fn(),
          upload,
          remove,
        }),
      },
    };
    await uploadObject(
      db,
      PARSER_BUCKET,
      "account-a/documents/x.xml",
      new Uint8Array([1]),
      "application/xml",
    );
    expect(upload).toHaveBeenCalledWith(
      "account-a/documents/x.xml",
      new Uint8Array([1]),
      { contentType: "application/xml", upsert: false },
    );
    await removeObject(db, PARSER_BUCKET, "account-a/documents/x.xml");
    expect(remove).toHaveBeenCalledWith(["account-a/documents/x.xml"]);

    upload.mockResolvedValueOnce({ error: { message: "nope" } });
    await expect(
      uploadObject(db, PARSER_BUCKET, "account-a/x.xml", new Uint8Array([1])),
    ).rejects.toMatchObject({ code: "storage_error", transient: true });
    remove.mockRejectedValueOnce(new Error("network"));
    await expect(
      removeObject(db, PARSER_BUCKET, "account-a/x.xml"),
    ).rejects.toMatchObject({ code: "storage_error", transient: true });
  });
});
