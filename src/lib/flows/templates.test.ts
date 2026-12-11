/**
 * Plantilla de flow "cobranza" (collections_reminder) + no-regresión de
 * las plantillas existentes.
 *
 * La suite corre con NEXT_PUBLIC_APP_LOCALE=en y @app-messages →
 * messages/en.json (vitest.config.ts), así que las aserciones de copy
 * son contra el catálogo INGLÉS.
 *
 * Ojo con el alcance: el engine de flows NO tiene nodos de delay — la
 * secuenciación temporal real (día -2, +1, +3 dentro de la ventana de
 * la Ley 2300) la hace scheduleCollectionReminders vía
 * automation_pending_executions. La plantilla es la estructura de copy
 * + guardas clonable desde la galería; por eso el test verifica el
 * shape (validate.ts), las guardas de "stop si deal won" y el tono del
 * copy, no timing.
 */
import { describe, expect, it } from "vitest";

import { getFlowTemplate, listFlowTemplates } from "./templates";
import { validateFlowForActivation } from "./validate";

const SLUG = "collections_reminder";

interface NodeLike {
  node_key: string;
  node_type: string;
  config: Record<string, unknown>;
}

function nodesOf(slug: string): NodeLike[] {
  const tpl = getFlowTemplate(slug);
  expect(tpl, `template ${slug} existe`).not.toBeNull();
  return (tpl!.nodes as unknown as NodeLike[]);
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

describe("collections_reminder template", () => {
  it("está registrada y aparece en la galería", () => {
    expect(getFlowTemplate(SLUG)).not.toBeNull();
    expect(listFlowTemplates().map((t) => t.slug)).toContain(SLUG);
  });

  it("es manual: la dispara el agente/scheduler, nunca un keyword del cliente", () => {
    const tpl = getFlowTemplate(SLUG)!;
    expect(tpl.trigger_type).toBe("manual");
    expect(tpl.entry_node_id).toBe("start");
  });

  it("pasa validateFlowForActivation sin errores (shape válida según el engine)", () => {
    const errors = validate(getFlowTemplate(SLUG)!).filter(
      (i) => i.severity === "error",
    );
    expect(errors).toEqual([]);
  });

  it("stop si deal won: EXACTAMENTE tres guardas condition(var deal_status equals won) → end, una por etapa", () => {
    const nodes = nodesOf(SLUG);
    const wonGates = nodes.filter(
      (n) =>
        n.node_type === "condition" &&
        n.config.subject === "var" &&
        n.config.subject_key === "deal_status" &&
        n.config.operator === "equals" &&
        n.config.value === "won",
    );
    // FIX 5(e): no basta length>=2 — las tres guardas, con keys exactos.
    expect(wonGates.map((g) => g.node_key).sort()).toEqual([
      "check_won_final",
      "check_won_followups",
      "check_won_pre",
    ]);
    // Transición exacta por guarda: won → end_won; no-won → el envío de
    // su etapa (pre-vencimiento, follow-up +1, follow-up +3).
    const expectedFalseNext: Record<string, string> = {
      check_won_pre: "reminder_pre",
      check_won_followups: "follow_up_1",
      check_won_final: "follow_up_3",
    };
    for (const gate of wonGates) {
      expect(gate.config.true_next, `true_next de ${gate.node_key}`).toBe("end_won");
      expect(gate.config.false_next, `false_next de ${gate.node_key}`).toBe(
        expectedFalseNext[gate.node_key]!,
      );
    }
    const endWon = nodes.find((n) => n.node_key === "end_won");
    expect(endWon?.node_type).toBe("end");
  });

  it("secuencia del brief: pre-vencimiento → link O instrucciones → follow-ups +1 y +3", () => {
    const nodes = nodesOf(SLUG);
    for (const key of [
      "reminder_pre",
      "check_link",
      "send_link",
      "send_instructions",
      "follow_up_1",
      "follow_up_3",
    ]) {
      expect(nodes.some((n) => n.node_key === key), `nodo ${key}`).toBe(true);
    }
    // reminder_pre desemboca en la bifurcación link/instrucciones.
    const pre = nodes.find((n) => n.node_key === "reminder_pre")!;
    expect(pre.node_type).toBe("send_message");
    expect(pre.config.next_node_key).toBe("check_link");
    // check_link: var payment_url present → send_link; ausente → instrucciones.
    const check = nodes.find((n) => n.node_key === "check_link")!;
    expect(check.node_type).toBe("condition");
    expect(check.config.subject_key).toBe("payment_url");
    expect(check.config.operator).toBe("present");
    expect(check.config.true_next).toBe("send_link");
    expect(check.config.false_next).toBe("send_instructions");
  });

  it("el mensaje con link interpola {{vars.payment_url}} (el engine sustituye desde flow_runs.vars)", () => {
    const nodes = nodesOf(SLUG);
    expect(textOf(nodes, "send_link")).toContain("{{vars.payment_url}}");
  });

  it("copy cálido, no agresivo: sin amenazas ni lenguaje de cobro jurídico", () => {
    const nodes = nodesOf(SLUG);
    const allCopy = nodes
      .filter((n) => n.node_type === "send_message")
      .map((n) => String(n.config.text ?? ""))
      .join("\n")
      .toLowerCase();
    expect(allCopy).not.toMatch(
      /(lawsuit|legal action|attorney|debt collector|court|seize|embargo|blacklist|final notice|immediate action)/,
    );
    // Tono: los mensajes de seguimiento invitan a responder/conversar.
    expect(textOf(nodes, "follow_up_1").toLowerCase()).toMatch(/reply/);
    expect(textOf(nodes, "follow_up_3").toLowerCase()).toMatch(/reply/);
  });
});

describe("no-regresión: todas las plantillas del registry", () => {
  it.each(listFlowTemplates().map((t) => [t.slug, t] as const))(
    "%s pasa validateFlowForActivation sin errores",
    (_slug, tpl) => {
      expect(validate(tpl).filter((i) => i.severity === "error")).toEqual([]);
    },
  );
});
