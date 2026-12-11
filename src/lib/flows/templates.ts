/**
 * Starter flow templates.
 *
 * Three pre-canned flows users can clone with one click instead of
 * building from scratch. Each template is a plain JS object describing
 * the same shape `/api/flows` PUT accepts — name, trigger config,
 * entry_node_id, fallback_policy, nodes[] — keyed by a stable
 * `slug`.
 *
 * The clone path (`/api/flows` POST with `template_slug`) creates a
 * NEW flow_row + flow_nodes rows for the user. `node_key`s are kept
 * verbatim (they're stable strings, not UUIDs, so cloning never
 * needs to rewrite edge references).
 *
 * Choosing a single static module over a DB-backed gallery for v1
 * because: (a) the set is small and changes with code releases, not
 * data; (b) keeps templates portable across self-hosted instances
 * without migrations; (c) editing in source is the lowest-friction
 * way to add the next template.
 */

import type {
  CollectInputNodeConfig,
  ConditionNodeConfig,
  HandoffNodeConfig,
  KeywordTriggerConfig,
  SendButtonsNodeConfig,
  SendListNodeConfig,
  SendMessageNodeConfig,
  StartNodeConfig,
} from "./types";
import { getT } from "@/lib/i18n/translate";

export type FlowTemplateNodeType =
  | "start"
  | "send_message"
  | "send_buttons"
  | "send_list"
  | "collect_input"
  | "condition"
  | "set_tag"
  | "handoff"
  | "end";

export interface FlowTemplateNode {
  node_key: string;
  node_type: FlowTemplateNodeType;
  config:
    | StartNodeConfig
    | SendMessageNodeConfig
    | SendButtonsNodeConfig
    | SendListNodeConfig
    | CollectInputNodeConfig
    | ConditionNodeConfig
    | HandoffNodeConfig
    | Record<string, unknown>;
}

export interface FlowTemplate {
  slug: string;
  name: string;
  description: string;
  /** Used by the gallery to surface a relevant icon. lucide-react name. */
  icon:
    | "MessageSquare"
    | "HelpCircle"
    | "UserPlus"
    | "Banknote"
    | "Dumbbell"
    | "GraduationCap"
    | "Stethoscope"
    | "ShoppingBag";
  trigger_type: "keyword" | "first_inbound_message" | "manual";
  trigger_config: KeywordTriggerConfig | Record<string, unknown>;
  entry_node_id: string;
  nodes: FlowTemplateNode[];
}

const t = getT("StarterFlows");

/** Comma-separated keyword list from the catalogue → trimmed array. */
function keywords(key: string): string[] {
  return t(key)
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
}

// ============================================================
// 1. Welcome menu — the example from the owner's brief
// ============================================================
const WELCOME_MENU: FlowTemplate = {
  slug: "welcome_menu",
  name: t("welcome_menu.name"),
  description: t("welcome_menu.description"),
  icon: "MessageSquare",
  trigger_type: "keyword",
  trigger_config: { keywords: keywords("welcome_menu.keywords"), match_type: "contains" },
  entry_node_id: "start",
  nodes: [
    {
      node_key: "start",
      node_type: "start",
      config: { next_node_key: "welcome" },
    },
    {
      node_key: "welcome",
      node_type: "send_buttons",
      config: {
        text: t("welcome_menu.text"),
        footer_text: t("welcome_menu.footer"),
        buttons: [
          {
            reply_id: "existing",
            title: t("welcome_menu.existingButton"),
            next_node_key: "existing_handoff",
          },
          {
            reply_id: "new",
            title: t("welcome_menu.newButton"),
            next_node_key: "new_handoff",
          },
        ],
      } as SendButtonsNodeConfig,
    },
    {
      node_key: "existing_handoff",
      node_type: "handoff",
      config: {
        note: t("welcome_menu.existingNote"),
      } as HandoffNodeConfig,
    },
    {
      node_key: "new_handoff",
      node_type: "handoff",
      config: {
        note: t("welcome_menu.newNote"),
      } as HandoffNodeConfig,
    },
  ],
};

