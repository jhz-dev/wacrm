import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ accountId: "acc-1", accountRole: "admin", profileLoading: false }),
}));

import { FeatureFlagsProvider } from "@/components/providers/feature-flags-provider";
import {
  PaymentReviewView,
  ReceiptCard,
  ReceiptsList,
  matchBadgeKey,
  receiptsQueryFor,
  type ReceiptDtoView,
} from "./payment-review-view";

function render(ui: React.ReactNode): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

function receipt(overrides: Partial<ReceiptDtoView> = {}): ReceiptDtoView {
  return {
    id: "r-1",
    accountId: "acc-1",
    paymentRequestId: "req-1",
    parserDocumentId: "doc-1",
    contactId: "c-1",
    conversationId: "conv-1",
    messageId: "m-1",
    status: "needs_review",
    extracted: {
      amount: "50000.00",
      currency: "COP",
      paid_at: "2026-12-15T10:00:00-05:00",
      reference: "REF-1",
      sender_name: "Ana Gómez",
      recipient_name: "Comercio SAS",
      recipient_account_last4: "7890",
      bank_name: "Bancolombia",
    },
    match: {
      amount_matches: true,
      expected_amount_cents: 5_000_000,
      extracted_amount_cents: 5_000_000,
      delta_cents: 0,
    },
    reviewedByUserId: null,
    reviewedAt: null,
    reviewNote: null,
    createdAt: "2026-12-15T12:00:00.000Z",
    updatedAt: "2026-12-15T12:00:00.000Z",
    contactName: "Ana Gómez",
    detectedMime: "image/jpeg",
    originalFilename: "comprobante.jpg",
    fileAvailable: true,
    request: {
      id: "req-1",
      concept: "Abono diciembre",
      amountCents: 5_000_000,
      currency: "COP",
      status: "pending",
      expiresAt: "2027-01-15T00:00:00.000Z",
      dealId: "deal-1",
      contactId: "c-1",
      conversationId: "conv-1",
    },
    ...overrides,
  };
}

describe("payments review helpers", () => {
  it("computes query modes and match badge keys", () => {
    expect(receiptsQueryFor("pending")).toBe(
      "status=processing,needs_review,failed&limit=100",
    );
    expect(receiptsQueryFor("all")).toBe("limit=100");
    expect(matchBadgeKey(null)).toBe("noAmount");
    expect(
      matchBadgeKey({
        amount_matches: true,
        expected_amount_cents: 100,
        extracted_amount_cents: 100,
        delta_cents: 0,
      }),
    ).toBe("matches");
    expect(
      matchBadgeKey({
        amount_matches: false,
        expected_amount_cents: 100,
        extracted_amount_cents: 90,
        delta_cents: -10,
      }),
    ).toBe("mismatch");
    expect(
      matchBadgeKey({
        amount_matches: false,
        expected_amount_cents: 100,
        extracted_amount_cents: null,
        delta_cents: null,
      }),
    ).toBe("noAmount");
  });
});

