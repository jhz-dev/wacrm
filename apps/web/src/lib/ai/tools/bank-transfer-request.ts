// ============================================================
// tools/bank-transfer-request — the `create_bank_transfer_request`
// AI tool (manual-payments Slice 1).
//
// Same contract as tools/payment-link:
//   - tool name check (hallucination guard),
//   - argument validation with the SAME amount cap/parser as routes,
//   - server-side fail-closed gating: flag
//     `payments_bank_transfer_enabled` AND feature
//     `payments.bank_transfer`,
//   - per-turn deterministic requestId (account + wamid/conversation +
//     contact + amount + concept) so retries replay the same request,
//   - hasNewerInbound stale-turn guard,
//   - createManualPaymentRequest with sendToChat:true using the
//     account's default/oldest bank account.
//
// Expected failures ALWAYS return {ok:false, error:<ES>} (never throw).
// ============================================================

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  createManualPaymentRequest,
  formatCopFromCents,
  type ManualPaymentFailure,
} from "@/lib/payments/manual-payments";
import { bankTransferEnabledForAccount } from "@/lib/payments/gate";
import {
  MANUAL_PAYMENT_CONCEPT_MAX,
  MAX_AMOUNT_CENTS,
  parseManualAmountCents,
} from "@/lib/payments/validation";
import type { ToolDefinition } from "../types";

const DEFAULT_CONCEPT = "Pago por transferencia";

export const BANK_TRANSFER_REQUEST_TOOL: ToolDefinition = {
  name: "create_bank_transfer_request",
  description:
    "Crea una solicitud de pago por transferencia bancaria / Bre-B en pesos colombianos (COP) para el cliente de esta conversación y le envía automáticamente las instrucciones de pago (banco, cuenta, titular, identificación y llave Bre-B si existe) al chat. " +
    "Úsala solo cuando el cliente quiere pagar (o acordó un pago) por transferencia y el monto está claro; no la uses para cotizar ni sin confirmación del monto. " +
    "amount_cents es el monto ENTERO en centavos de peso: 50.000 COP = 5000000. " +
    "Cuando el resultado tenga ok:true, confirma al cliente el monto y que las instrucciones quedaron enviadas al chat. " +
    "Cuando tenga ok:false, comunica el error con brevedad, sin tecnicismos y sin prometer que el cobro se realizó.",
  parameters: {
    type: "object",
    properties: {
      amount_cents: {
        type: "integer",
        description:
          "Monto entero positivo en centavos de peso colombiano (COP). Ejemplo: 50.000 COP = 5000000.",
        minimum: 1,
        maximum: MAX_AMOUNT_CENTS,
      },
      name: {
        type: "string",
        description:
          'Opcional. Concepto del cobro (ej. "Abono de diciembre"). Por defecto "Pago por transferencia".',
      },
    },
    required: ["amount_cents"],
  },
};

export type BankTransferRequestToolResult =
  | {
      ok: true;
      request_id: string;
      monto: string;
      enviado_al_chat: boolean;
    }
  | { ok: false; error: string };

export interface BankTransferRequestToolDeps {
  db: SupabaseClient;
  accountId: string;
  conversationId: string;
  contactId: string;
  senderUserId: string;
  inboundMessageId?: string | null;
  hasNewerInbound?: () => Promise<boolean>;
}

export interface BankTransferRequestIdSeed {
  contactId: string;
  amountCents: number;
  name: string;
}