// ============================================================
// 2. FAQ bot — list-message answers, fully automated
// ============================================================
const FAQ_BOT: FlowTemplate = {
  slug: "faq_bot",
  name: t("faq_bot.name"),
  description: t("faq_bot.description"),
  icon: "HelpCircle",
  trigger_type: "keyword",
  trigger_config: {
    keywords: keywords("faq_bot.keywords"),
    match_type: "contains",
  },
  entry_node_id: "start",
  nodes: [
    {
      node_key: "start",
      node_type: "start",
      config: { next_node_key: "topics" },
    },
    {
      node_key: "topics",
      node_type: "send_list",
      config: {
        text: t("faq_bot.text"),
        button_label: t("faq_bot.buttonLabel"),
        sections: [
          {
            title: t("faq_bot.commonSection"),
            rows: [
              {
                reply_id: "hours",
                title: t("faq_bot.hoursRow"),
                next_node_key: "answer_hours",
              },
              {
                reply_id: "pricing",
                title: t("faq_bot.pricingRow"),
                next_node_key: "answer_pricing",
              },
              {
                reply_id: "refunds",
                title: t("faq_bot.refundsRow"),
                next_node_key: "answer_refunds",
              },
            ],
          },
          {
            title: t("faq_bot.otherSection"),
            rows: [
              {
                reply_id: "human",
                title: t("faq_bot.humanRow"),
                next_node_key: "human_handoff",
              },
            ],
          },
        ],
      } as SendListNodeConfig,
    },
    {
      node_key: "answer_hours",
      node_type: "send_message",
      config: {
        text: t("faq_bot.hoursAnswer"),
        next_node_key: "end",
      } as SendMessageNodeConfig,
    },
    {
      node_key: "answer_pricing",
      node_type: "send_message",
      config: {
        text: t("faq_bot.pricingAnswer"),
        next_node_key: "end",
      } as SendMessageNodeConfig,
    },
    {
      node_key: "answer_refunds",
      node_type: "send_message",
      config: {
        text: t("faq_bot.refundsAnswer"),
        next_node_key: "end",
      } as SendMessageNodeConfig,
    },
    {
      node_key: "human_handoff",
      node_type: "handoff",
      config: {
        note: t("faq_bot.humanNote"),
      } as HandoffNodeConfig,
    },
    {
      node_key: "end",
      node_type: "end",
      config: {},
    },
  ],
};

// ============================================================
// 3. Lead capture — collect_input chain, ends in a handoff
// ============================================================
const LEAD_CAPTURE: FlowTemplate = {
  slug: "lead_capture",
  name: t("lead_capture.name"),
  description: t("lead_capture.description"),
  icon: "UserPlus",
  trigger_type: "first_inbound_message",
  trigger_config: {},
  entry_node_id: "start",
  nodes: [
    {
      node_key: "start",
      node_type: "start",
      config: { next_node_key: "intro" },
    },
    {
      node_key: "intro",
      node_type: "send_message",
      config: {
        text: t("lead_capture.intro"),
        next_node_key: "ask_name",
      } as SendMessageNodeConfig,
    },
    {
      node_key: "ask_name",
      node_type: "collect_input",
      config: {
        prompt_text: t("lead_capture.askName"),
        var_key: "name",
        next_node_key: "ask_email",
      } as CollectInputNodeConfig,
    },
    {
      node_key: "ask_email",
      node_type: "collect_input",
      config: {
        prompt_text: t("lead_capture.askEmail", { name: "{{vars.name}}" }),
        var_key: "email",
        next_node_key: "ask_company",
      } as CollectInputNodeConfig,
    },
    {
      node_key: "ask_company",
      node_type: "collect_input",
      config: {
        prompt_text: t("lead_capture.askCompany"),
        var_key: "company",
        next_node_key: "handoff",
      } as CollectInputNodeConfig,
    },
    {
      node_key: "handoff",
      node_type: "handoff",
      config: {
        note: t("lead_capture.handoffNote", {
          name: "{{vars.name}}",
          email: "{{vars.email}}",
          company: "{{vars.company}}",
        }),
      } as HandoffNodeConfig,
    },
  ],
};

