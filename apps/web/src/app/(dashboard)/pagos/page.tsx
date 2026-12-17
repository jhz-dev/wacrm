import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";

import { PaymentReviewView } from "@/components/payments/payment-review-view";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Payments.receipts");
  return { title: t("pageTitle") };
}

export default function PagosPage() {
  return <PaymentReviewView />;
}
