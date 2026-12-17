import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import {
  MATIAS_DEFAULT_ENDPOINTS,
  MATIAS_WEBHOOK_SIGNATURE_HEADER,
  MatiasDianProvider,
  type MatiasFetch,
} from "./matias";
import {
  DianProviderError,
  type IssueCreditNoteInput,
  type IssueInvoiceInput,
  type ProviderContext,
} from "./types";

const ENV = {
  MATIAS_API_BASE_URL: "https://matias-prod.example.test",
  MATIAS_API_TEST_BASE_URL: "https://matias-test.example.test",
} as unknown as NodeJS.ProcessEnv;

const CONTEXT: ProviderContext = {
  environment: "test",
  providerAccountRef: "subaccount-1",
  providerToken: "synthetic-pat-token-123",
  softwareId: "software-1",
  companyUuid: "company-1",
};

function makeInput(overrides: Partial<IssueInvoiceInput> = {}): IssueInvoiceInput {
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
    withholdingRates: { incomeBp: 0, ivaBp: 0, icaBp: 0 },
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("dian/provider/matias — HTTP mapping", () => {
  it("uses test/prod base URLs, PAT auth, headers and external_id idempotency", async () => {
    const fetchMock = vi.fn<MatiasFetch>();
    fetchMock.mockResolvedValue(
      jsonResponse({
        provider_document_id: "doc-1",
        prefix: "FE",
        number: 42,
        cufe: "a".repeat(96),
        status: "accepted",
      }),
    );
    const provider = new MatiasDianProvider({ fetch: fetchMock, env: ENV });

    const result = await provider.issueInvoice(makeInput(), CONTEXT);
    expect(result).toMatchObject({
      providerDocumentId: "doc-1",
      prefix: "FE",
      number: 42,
      cufe: "a".repeat(96),
      status: "accepted",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      `https://matias-test.example.test${MATIAS_DEFAULT_ENDPOINTS.issueInvoice}`,
    );
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer synthetic-pat-token-123");
    expect(headers["X-Matias-Account-Ref"]).toBe("subaccount-1");
    expect(headers["X-Matias-Software-Id"]).toBe("software-1");
    expect(headers["X-Matias-Company-UUID"]).toBe("company-1");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body.external_id).toBe("inv-1");
    expect(body.idempotency_key).toBe("inv-1");
    expect(body.document_type).toBe("invoice");
    expect(body.currency).toBe("COP");
    expect((body.items as unknown[]).length).toBe(1);
    expect((body.totals as Record<string, number>).total_cents).toBe(11_900);
    expect(body.issuer).toMatchObject({
      document_number: "900123456",
      dv: "8",
    });

    await provider.issueInvoice(makeInput(), {
      ...CONTEXT,
      environment: "prod",
    });
    expect(fetchMock.mock.calls[1][0]).toBe(
      `https://matias-prod.example.test${MATIAS_DEFAULT_ENDPOINTS.issueInvoice}`,
    );
  });

  it("maps credit notes to the credit-note endpoint with referred data", async () => {
    const fetchMock = vi.fn<MatiasFetch>().mockResolvedValue(
      jsonResponse({ id: "nc-1", cufe: "b".repeat(96), status: "submitted" }),
    );
    const provider = new MatiasDianProvider({ fetch: fetchMock, env: ENV });
    const creditInput: IssueCreditNoteInput = {
      ...makeInput(),
      documentType: "credit_note",
      referred: {
        invoiceId: "inv-original",
        cufe: "a".repeat(96),
        reason: "Devolución",
      },
    };
    const result = await provider.issueCreditNote(creditInput, CONTEXT);
    expect(result.status).toBe("submitted");
    expect(fetchMock.mock.calls[0][0]).toBe(
      `https://matias-test.example.test${MATIAS_DEFAULT_ENDPOINTS.issueCreditNote}`,
    );
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as {
      referred: { invoice_id: string; cufe: string };
    };
    expect(body.referred.invoice_id).toBe("inv-original");
    expect(body.referred.cufe).toBe("a".repeat(96));
  });

  it("maps rejected responses and sanitizes response payloads", async () => {
    const fetchMock = vi.fn<MatiasFetch>().mockResolvedValue(
      jsonResponse({
        data: {
          provider_document_id: "doc-rejected",
          status: "rechazada",
          rejection_reason: "NIT inválido",
          token: "must-not-leak",
        },
      }),
    );
    const provider = new MatiasDianProvider({ fetch: fetchMock, env: ENV });
    const result = await provider.issueInvoice(makeInput(), CONTEXT);
    expect(result.status).toBe("rejected");
    expect(result.rejectionReason).toBe("NIT inválido");
    const serialized = JSON.stringify(result.sanitizedResponse);
    expect(serialized).not.toContain("must-not-leak");
    expect(serialized).toContain("[redacted]");
  });

  it("maps HTTP errors with transient/ambiguous flags and redacts secrets", async () => {
    const fetchMock = vi.fn<MatiasFetch>();
    const provider = new MatiasDianProvider({ fetch: fetchMock, env: ENV });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ message: "invalid token synthetic-pat-token-123" }, 401),
    );
    await expect(provider.issueInvoice(makeInput(), CONTEXT)).rejects.toMatchObject({
      code: "unauthorized",
      transient: false,
      ambiguous: false,
      httpStatus: 401,
    });
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ message: "invalid token synthetic-pat-token-123" }, 401),
    );
    try {
      await provider.issueInvoice(makeInput(), CONTEXT);
      throw new Error("expected error");
    } catch (error) {
      expect(error).toBeInstanceOf(DianProviderError);
      expect((error as DianProviderError).message).not.toContain(
        "synthetic-pat-token-123",
      );
    }

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ message: "upstream failure" }, 503),
    );
    await expect(provider.issueInvoice(makeInput(), CONTEXT)).rejects.toMatchObject({
      code: "server_error",
      transient: true,
      ambiguous: true,
      httpStatus: 503,
    });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ message: "upstream failure" }, 503),
    );
    await expect(
      provider.getInvoiceStatus({ externalId: "inv-1" }, CONTEXT),
    ).rejects.toMatchObject({
      code: "server_error",
      transient: true,
      ambiguous: false,
    });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ message: "validation failed" }, 422),
    );
    await expect(provider.issueInvoice(makeInput(), CONTEXT)).rejects.toMatchObject({
      code: "validation_error",
      transient: false,
    });
  });

  it("maps timeout and network errors", async () => {
    const timeoutFetch: MatiasFetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
    const provider = new MatiasDianProvider({
      fetch: timeoutFetch,
      env: ENV,
      timeoutMs: 5,
    });
    await expect(provider.issueInvoice(makeInput(), CONTEXT)).rejects.toMatchObject({
      code: "timeout",
      transient: true,
      ambiguous: true,
    });

    const networkFetch = vi
      .fn<MatiasFetch>()
      .mockRejectedValue(new TypeError("network down"));
    const networkProvider = new MatiasDianProvider({
      fetch: networkFetch,
      env: ENV,
    });
    await expect(
      networkProvider.issueInvoice(makeInput(), CONTEXT),
    ).rejects.toMatchObject({
      code: "network_error",
      transient: true,
      ambiguous: true,
    });
  });

  it("fails closed when base URL or token is missing", async () => {
    const fetchMock = vi.fn<MatiasFetch>();
    const noEnvProvider = new MatiasDianProvider({
      fetch: fetchMock,
      env: {} as unknown as NodeJS.ProcessEnv,
    });
    await expect(
      noEnvProvider.issueInvoice(makeInput(), CONTEXT),
    ).rejects.toMatchObject({ code: "not_configured" });

    const noTokenProvider = new MatiasDianProvider({ fetch: fetchMock, env: ENV });
    await expect(
      noTokenProvider.issueInvoice(makeInput(), {
        ...CONTEXT,
        providerToken: "",
      }),
    ).rejects.toMatchObject({ code: "not_configured" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("verifies connection and maps status/documents", async () => {
    const fetchMock = vi.fn<MatiasFetch>();
    const provider = new MatiasDianProvider({ fetch: fetchMock, env: ENV });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        ok: true,
        provider_account_ref: "subaccount-verified",
        certificate_expires_at: "2030-01-01",
      }),
    );
    const verified = await provider.verifyConnection(CONTEXT);
    expect(verified.ok).toBe(true);
    expect(verified.providerAccountRef).toBe("subaccount-verified");
    expect(verified.certificateExpiresAt).toBe("2030-01-01");

    fetchMock.mockResolvedValueOnce(jsonResponse({ message: "bad token" }, 401));
    const failed = await provider.verifyConnection(CONTEXT);
    expect(failed.ok).toBe(false);
    expect(failed.message).toContain("401");

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        provider_document_id: "doc-1",
        status: "accepted",
        prefix: "FE",
        number: 9,
        cufe: "c".repeat(96),
      }),
    );
    const status = await provider.getInvoiceStatus(
      { providerDocumentId: "doc-1", externalId: "inv-1" },
      CONTEXT,
    );
    expect(status.status).toBe("accepted");
    expect(status.number).toBe(9);

    fetchMock.mockResolvedValueOnce(jsonResponse({ message: "missing" }, 404));
    const notFound = await provider.getInvoiceStatus(
      { externalId: "inv-404" },
      CONTEXT,
    );
    expect(notFound.status).toBe("not_found");

    const xml = Buffer.from("<Invoice/>").toString("base64");
    const pdf = Buffer.from("%PDF-1.4 fake").toString("base64");
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ xml_base64: xml, pdf_base64: pdf, cufe: "d".repeat(96) }),
    );
    const docs = await provider.fetchDocuments(
      { providerDocumentId: "doc-1", documentType: "invoice" },
      CONTEXT,
    );
    expect(Buffer.from(docs.xml).toString()).toBe("<Invoice/>");
    expect(Buffer.from(docs.pdf).toString()).toBe("%PDF-1.4 fake");
    expect(docs.cufe).toBe("d".repeat(96));

    fetchMock.mockResolvedValueOnce(jsonResponse({}, 200));
    await expect(
      provider.fetchDocuments(
        { providerDocumentId: "doc-1", documentType: "invoice" },
        CONTEXT,
      ),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });
});