// ============================================================
// 4. Cobranza (M4) — payment reminders under Ley 2300/2023
// ============================================================
/**
 * Journey de cobranza de tono cálido (nada de lenguaje jurídico ni
 * amenazas — la Ley 2300 de 2023 también prohíbe la cobranza
 * intimidatoria):
 *
 *   1. Guarda "stop si deal won": si vars.deal_status === 'won', end.
 *   2. Recordatorio pre-vencimiento (día -2 del vencimiento).
 *   3. Envío del payment link existente (vars.payment_url) o, si no
 *      hay link, mensaje con instrucciones de pago.
 *   4. Follow-ups post-vencimiento (día +1 y +3), cada uno precedido
 *      por su propia guarda de deal won.
 *
 * IMPORTANTE — el engine de flows NO tiene nodos de delay: la
 * temporización real (día -2, +1, +3) la calcula
 * `scheduleCollectionReminders` (src/lib/collections/reminders.ts) con
 * `nextLegalSlot` — ventana legal lun-vie 7:00-19:00, sáb 8:00-15:00,
 * America/Bogota — y la ejecuta vía `automation_pending_executions` +
 * el cron de automations. Esta plantilla es la estructura de copy y
 * guardas que la galería permite clonar; ejecutada a mano envía la
 * secuencia completa en un solo paso (cada send_message auto-avanza).
 */
const COLLECTIONS_REMINDER: FlowTemplate = {
  slug: "collections_reminder",
  name: t("collections_reminder.name"),
  description: t("collections_reminder.description"),
  icon: "Banknote",
  trigger_type: "manual",
  trigger_config: {},
  entry_node_id: "start",
  nodes: [
    {
      node_key: "start",
      node_type: "start",
      config: { next_node_key: "check_won_pre" },
    },
    {
      node_key: "check_won_pre",
      node_type: "condition",
      config: {
        subject: "var",
        subject_key: "deal_status",
        operator: "equals",
        value: "won",
        true_next: "end_won",
        false_next: "reminder_pre",
      } as ConditionNodeConfig,
    },
    {
      node_key: "reminder_pre",
      node_type: "send_message",
      config: {
        // Los literales {{vars.*}} viajan como VALORES ICU — el molde de
        // lead_capture.askEmail: el parser ICU rechaza llaves crudas en
        // el mensaje (ver docstring de src/lib/i18n/translate.ts).
        text: t("collections_reminder.reminderPre", {
          dealTitle: "{{vars.deal_title}}",
          dueDate: "{{vars.due_date}}",
        }),
        next_node_key: "check_link",
      } as SendMessageNodeConfig,
    },
    {
      node_key: "check_link",
      node_type: "condition",
      config: {
        subject: "var",
        subject_key: "payment_url",
        operator: "present",
        true_next: "send_link",
        false_next: "send_instructions",
      } as ConditionNodeConfig,
    },
    {
      node_key: "send_link",
      node_type: "send_message",
      config: {
        text: t("collections_reminder.linkMessage", {
          paymentUrl: "{{vars.payment_url}}",
        }),
        next_node_key: "check_won_followups",
      } as SendMessageNodeConfig,
    },
    {
      node_key: "send_instructions",
      node_type: "send_message",
      config: {
        text: t("collections_reminder.instructionsMessage"),
        next_node_key: "check_won_followups",
      } as SendMessageNodeConfig,
    },
    {
      node_key: "check_won_followups",
      node_type: "condition",
      config: {
        subject: "var",
        subject_key: "deal_status",
        operator: "equals",
        value: "won",
        true_next: "end_won",
        false_next: "follow_up_1",
      } as ConditionNodeConfig,
    },
    {
      node_key: "follow_up_1",
      node_type: "send_message",
      config: {
        text: t("collections_reminder.followUp1", {
          dealTitle: "{{vars.deal_title}}",
        }),
        next_node_key: "check_won_final",
      } as SendMessageNodeConfig,
    },
    {
      node_key: "check_won_final",
      node_type: "condition",
      config: {
        subject: "var",
        subject_key: "deal_status",
        operator: "equals",
        value: "won",
        true_next: "end_won",
        false_next: "follow_up_3",
      } as ConditionNodeConfig,
    },
    {
      node_key: "follow_up_3",
      node_type: "send_message",
      config: {
        text: t("collections_reminder.followUp3", {
          dealTitle: "{{vars.deal_title}}",
        }),
        next_node_key: "end_done",
      } as SendMessageNodeConfig,
    },
    {
      node_key: "end_won",
      node_type: "end",
      config: {},
    },
    {
      node_key: "end_done",
      node_type: "end",
      config: {},
    },
  ],
};

