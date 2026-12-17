import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";
import type { BankAccountDto } from "@/lib/payments/validation";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    accountId: "acc-1",
    accountRole: "admin" as const,
    profileLoading: false,
  }),
}));

import { FeatureFlagsProvider } from "@/components/providers/feature-flags-provider";
import { PaymentsConfig } from "./payments-config";
import {
  BankAccountFormFields,
  BankAccountsList,
  EMPTY_BANK_ACCOUNT_FORM,
  bankAccountFormFromDto,
} from "./bank-accounts-settings";

function render(ui: React.ReactNode): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

const ACCOUNT: BankAccountDto = {
  id: "11111111-1111-4111-8111-111111111111",
  accountId: "acc-1",
  label: "Ahorros principal",
  bankName: "Bancolombia",
  accountType: "savings",
  accountNumber: "1234567890",
  idType: "cc",
  idNumber: "1020304050",
  holderName: "Comercio SAS",
  breBKey: "bre-b-a",
  isDefault: true,
  createdByUserId: "user-1",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

describe("BankAccountsList — SSR", () => {
  it("renders all bank account fields and default badge for admins", () => {
    const html = render(
      <BankAccountsList accounts={[ACCOUNT]} canEdit onSetDefault={vi.fn()} onEdit={vi.fn()} onDelete={vi.fn()} />,
    );
    expect(html).toContain("Ahorros principal");
    expect(html).toContain("Bancolombia");
    expect(html).toContain("1234567890");
    expect(html).toContain("Comercio SAS");
    expect(html).toContain("1020304050");
    expect(html).toContain("bre-b-a");
    expect(html).toContain(esMessages.Payments.bankAccounts.defaultBadge);
    expect(html).toContain(esMessages.Payments.bankAccounts.edit);
    expect(html).toContain(esMessages.Payments.bankAccounts.delete);
    // Default account does not show "make default".
    expect(html).not.toContain(esMessages.Payments.bankAccounts.setDefault);
  });

  it("hides mutation buttons for non-admins and shows empty state", () => {
    const readOnly = render(
      <BankAccountsList accounts={[ACCOUNT]} canEdit={false} />,
    );
    expect(readOnly).not.toContain(esMessages.Payments.bankAccounts.edit);
    expect(readOnly).not.toContain(esMessages.Payments.bankAccounts.delete);

    const empty = render(<BankAccountsList accounts={[]} canEdit />);
    expect(empty).toContain(esMessages.Payments.bankAccounts.empty);
    expect(empty).toContain(esMessages.Payments.bankAccounts.emptyHint);
  });

  it("renders the controlled form fields from catalog copy", () => {
    const html = render(
      <BankAccountFormFields
        form={{ ...EMPTY_BANK_ACCOUNT_FORM, label: "Nueva" }}
        onChange={vi.fn()}
      />,
    );
    expect(html).toContain(esMessages.Payments.bankAccounts.fields.label);
    expect(html).toContain(esMessages.Payments.bankAccounts.fields.accountNumber);
    expect(html).toContain(esMessages.Payments.bankAccounts.fields.holderName);
    expect(html).toContain(esMessages.Payments.bankAccounts.fields.breBKey);
    expect(html).toContain(esMessages.Payments.bankAccounts.fields.isDefault);
    expect(html).toContain('value="Nueva"');
  });

  it("maps a DTO into editable form state", () => {
    expect(bankAccountFormFromDto(ACCOUNT)).toEqual({
      label: "Ahorros principal",
      bankName: "Bancolombia",
      accountType: "savings",
      accountNumber: "1234567890",
      idType: "cc",
      idNumber: "1020304050",
      holderName: "Comercio SAS",
      breBKey: "bre-b-a",
      isDefault: true,
    });
  });
});

describe("PaymentsConfig — bank accounts section visibility", () => {
  it("shows the section only when feature + flag are both on", () => {
    const on = render(
      <FeatureFlagsProvider
        initialFlags={{ payments_bank_transfer_enabled: true }}
        initialFeatures={{ "payments.bank_transfer": true }}
      >
        <PaymentsConfig />
      </FeatureFlagsProvider>,
    );
    expect(on).toContain(esMessages.Payments.bankAccounts.title);
    expect(on).toContain(esMessages.Payments.bankAccounts.loading);

    const flagOff = render(
      <FeatureFlagsProvider
        initialFlags={{ payments_bank_transfer_enabled: false }}
        initialFeatures={{ "payments.bank_transfer": true }}
      >
        <PaymentsConfig />
      </FeatureFlagsProvider>,
    );
    expect(flagOff).not.toContain(esMessages.Payments.bankAccounts.title);

    const featureOff = render(
      <FeatureFlagsProvider
        initialFlags={{ payments_bank_transfer_enabled: true }}
        initialFeatures={{ "payments.bank_transfer": false }}
      >
        <PaymentsConfig />
      </FeatureFlagsProvider>,
    );
    expect(featureOff).not.toContain(esMessages.Payments.bankAccounts.title);
  });
});