describe("dian/provider/matias — webhook HMAC", () => {
  const secret = "synthetic-webhook-secret";
  const payload = {
    event_id: "evt-1",
    event_type: "invoice.status",
    routing_key: "rk-1",
    provider_account_ref: "subaccount-1",
    provider_document_id: "doc-1",
    external_id: "inv-1",
    status: "accepted",
    cufe: "e".repeat(96),
    token: "nested-secret",
  };
  const raw = new TextEncoder().encode(JSON.stringify(payload));

  function headersFor(body: Uint8Array, key = secret): Headers {
    const sig = createHmac("sha256", key).update(Buffer.from(body)).digest("hex");
    return new Headers({
      [MATIAS_WEBHOOK_SIGNATURE_HEADER]: `sha256=${sig}`,
      "x-matias-event-id": "evt-header-1",
    });
  }

  it("accepts valid HMAC signatures and maps fields", async () => {
    const provider = new MatiasDianProvider({ env: ENV });
    const result = await provider.parseWebhook({
      rawBody: raw,
      headers: headersFor(raw),
      secret,
    });
    expect(result.valid).toBe(true);
    expect(result.eventId).toBe("evt-1");
    expect(result.eventType).toBe("invoice.status");
    expect(result.routingKey).toBe("rk-1");
    expect(result.providerAccountRef).toBe("subaccount-1");
    expect(result.providerDocumentId).toBe("doc-1");
    expect(result.externalId).toBe("inv-1");
    expect(result.status).toBe("accepted");
    expect(result.cufe).toBe("e".repeat(96));
    expect(JSON.stringify(result.sanitizedPayload)).not.toContain("nested-secret");
  });

  it("rejects missing/invalid signatures and missing secrets", async () => {
    const provider = new MatiasDianProvider({ env: ENV });
    await expect(
      provider.parseWebhook({
        rawBody: raw,
        headers: new Headers(),
        secret,
      }),
    ).resolves.toMatchObject({ valid: false });
    await expect(
      provider.parseWebhook({
        rawBody: raw,
        headers: headersFor(raw, "wrong-secret"),
        secret,
      }),
    ).resolves.toMatchObject({ valid: false });
    await expect(
      provider.parseWebhook({
        rawBody: raw,
        headers: headersFor(raw),
        secret: "",
      }),
    ).resolves.toMatchObject({ valid: false });
  });
});