describe("ReceiptCard — SSR", () => {
  it("renders request summary, extracted fields, match badge, image preview and admin actions", () => {
    const html = render(
      <ReceiptCard receipt={receipt()} canReview onConfirm={vi.fn()} onReject={vi.fn()} />,
    );
    expect(html).toContain("Abono diciembre");
    expect(html).toContain("Pendiente");
    expect(html).toContain("Por revisar");
    expect(html).toContain("Ana Gómez");
    expect(html).toContain("REF-1");
    expect(html).toContain("Bancolombia");
    expect(html).toContain("7890");
    expect(html).toContain("Comercio SAS");
    expect(html).toContain(esMessages.Payments.receipts.match.matches);
    expect(html).toContain(esMessages.Payments.receipts.actions.confirm);
    expect(html).toContain(esMessages.Payments.receipts.actions.reject);
    expect(html).toContain("<img");
    expect(html).toContain('/api/payments/receipts/r-1/file');
    expect(html).toContain('data-receipt-status="needs_review"');
  });

  it("hides actions for non-admins/edit-review states and handles mismatch/PDF/missing file", () => {
    const readOnly = render(
      <ReceiptCard receipt={receipt()} canReview={false} />,
    );
    expect(readOnly).not.toContain(
      esMessages.Payments.receipts.actions.confirm,
    );
    expect(readOnly).not.toContain(
      esMessages.Payments.receipts.actions.reject,
    );

    const mismatch = render(
      <ReceiptCard
        receipt={receipt({
          status: "failed",
          match: {
            amount_matches: false,
            expected_amount_cents: 5_000_000,
            extracted_amount_cents: 4_500_000,
            delta_cents: -500_000,
          },
          detectedMime: "application/pdf",
          originalFilename: "comprobante.pdf",
        })}
        canReview
        onConfirm={vi.fn()}
        onReject={vi.fn()}
      />,
    );
    expect(mismatch).toContain(esMessages.Payments.receipts.match.mismatch);
    expect(mismatch).toContain(esMessages.Payments.receipts.match.delta);
    expect(mismatch).toContain("<iframe");
    expect(mismatch).toContain(esMessages.Payments.receipts.actions.confirm);

    const noFile = render(
      <ReceiptCard
        receipt={receipt({
          fileAvailable: false,
          match: null,
          status: "confirmed",
          reviewNote: "Verificado",
        })}
        canReview
        onConfirm={vi.fn()}
        onReject={vi.fn()}
      />,
    );
    expect(noFile).toContain(
      esMessages.Payments.receipts.actions.previewUnavailable,
    );
    expect(noFile).toContain("Verificado");
    expect(noFile).not.toContain("<img");
    expect(noFile).not.toContain(
      esMessages.Payments.receipts.actions.confirm,
    );
    expect(noFile).toContain(esMessages.Payments.receipts.match.noAmount);
  });

  it("ReceiptsList renders all cards", () => {
    const html = render(
      <ReceiptsList
        receipts={[receipt(), receipt({ id: "r-2", request: { ...receipt().request!, concept: "Otro" } })]}
        canReview={false}
        onConfirm={vi.fn()}
        onReject={vi.fn()}
      />,
    );
    expect(html.match(/data-receipt-id=/g)).toHaveLength(2);
    expect(html).toContain("Otro");
  });
});

describe("PaymentReviewView — feature/flag gating", () => {
  it("shows unavailable state when feature or flag is off (no list)", () => {
    const featureOff = render(
      <FeatureFlagsProvider
        initialFlags={{ payments_receipt_review_enabled: true }}
        initialFeatures={{ "payments.receipt_review": false }}
      >
        <PaymentReviewView />
      </FeatureFlagsProvider>,
    );
    expect(featureOff).toContain(
      esMessages.Payments.receipts.unavailableTitle,
    );
    expect(featureOff).not.toContain(esMessages.Payments.receipts.pageTitle);

    const flagOff = render(
      <FeatureFlagsProvider
        initialFlags={{ payments_receipt_review_enabled: false }}
        initialFeatures={{ "payments.receipt_review": true }}
      >
        <PaymentReviewView />
      </FeatureFlagsProvider>,
    );
    expect(flagOff).toContain(
      esMessages.Payments.receipts.unavailableTitle,
    );
    expect(flagOff).not.toContain(esMessages.Payments.receipts.pageTitle);
  });

  it("does not render the unavailable state when feature+flag are on", () => {
    const on = render(
      <FeatureFlagsProvider
        initialFlags={{ payments_receipt_review_enabled: true }}
        initialFeatures={{ "payments.receipt_review": true }}
      >
        <PaymentReviewView />
      </FeatureFlagsProvider>,
    );
    expect(on).not.toContain(esMessages.Payments.receipts.unavailableTitle);
  });
});
