import { InvoiceDetailView } from "@/components/dian/invoice-detail-view";
import {
  DianDisabledFallback,
  DianModuleGate,
} from "@/components/dian/dian-gate";
import { dianGloballyEnabled } from "@/lib/dian/gate";

export default async function FacturaDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  if (!(await dianGloballyEnabled())) {
    return <DianDisabledFallback />;
  }
  return (
    <DianModuleGate>
      <InvoiceDetailView id={id} />
    </DianModuleGate>
  );
}
