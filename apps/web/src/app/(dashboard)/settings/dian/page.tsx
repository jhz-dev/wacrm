import { DianSettingsView } from "@/components/dian/dian-settings-view";
import {
  DianAdminGate,
  DianDisabledFallback,
} from "@/components/dian/dian-gate";
import { dianGloballyEnabled } from "@/lib/dian/gate";

export default function DianSettingsPage() {
  if (!dianGloballyEnabled()) {
    return <DianDisabledFallback />;
  }
  return (
    <DianAdminGate>
      <DianSettingsView />
    </DianAdminGate>
  );
}
