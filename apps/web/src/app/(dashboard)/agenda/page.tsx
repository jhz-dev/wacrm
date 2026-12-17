import { AgendaView } from "@/components/scheduling/agenda-view";
import { SchedulingModuleGate } from "@/components/scheduling/scheduling-gate";

export default function AgendaPage() {
  return (
    <SchedulingModuleGate>
      <AgendaView />
    </SchedulingModuleGate>
  );
}
