import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";

import { FakeDianProvider, makeFakeProviderError } from "./fake";
import {
  getDianProviderName,
  resolveDianProvider,
} from "./index";
import { MatiasDianProvider } from "./matias";
import { DianProviderError, type IssueInvoiceInput, type ProviderContext } from "./types";

const CONTEXT: ProviderContext = {
  environment: "test",
  providerAccountRef: "sub-1",
  providerToken: "synthetic-provider-token",
};

function makeInput(): IssueInvoiceInput {
  return {
    externalId: "inv-1",
    documentType: "invoice",
    issueDate: "2026-12-15",
    currency: "COP",
    issuer: {
      legalName: "Emisor Test SAS",
      documentType: "31",
      documentNumber: "900123456",
      dv: "8",
    },
    customer: {
      legalName: "Cliente Test",
      documentType: "13",
      documentNumber: "CC12345",
    },
    items: [
      {
        lineNumber: 1,
        description: "Servicio",
        unitCode: "94",
        quantityMicros: 1_000_000,
        unitPriceCents: 10_000,
        grossCents: 10_000,
        discountCents: 0,
        taxBaseCents: 10_000,
        taxType: "iva",
        taxRateBp: 1900,
        taxCents: 1900,
        lineTotalCents: 11_900,
      },
    ],
    totals: {
      subtotalCents: 10_000,
      discountsCents: 0,
      ivaCents: 1900,
      incCents: 0,
      icaCents: 0,
      taxTotalCents: 1900,
      withholdingIncomeCents: 0,
      withholdingIvaCents: 0,
      withholdingIcaCents: 0,
      withholdingTotalCents: 0,
      totalCents: 11_900,
    },
  };
}

describe("dian/provider/fake — deterministic test provider", () => {
  it("produces synthetic accepted results, documents and records calls without secrets", async () => {
    const fake = new FakeDianProvider();
    const issued = await fake.issueInvoice(makeInput(), CONTEXT);
    expect(issued.status).toBe("accepted");
    expect(issued.providerDocumentId).toBe("fake-inv-1");
    expect(issued.prefix).toBe("FE");
    expect(issued.number).toBe(1);
    expect(issued.cufe).toMatch(/^[0-9a-f]{96}$/);

    const second = await fake.issueInvoice(makeInput(), CONTEXT);
    expect(second.number).toBe(2);

    const docs = await fake.fetchDocuments(
      { providerDocumentId: "doc-1", externalId: "inv-1", documentType: "invoice" },
      CONTEXT,
    );
    expect(Buffer.from(docs.xml).toString()).toContain("<?xml");
    expect(Buffer.from(docs.pdf).toString()).toContain("%PDF-1.4");
    expect(JSON.stringify(fake.calls)).not.toContain("synthetic-provider-token");
  });

  it("supports programmable results, errors and webhook signatures", async () => {
    const fake = new FakeDianProvider({
      issueQueue: [
        { status: "rejected", rejectionReason: "NIT inválido", cufe: null },
        makeFakeProviderError("timeout", { transient: true, ambiguous: true }),
      ],
      verifyResult: {
        ok: false,
        environment: "test",
        message: "bad creds",
      },
      webhookSecret: "synthetic-webhook-secret",
    });
    const rejected = await fake.issueInvoice(makeInput(), CONTEXT);
    expect(rejected.status).toBe("rejected");
    expect(rejected.rejectionReason).toBe("NIT inválido");
    await expect(fake.issueInvoice(makeInput(), CONTEXT)).rejects.toMatchObject({
      code: "timeout",
      transient: true,
      ambiguous: true,
    });
    await expect(fake.verifyConnection(CONTEXT)).resolves.toMatchObject({
      ok: false,
      message: "bad creds",
    });

    const raw = new TextEncoder().encode(
      JSON.stringify({
        event_id: "evt-1",
        event_type: "invoice.status",
        external_id: "inv-1",
        status: "accepted",
      }),
    );
    const sig = createHmac("sha256", "synthetic-webhook-secret")
      .update(Buffer.from(raw))
      .digest("hex");
    const valid = await fake.parseWebhook({
      rawBody: raw,
      headers: new Headers({ "x-matias-signature": sig }),
      secret: "synthetic-webhook-secret",
    });
    expect(valid).toMatchObject({
      valid: true,
      eventId: "evt-1",
      eventType: "invoice.status",
      externalId: "inv-1",
      status: "accepted",
    });
    const invalid = await fake.parseWebhook({
      rawBody: raw,
      headers: new Headers({ "x-matias-signature": "f".repeat(64) }),
      secret: "synthetic-webhook-secret",
    });
    expect(invalid.valid).toBe(false);
  });
});

describe("dian/provider/index — resolver", () => {
  it("defaults to matias and rejects unimplemented providers explicitly", () => {
    expect(getDianProviderName({} as unknown as NodeJS.ProcessEnv)).toBe("matias");
    expect(
      getDianProviderName({ DIAN_PROVIDER: "MATIAS" } as unknown as NodeJS.ProcessEnv),
    ).toBe("matias");
    const provider = resolveDianProvider(undefined, {
      env: {} as unknown as NodeJS.ProcessEnv,
    });
    expect(provider).toBeInstanceOf(MatiasDianProvider);
    expect(provider.name).toBe("matias");
    expect(() =>
      resolveDianProvider("gravamenex", { env: {} as unknown as NodeJS.ProcessEnv }),
    ).toThrowError(
      expect.objectContaining({ code: "provider_not_supported" }),
    );
    expect(() =>
      resolveDianProvider("alanube", { env: {} as unknown as NodeJS.ProcessEnv }),
    ).toThrow(DianProviderError);
    expect(() =>
      resolveDianProvider("other", { env: {} as unknown as NodeJS.ProcessEnv }),
    ).toThrowError(
      expect.objectContaining({ code: "provider_not_supported" }),
    );
  });
});
