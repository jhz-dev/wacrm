import { InvoicesView } from "@/components/dian/invoices-view";
import {
  DianDisabledFallback,
  DianModuleGate,
} from "@/components/dian/dian-gate";
import { dianGloballyEnabled } from "@/lib/dian/gate";

export default function FacturacionPage() {
  if (!dianGloballyEnabled()) {
    return <DianDisabledFallback />;
  }
  return (
    <DianModuleGate>
      <InvoicesView />
    </DianModuleGate>
  );
}
