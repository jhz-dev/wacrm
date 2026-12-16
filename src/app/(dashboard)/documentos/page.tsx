import { DocumentsView } from "@/components/parser/documents-view";
import {
  ParserDisabledFallback,
  ParserModuleGate,
} from "@/components/parser/parser-gate";
import { parserGloballyEnabled } from "@/lib/parser/gate";

export default function DocumentosPage() {
  if (!parserGloballyEnabled()) {
    return <ParserDisabledFallback />;
  }
  return (
    <ParserModuleGate>
      <DocumentsView />
    </ParserModuleGate>
  );
}
