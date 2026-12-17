import { InvoicesView } from "@/components/dian/invoices-view";
import {
  DianDisabledFallback,
  DianModuleGate,
} from "@/components/dian/dian-gate";
import { dianGloballyEnabled } from "@/lib/dian/gate";

export default async function FacturacionPage() {
  if (!(await dianGloballyEnabled())) {
    return <DianDisabledFallback />;
  }
  return (
    <DianModuleGate>
      <InvoicesView />
    </DianModuleGate>
  );
}
