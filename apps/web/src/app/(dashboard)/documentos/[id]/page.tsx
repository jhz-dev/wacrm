import { DocumentDetailView } from "@/components/parser/document-detail-view";
import {
  ParserDisabledFallback,
  ParserModuleGate,
} from "@/components/parser/parser-gate";
import { parserGloballyEnabled } from "@/lib/parser/gate";

export default async function DocumentoDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  if (!(await parserGloballyEnabled())) {
    return <ParserDisabledFallback />;
  }
  return (
    <ParserModuleGate>
      <DocumentDetailView id={id} />
    </ParserModuleGate>
  );
}
