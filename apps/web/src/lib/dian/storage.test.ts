import { describe, expect, it, vi } from "vitest";

import {
  assertAccountPath,
  buildDocumentPath,
  buildInvoiceDocumentPath,
  createSignedUrl,
  DIAN_BUCKET,
  downloadObject,
  maxBytesForKind,
  removeObject,
  uploadObject,
  type DianStorageClient,
} from "./storage";
import { DianError } from "./types";

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
    throw new Error("expected DianError");
  } catch (error) {
    expect(error).toBeInstanceOf(DianError);
    expect((error as DianError).code).toBe(code);
  }
}

describe("dian/storage — paths and account boundary", () => {
  it("builds account-scoped invoice document paths and rejects traversal/other accounts", () => {
    expect(DIAN_BUCKET).toBe("dian-documents");
    expect(buildInvoiceDocumentPath("acc-1", "inv-1", "xml")).toBe(
      "account-acc-1/invoices/inv-1/document.xml",
    );
    expect(buildDocumentPath("acc-1", "inv-1", "pdf")).toBe(
      "account-acc-1/invoices/inv-1/document.pdf",
    );
    expectCode(() => buildDocumentPath("acc/1", "inv-1", "xml"), "invalid_path");
    expectCode(() => buildDocumentPath("acc-1", "../inv", "xml"), "invalid_path");
    expect(maxBytesForKind("xml")).toBe(5 * 1024 * 1024);
    expect(maxBytesForKind("pdf")).toBe(10 * 1024 * 1024);

    expect(assertAccountPath("account-acc-1/invoices/inv-1/document.xml", "acc-1")).toBe(
      "account-acc-1/invoices/inv-1/document.xml",
    );
    expectCode(
      () => assertAccountPath("account-acc-2/invoices/inv-1/document.xml", "acc-1"),
      "invalid_path",
    );
    expectCode(
      () => assertAccountPath("account-acc-1/../acc-2/document.xml", "acc-1"),
      "invalid_path",
    );
    expectCode(
      () => assertAccountPath("/account-acc-1/document.xml", "acc-1"),
      "invalid_path",
    );
  });
});

describe("dian/storage — bounded I/O", () => {
  it("downloads bounded blobs and rejects oversized objects", async () => {
    const download = vi.fn();
    const db: DianStorageClient = {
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
    const bytes = await downloadObject(db, DIAN_BUCKET, "account-a/x.xml", 10);
    expect(Array.from(bytes)).toEqual([1, 2, 3]);

    download.mockResolvedValueOnce({
      data: new Blob([new Uint8Array(11)]),
      error: null,
    });
    await expect(
      downloadObject(db, DIAN_BUCKET, "account-a/x.xml", 10),
    ).rejects.toMatchObject({ code: "too_large" });

    download.mockResolvedValueOnce({ data: null, error: { message: "boom" } });
    await expect(
      downloadObject(db, DIAN_BUCKET, "account-a/x.xml", 10),
    ).rejects.toMatchObject({ code: "storage_error", transient: true });
  });

  it("uploads with limits/content type and removes objects", async () => {
    const upload = vi.fn().mockResolvedValue({ error: null });
    const remove = vi.fn().mockResolvedValue({ error: null });
    const db: DianStorageClient = {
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
      DIAN_BUCKET,
      "account-a/invoices/i/document.xml",
      new Uint8Array([1]),
      "application/xml",
    );
    expect(upload).toHaveBeenCalledWith(
      "account-a/invoices/i/document.xml",
      new Uint8Array([1]),
      { contentType: "application/xml", upsert: false },
    );
    await uploadObject(
      db,
      DIAN_BUCKET,
      "account-a/invoices/i/document.xml",
      new Uint8Array([1]),
      "application/xml",
      { upsert: true },
    );
    expect(upload).toHaveBeenLastCalledWith(
      "account-a/invoices/i/document.xml",
      new Uint8Array([1]),
      { contentType: "application/xml", upsert: true },
    );
    await removeObject(db, DIAN_BUCKET, "account-a/invoices/i/document.xml");
    expect(remove).toHaveBeenCalledWith([
      "account-a/invoices/i/document.xml",
    ]);

    upload.mockResolvedValueOnce({ error: { message: "nope" } });
    await expect(
      uploadObject(db, DIAN_BUCKET, "account-a/x.xml", new Uint8Array([1])),
    ).rejects.toMatchObject({ code: "storage_error", transient: true });
    await expect(
      uploadObject(
        db,
        DIAN_BUCKET,
        "account-a/x.pdf",
        new Uint8Array(11),
        "application/pdf",
        { maxBytes: 10 },
      ),
    ).rejects.toMatchObject({ code: "too_large" });
    remove.mockRejectedValueOnce(new Error("network"));
    await expect(
      removeObject(db, DIAN_BUCKET, "account-a/x.xml"),
    ).rejects.toMatchObject({ code: "storage_error", transient: true });
  });

  it("creates short-lived signed URLs with validation", async () => {
    const createSignedUrlMock = vi
      .fn()
      .mockResolvedValue({ data: { signedUrl: "https://signed.example/x" }, error: null });
    const db: DianStorageClient = {
      storage: {
        from: () => ({
          download: vi.fn(),
          upload: vi.fn(),
          remove: vi.fn(),
          createSignedUrl: createSignedUrlMock,
        }),
      },
    };
    await expect(
      createSignedUrl(db, DIAN_BUCKET, "account-a/x.pdf", 600),
    ).resolves.toBe("https://signed.example/x");
    expect(createSignedUrlMock).toHaveBeenCalledWith("account-a/x.pdf", 600);

    await expect(
      createSignedUrl(db, DIAN_BUCKET, "account-a/x.pdf", 10),
    ).rejects.toMatchObject({ code: "invalid_ttl" });
    createSignedUrlMock.mockResolvedValueOnce({ data: null, error: { message: "x" } });
    await expect(
      createSignedUrl(db, DIAN_BUCKET, "account-a/x.pdf", 600),
    ).rejects.toMatchObject({ code: "storage_error", transient: true });
  });
});
