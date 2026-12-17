/**
 * Plantillas de flow por vertical (T4.5 K1): gimnasio, clases,
 * consultorio y tienda — cuatro moldes clonables desde la galería con
 * la MISMA estructura que collections_reminder: trigger manual (la
 * dispara el agente/scheduler, nunca el cliente), guarda de "stop si ya
 * está resuelto" antes de cada envío, bifurcación link/instrucciones y
 * un follow-up cálido.
 *
 * La suite corre con NEXT_PUBLIC_APP_LOCALE=en y @app-messages →
 * messages/en.json (vitest.config.ts), así que las aserciones de copy
 * son contra el catálogo INGLÉS. El engine de flows NO tiene nodos de
 * delay: la temporización real la pone quien agenda (automations /
 * scheduler); acá se valida shape, guardas y tono.
 */
import { describe, expect, it } from "vitest";

import { getFlowTemplate, listFlowTemplates } from "./templates";
import { validateFlowForActivation } from "./validate";

interface NodeLike {
  node_key: string;
  node_type: string;
  config: Record<string, unknown>;
}

/** slug → [subject_key de la guarda, valor "ya resuelto", var del link]. */
const VERTICALS: Record<string, [string, string, string]> = {
  vertical_gym: ["membership_status", "al_dia", "renewal_url"],
  vertical_classes: ["attendance_status", "confirmado", "booking_url"],
  vertical_clinic: ["appointment_status", "confirmada", "confirmation_url"],
  vertical_shop: ["purchase_status", "comprado", "product_url"],
};

const SLUGS = Object.keys(VERTICALS);

function nodesOf(slug: string): NodeLike[] {
  const tpl = getFlowTemplate(slug);
  expect(tpl, `template ${slug} existe`).not.toBeNull();
  return tpl!.nodes as unknown as NodeLike[];
}

function validate(tpl: NonNullable<ReturnType<typeof getFlowTemplate>>) {
  return validateFlowForActivation(
    {
      name: tpl.name,
      trigger_type: tpl.trigger_type,
      trigger_config: tpl.trigger_config as Record<string, unknown>,
      entry_node_id: tpl.entry_node_id,
    },
    (tpl.nodes as unknown as NodeLike[]).map((n) => ({
      node_key: n.node_key,
      node_type: n.node_type,
      config: n.config,
    })),
  );
}

function textOf(nodes: NodeLike[], key: string): string {
  const node = nodes.find((n) => n.node_key === key);
  expect(node, `nodo ${key} existe`).toBeDefined();
  return String(node!.config.text ?? "");
}

describe.each(SLUGS)("vertical template %s", (slug) => {
  it("está registrada y la galería la lista", () => {
    expect(getFlowTemplate(slug)).not.toBeNull();
    expect(listFlowTemplates().map((t) => t.slug)).toContain(slug);
  });

  it("es manual: la dispara el agente/scheduler, nunca un keyword del cliente", () => {
    const tpl = getFlowTemplate(slug)!;
    expect(tpl.trigger_type).toBe("manual");
    expect(tpl.entry_node_id).toBe("start");
    expect(tpl.icon).toBeTruthy();
  });

  it("pasa validateFlowForActivation sin errores", () => {
    const errors = validate(getFlowTemplate(slug)!).filter(
      (i) => i.severity === "error",
    );
    expect(errors).toEqual([]);
  });

  it("guarda 'stop si ya resuelto': dos condition(var) → end_skipped, una por etapa", () => {
    const [subjectKey, doneValue] = VERTICALS[slug]!;
    const nodes = nodesOf(slug);
    const gates = nodes.filter(
      (n) =>
        n.node_type === "condition" &&
        n.config.subject === "var" &&
        n.config.subject_key === subjectKey &&
        n.config.operator === "equals" &&
        n.config.value === doneValue,
    );
    expect(gates.map((g) => g.node_key).sort()).toEqual([
      "check_done_followup",
      "check_done_pre",
    ]);
    for (const gate of gates) {
      expect(gate.config.true_next, `true_next de ${gate.node_key}`).toBe(
        "end_skipped",
      );
    }
    // Transición falsa exacta por etapa: pre → reminder; followup → follow_up.
    const byKey = new Map(gates.map((g) => [g.node_key, g]));
    expect(byKey.get("check_done_pre")!.config.false_next).toBe("reminder");
    expect(byKey.get("check_done_followup")!.config.false_next).toBe(
      "follow_up",
    );
    expect(nodes.find((n) => n.node_key === "end_skipped")?.node_type).toBe(
      "end",
    );
  });

  it("bifurcación link/instrucciones sobre la var de la vertical", () => {
    const [, , linkVar] = VERTICALS[slug]!;
    const nodes = nodesOf(slug);
    expect(nodes.find((n) => n.node_key === "start")?.config.next_node_key).toBe(
      "check_done_pre",
    );
    expect(nodes.find((n) => n.node_key === "reminder")?.config.next_node_key).toBe(
      "check_link",
    );
    const check = nodes.find((n) => n.node_key === "check_link")!;
    expect(check.node_type).toBe("condition");
    expect(check.config.subject).toBe("var");
    expect(check.config.subject_key).toBe(linkVar);
    expect(check.config.operator).toBe("present");
    expect(check.config.true_next).toBe("send_link");
    expect(check.config.false_next).toBe("send_instructions");
    // El mensaje con link interpola la var (el engine sustituye desde flow_runs.vars).
    expect(textOf(nodes, "send_link")).toContain(`{{vars.${linkVar}}}`);
  });

  it("copy cálido por vertical: el follow-up invita a responder, sin lenguaje agresivo", () => {
    const nodes = nodesOf(slug);
    const allCopy = nodes
      .filter((n) => n.node_type === "send_message")
      .map((n) => String(n.config.text ?? ""))
      .join("\n")
      .toLowerCase();
    expect(allCopy).not.toMatch(
      /(lawsuit|legal action|attorney|debt collector|court|seize|embargo|blacklist|final notice|immediate action|last warning)/,
    );
    expect(textOf(nodes, "reminder").toLowerCase()).toMatch(/reply/);
    expect(textOf(nodes, "follow_up").toLowerCase()).toMatch(/reply/);
  });
});
