// ============================================================
// Shared template variable slot extraction (client + server).
// Positional {{1}}/{{2}} or named {{customer_name}} body variables,
// optional text-header variable, and URL-button suffixes.
// ============================================================

import {
  extractTemplateVariables,
  extractVariableIndices,
} from "@/lib/whatsapp/template-validators";

export interface TemplateUrlButtonSlot {
  index: number;
  text: string;
  url: string;
}

export interface TemplateVariableSlots {
  bodyVars: string[];
  headerVar: string | null;
  urlButtonSlots: TemplateUrlButtonSlot[];
}

export function collectVariableSlots(template: {
  body_text: string;
  header_type?: string | null;
  header_content?: string | null;
  buttons?: Array<{ type?: string | null; text?: string | null; url?: string | null }> | null;
}): TemplateVariableSlots {
  const bodyVars = extractTemplateVariables(template.body_text);
  const headerVar =
    template.header_type === "text" && template.header_content
      ? (extractTemplateVariables(template.header_content)[0] ?? null)
      : null;
  const urlButtonSlots: TemplateUrlButtonSlot[] = [];
  (template.buttons ?? []).forEach((b, i) => {
    if (
      b.type === "URL" &&
      typeof b.url === "string" &&
      extractVariableIndices(b.url).length > 0
    ) {
      urlButtonSlots.push({
        index: i,
        text: typeof b.text === "string" ? b.text : "",
        url: b.url,
      });
    }
  });
  return { bodyVars, headerVar, urlButtonSlots };
}