// ============================================================
// 5-8. Verticales (T4.5) — recordatorios por rubro del ICP
// ============================================================
/**
 * Cuatro plantillas con el MOLDE EXACTO de collections_reminder:
 * trigger manual (las dispara el agente o el scheduler, nunca un
 * keyword del cliente), guarda "stop si ya está resuelto" antes de
 * cada envío, bifurcación link/instrucciones y follow-up cálido.
 *
 * Como el engine de flows NO tiene nodos de delay, la temporización
 * real la pone quien agenda la corrida (automations / scheduler) vía
 * `automation_pending_executions`; la plantilla aporta la estructura
 * de copy + guardas clonable desde la galería. Cada vertical define:
 *
 *   - la var de guarda y su valor "ya resuelto" (membresía al día,
 *     asistencia/cita confirmada, compra hecha) — si la corrida ve ese
 *     estado, termina en `end_skipped` sin molestar al cliente;
 *   - la var opcional de link (renovación/reserva/confirmación/
 *     producto) — presente ⇒ se envía el link, ausente ⇒ instrucciones
 *     por chat.
 *
 * Los literales {{vars.*}} viajan como VALORES ICU (el molde de
 * lead_capture.askEmail): el parser ICU rechaza llaves crudas en el
 * mensaje (ver docstring de src/lib/i18n/translate.ts).
 */
interface VerticalSpec {
  slug: string;
  icon: FlowTemplate["icon"];
  /** Var de la guarda "stop si ya resuelto" y su valor de corte. */
  doneVar: string;
  doneValue: string;
  /** Var opcional del link; ausente ⇒ rama de instrucciones. */
  linkVar: string;
  /** Valores ICU por mensaje (nombres → literales {{vars.*}}). */
  reminderVars: Record<string, string>;
  followUpVars: Record<string, string>;
}

function buildVerticalTemplate(spec: VerticalSpec): FlowTemplate {
  const { slug, doneVar, doneValue, linkVar } = spec;
  const doneGate = (key: string, falseNext: string): FlowTemplateNode => ({
    node_key: key,
    node_type: "condition",
    config: {
      subject: "var",
      subject_key: doneVar,
      operator: "equals",
      value: doneValue,
      true_next: "end_skipped",
      false_next: falseNext,
    } as ConditionNodeConfig,
  });
  return {
    slug,
    name: t(`${slug}.name`),
    description: t(`${slug}.description`),
    icon: spec.icon,
    trigger_type: "manual",
    trigger_config: {},
    entry_node_id: "start",
    nodes: [
      {
        node_key: "start",
        node_type: "start",
        config: { next_node_key: "check_done_pre" },
      },
      doneGate("check_done_pre", "reminder"),
      {
        node_key: "reminder",
        node_type: "send_message",
        config: {
          text: t(`${slug}.reminder`, spec.reminderVars),
          next_node_key: "check_link",
        } as SendMessageNodeConfig,
      },
      {
        node_key: "check_link",
        node_type: "condition",
        config: {
          subject: "var",
          subject_key: linkVar,
          operator: "present",
          true_next: "send_link",
          false_next: "send_instructions",
        } as ConditionNodeConfig,
      },
      {
        node_key: "send_link",
        node_type: "send_message",
        config: {
          text: t(`${slug}.linkMessage`, { [camel(linkVar)]: `{{vars.${linkVar}}}` }),
          next_node_key: "check_done_followup",
        } as SendMessageNodeConfig,
      },
      {
        node_key: "send_instructions",
        node_type: "send_message",
        config: {
          text: t(`${slug}.instructionsMessage`),
          next_node_key: "check_done_followup",
        } as SendMessageNodeConfig,
      },
      doneGate("check_done_followup", "follow_up"),
      {
        node_key: "follow_up",
        node_type: "send_message",
        config: {
          text: t(`${slug}.followUp`, spec.followUpVars),
          next_node_key: "end_done",
        } as SendMessageNodeConfig,
      },
      {
        node_key: "end_skipped",
        node_type: "end",
        config: {},
      },
      {
        node_key: "end_done",
        node_type: "end",
        config: {},
      },
    ],
  };
}

