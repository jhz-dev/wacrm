import { SchedulingSettingsView } from "@/components/scheduling/scheduling-settings-view";
import { SchedulingSettingsGate } from "@/components/scheduling/scheduling-gate";

export default function SchedulingSettingsPage() {
  return (
    <SchedulingSettingsGate>
      <SchedulingSettingsView />
    </SchedulingSettingsGate>
  );
}