/** Deterministic UUID-shaped requestId per turn + args. */
export function deriveBankTransferRequestId(
  deps: BankTransferRequestToolDeps,
  seed: BankTransferRequestIdSeed,
): string {
  const turnKey = deps.inboundMessageId?.trim() || `conv:${deps.conversationId}`;
  const material = [
    "create_bank_transfer_request",
    deps.accountId,
    turnKey,
    seed.contactId,
    seed.amountCents,
    seed.name,
  ].join("|");
  const hex = createHash("sha256").update(material).digest("hex").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function failureResult(failure: ManualPaymentFailure): BankTransferRequestToolResult {
  switch (failure.status) {
    case "config_required":
      return {
        ok: false,
        error:
          "No hay una cuenta bancaria configurada para transferencias en este negocio. " +
          "Informa al cliente que el pago por transferencia no está disponible en este momento y ofrece que una persona del equipo lo ayude.",
      };
    case "contact_not_found":
      return {
        ok: false,
        error:
          "El contacto de esta conversación no existe en la cuenta, así que no se creó la solicitud. " +
          "Responde al cliente sin prometer el cobro; una persona del equipo dará seguimiento.",
      };
    case "conversation_not_found":
      return {
        ok: false,
        error:
          "No encontramos la conversación del contacto, así que no se creó la solicitud. " +
          "Responde al cliente sin prometer el cobro.",
      };
    case "deal_not_found":
      return {
        ok: false,
        error:
          "El negocio asociado no existe, así que no se creó la solicitud. Responde al cliente sin prometer el cobro.",
      };
    case "bank_account_not_found":
      return {
        ok: false,
        error:
          "La cuenta bancaria seleccionada ya no está disponible, así que no se creó la solicitud. " +
          "Informa al cliente que una persona del equipo dará seguimiento.",
      };
    case "save_failed":
      return {
        ok: false,
        error:
          "No pudimos guardar la solicitud de pago. Informa al cliente que hubo un problema y que una persona del equipo dará seguimiento; no vuelvas a intentar crear la solicitud.",
      };
    case "invalid_amount":
    case "amount_too_large":
      return {
        ok: false,
        error:
          "El monto es inválido: debe ser un entero positivo en centavos de peso colombiano (COP), " +
          `como máximo ${MAX_AMOUNT_CENTS}. Pide al cliente confirmar el monto correcto.`,
      };
    case "invalid_concept":
      return {
        ok: false,
        error:
          "El concepto del cobro quedó vacío o es demasiado largo. Intenta con un concepto breve.",
      };
    case "invalid_request_id":
      return {
        ok: false,
        error:
          "No pudimos crear la solicitud por un problema interno de identificación. Intenta una vez más; si vuelve a fallar, responde al cliente sin prometer el cobro.",
      };
    default:
      return {
        ok: false,
        error:
          "No pudimos crear la solicitud de pago por un problema interno. Responde al cliente sin prometer el cobro.",
      };
  }
}

export async function executeCreateBankTransferRequest(
  deps: BankTransferRequestToolDeps,
  name: string,
  args: Record<string, unknown>,
): Promise<BankTransferRequestToolResult> {
  if (name !== BANK_TRANSFER_REQUEST_TOOL.name) {
    return {
      ok: false,
      error: `La herramienta "${name}" no existe en este negocio. Responde al cliente sin usar herramientas.`,
    };
  }

  const amountCents = parseManualAmountCents(args.amount_cents);
  if (amountCents === null) {
    return {
      ok: false,
      error:
        "El monto es inválido: amount_cents debe ser un entero positivo en centavos de peso colombiano (COP). " +
        "Ejemplo: 50.000 COP = 5000000. Pide al cliente confirmar el monto correcto.",
    };
  }
  if (amountCents > MAX_AMOUNT_CENTS) {
    return {
      ok: false,
      error:
        "El monto supera el máximo permitido para un solo cobro. " +
        "Sugiere al cliente dividir el cobro en varios pagos.",
    };
  }

  const requestedConcept =
    typeof args.name === "string" ? args.name.trim() : "";
  const concept = (requestedConcept || DEFAULT_CONCEPT).slice(
    0,
    MANUAL_PAYMENT_CONCEPT_MAX,
  );

  let allowed = false;
  try {
    allowed = await bankTransferEnabledForAccount(deps.accountId, {
      userId: deps.senderUserId,
    });
  } catch (err) {
    console.error(
      "[ai tools] bank transfer gate threw in create_bank_transfer_request (fail-closed):",
      err instanceof Error ? err.name : "error",
    );
  }
  if (!allowed) {
    return {
      ok: false,
      error:
        "La transferencia bancaria no está habilitada para este negocio, así que no puedes enviar instrucciones de pago por transferencia. " +
        "Informa al cliente con naturalidad que ese medio de pago no está disponible en este momento y ofrece que una persona del equipo lo ayude.",
    };
  }

  if (deps.hasNewerInbound) {
    let stale = false;
    try {
      stale = await deps.hasNewerInbound();
    } catch (err) {
      console.warn(
        "[ai tools] hasNewerInbound failed in create_bank_transfer_request (continuing):",
        err instanceof Error ? err.name : "error",
      );
    }
    if (stale) {
      return {
        ok: false,
        error:
          "El turno quedó obsoleto: el cliente envió un mensaje más nuevo y por eso NO se creó ninguna solicitud ni se envió nada al chat. " +
          "No menciones el pago por transferencia; responde únicamente a lo que el turno nuevo necesite.",
      };
    }
  }

  const requestId = deriveBankTransferRequestId(deps, {
    contactId: deps.contactId,
    amountCents,
    name: concept,
  });

  const result = await createManualPaymentRequest({
    db: deps.db,
    accountId: deps.accountId,
    userId: deps.senderUserId,
    contactId: deps.contactId,
    conversationId: deps.conversationId,
    amountCents,
    concept,
    requestId,
    sendToChat: true,
  });

  if ("request" in result) {
    return {
      ok: true,
      request_id: result.request.id,
      monto: formatCopFromCents(amountCents),
      enviado_al_chat: result.sent,
    };
  }
  return failureResult(result);
}