/** snake_case → camelCase para los nombres de argumentos ICU. */
function camel(snake: string): string {
  return snake.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

const vars = (...names: [string, string][]): Record<string, string> =>
  Object.fromEntries(names.map(([arg, v]) => [arg, `{{vars.${v}}}`]));

const VERTICAL_GYM: FlowTemplate = buildVerticalTemplate({
  slug: "vertical_gym",
  icon: "Dumbbell",
  doneVar: "membership_status",
  doneValue: "al_dia",
  linkVar: "renewal_url",
  reminderVars: vars(
    ["memberName", "member_name"],
    ["planName", "plan_name"],
    ["renewalDate", "renewal_date"],
  ),
  followUpVars: vars(
    ["memberName", "member_name"],
    ["planName", "plan_name"],
  ),
});

const VERTICAL_CLASSES: FlowTemplate = buildVerticalTemplate({
  slug: "vertical_classes",
  icon: "GraduationCap",
  doneVar: "attendance_status",
  doneValue: "confirmado",
  linkVar: "booking_url",
  reminderVars: vars(
    ["studentName", "student_name"],
    ["className", "class_name"],
    ["classTime", "class_time"],
  ),
  followUpVars: vars(
    ["studentName", "student_name"],
    ["className", "class_name"],
    ["classTime", "class_time"],
  ),
});

const VERTICAL_CLINIC: FlowTemplate = buildVerticalTemplate({
  slug: "vertical_clinic",
  icon: "Stethoscope",
  doneVar: "appointment_status",
  doneValue: "confirmada",
  linkVar: "confirmation_url",
  reminderVars: vars(
    ["patientName", "patient_name"],
    ["appointmentDate", "appointment_date"],
    ["appointmentTime", "appointment_time"],
  ),
  followUpVars: vars(
    ["patientName", "patient_name"],
    ["appointmentDate", "appointment_date"],
  ),
});

const VERTICAL_SHOP: FlowTemplate = buildVerticalTemplate({
  slug: "vertical_shop",
  icon: "ShoppingBag",
  doneVar: "purchase_status",
  doneValue: "comprado",
  linkVar: "product_url",
  reminderVars: vars(
    ["customerName", "customer_name"],
    ["productName", "product_name"],
  ),
  followUpVars: vars(
    ["customerName", "customer_name"],
    ["productName", "product_name"],
  ),
});

// ============================================================
// Registry
// ============================================================

const TEMPLATES: Record<string, FlowTemplate> = {
  welcome_menu: WELCOME_MENU,
  faq_bot: FAQ_BOT,
  lead_capture: LEAD_CAPTURE,
  collections_reminder: COLLECTIONS_REMINDER,
  vertical_gym: VERTICAL_GYM,
  vertical_classes: VERTICAL_CLASSES,
  vertical_clinic: VERTICAL_CLINIC,
  vertical_shop: VERTICAL_SHOP,
};

export function getFlowTemplate(slug: string): FlowTemplate | null {
  return TEMPLATES[slug] ?? null;
}

export function listFlowTemplates(): FlowTemplate[] {
  return Object.values(TEMPLATES);
}
