import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";
import type { Contact, Deal } from "@/types";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ accountId: "acc-1", accountRole: "admin" }),
}));

import { FeatureFlagsProvider } from "@/components/providers/feature-flags-provider";
import {
  buildManualPaymentPrefill,
  latestReceiptStatusByRequest,
  ManualPaymentPanel,
  ManualPaymentRequestsList,
  type ManualPaymentRequestItem,
} from "./manual-payment-panel";

function render(ui: React.ReactNode): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

const CONTACT = {
  id: "c-1",
  user_id: "u-1",
  account_id: "acc-1",
  phone: "+573001112233",
  name: "Ana Gómez",
  created_at: "2026-12-01T00:00:00.000Z",
  updated_at: "2026-12-01T00:00:00.000Z",
} as Contact;

const OPEN_DEAL = {
  id: "deal-1",
  title: "Lead",
  value: "120000",
  status: "open",
} as unknown as Deal;

function request(
  overrides: Partial<ManualPaymentRequestItem> = {},
): ManualPaymentRequestItem {
  return {
    id: "req-1",
    status: "pending",
    amountCents: 5_000_000,
    currency: "COP",
    concept: "Abono diciembre",
    bankAccountSnapshot: { label: "Ahorros principal", bankName: "Bancolombia" },
    sentAt: "2026-12-17T12:00:00.000Z",
    ...overrides,
  };
}

describe("buildManualPaymentPrefill", () => {
  it("prefills amount/deal from the open deal and concept from contact name", () => {
    expect(buildManualPaymentPrefill([OPEN_DEAL], "  Ana Gómez  ")).toEqual({
      amount: "120000",
      dealId: "deal-1",
      concept: "Ana Gómez",
    });
    expect(buildManualPaymentPrefill([], "Ana")).toEqual({
      amount: "",
      dealId: null,
      concept: "Ana",
    });
  });
});

describe("ManualPaymentRequestsList — SSR", () => {
  it("renders status, amount, concept, account label, sent state and cancel only for pending", () => {
    const html = render(
      <ManualPaymentRequestsList
        requests={[
          request(),
          request({
            id: "req-2",
            status: "confirmed",
            concept: "Confirmado",
            sentAt: null,
          }),
          request({ id: "req-3", status: "cancelled", concept: "Cancelado" }),
        ]}
        onCancel={vi.fn()}
      />,
    );
    expect(html).toContain("Abono diciembre");
    expect(html).toContain("Ahorros principal");
    expect(html).toContain("Pendiente");
    expect(html).toContain("Confirmado");
    expect(html).toContain("Cancelado");
    expect(html).toContain(esMessages.Collections.manual.sent);
    expect(html).toContain(esMessages.Collections.manual.notSentShort);
    expect(html).toContain(esMessages.Collections.manual.cancelRequest);
    expect(html.match(/data-request-status=/g)).toHaveLength(3);
  });

  it("hides cancel when canCancel=false or list empty", () => {
    const readOnly = render(
      <ManualPaymentRequestsList
        requests={[request()]}
        onCancel={vi.fn()}
        canCancel={false}
      />,
    );
    expect(readOnly).not.toContain(esMessages.Collections.manual.cancelRequest);
    expect(
      render(<ManualPaymentRequestsList requests={[]} onCancel={vi.fn()} />),
    ).toBe("");
  });

  it("renders latest receipt status under requests", () => {
    const html = render(
      <ManualPaymentRequestsList
        requests={[request()]}
        onCancel={vi.fn()}
        receiptStatusByRequestId={{ "req-1": "needs_review" }}
      />,
    );
    expect(html).toContain(esMessages.Collections.manual.receiptLabel);
    expect(html).toContain(esMessages.Collections.manual.receiptStatusNeedsReview);
    expect(html).toContain('data-receipt-status="needs_review"');
  });
});

describe("latestReceiptStatusByRequest", () => {
  it("keeps the newest status per payment request", () => {
    expect(
      latestReceiptStatusByRequest([
        {
          id: "r-old",
          paymentRequestId: "req-1",
          status: "processing",
          createdAt: "2026-12-14T00:00:00.000Z",
        },
        {
          id: "r-new",
          paymentRequestId: "req-1",
          status: "needs_review",
          createdAt: "2026-12-15T00:00:00.000Z",
        },
        {
          id: "r-other",
          paymentRequestId: "req-2",
          status: "failed",
          createdAt: "2026-12-10T00:00:00.000Z",
        },
      ]),
    ).toEqual({ "req-1": "needs_review", "req-2": "failed" });
  });
});

describe("ManualPaymentPanel — feature/flag visibility", () => {
  const props = { contact: CONTACT, deals: [OPEN_DEAL], conversationId: "conv-1" };

  it("is hidden entirely when feature or flag is off", () => {
    const off = render(
      <FeatureFlagsProvider
        initialFlags={{ payments_bank_transfer_enabled: false }}
        initialFeatures={{ "payments.bank_transfer": true }}
      >
        <ManualPaymentPanel {...props} />
      </FeatureFlagsProvider>,
    );
    expect(off).toBe("");

    const noFeature = render(
      <FeatureFlagsProvider
        initialFlags={{ payments_bank_transfer_enabled: true }}
        initialFeatures={{ "payments.bank_transfer": false }}
      >
        <ManualPaymentPanel {...props} />
      </FeatureFlagsProvider>,
    );
    expect(noFeature).toBe("");
  });

  it("renders the section (loading accounts) when enabled", () => {
    const on = render(
      <FeatureFlagsProvider
        initialFlags={{ payments_bank_transfer_enabled: true }}
        initialFeatures={{ "payments.bank_transfer": true }}
      >
        <ManualPaymentPanel {...props} />
      </FeatureFlagsProvider>,
    );
    expect(on).toContain(esMessages.Collections.manual.title);
    expect(on).toContain(esMessages.Collections.manual.loading);
    expect(on).not.toContain(esMessages.Collections.manual.receiptReviewLink);
  });

  it("shows the receipt review link only when the receipt feature+flag are on", () => {
    const on = render(
      <FeatureFlagsProvider
        initialFlags={{
          payments_bank_transfer_enabled: true,
          payments_receipt_review_enabled: true,
        }}
        initialFeatures={{
          "payments.bank_transfer": true,
          "payments.receipt_review": true,
        }}
      >
        <ManualPaymentPanel {...props} />
      </FeatureFlagsProvider>,
    );
    expect(on).toContain(esMessages.Collections.manual.receiptReviewLink);
    expect(on).toContain('href="/pagos"');

    const flagOff = render(
      <FeatureFlagsProvider
        initialFlags={{
          payments_bank_transfer_enabled: true,
          payments_receipt_review_enabled: false,
        }}
        initialFeatures={{
          "payments.bank_transfer": true,
          "payments.receipt_review": true,
        }}
      >
        <ManualPaymentPanel {...props} />
      </FeatureFlagsProvider>,
    );
    expect(flagOff).not.toContain(
      esMessages.Collections.manual.receiptReviewLink,
    );
  });
});
