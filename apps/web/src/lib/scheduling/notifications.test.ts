import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  sendMessageToConversation: vi.fn(),
}));

vi.mock("@/lib/whatsapp/send-message", () => ({
  sendMessageToConversation: h.sendMessageToConversation,
}));

import {
  buildBookingConfirmationMessage,
  buildCancelConfirmationMessage,
  buildRescheduleConfirmationMessage,
  formatAppointmentLocalLabel,
  sendSchedulingMessage,
} from "./notifications";

const STARTS = "2026-12-19T14:00:00.000Z"; // 09:00 Bogota

beforeEach(() => {
  h.sendMessageToConversation.mockReset();
  h.sendMessageToConversation.mockResolvedValue({
    messageId: "m-1",
    whatsappMessageId: "wamid.out-1",
  });
});

describe("scheduling notifications — mensajes determinísticos", () => {
  it("formatea la hora local con zona y día de semana", () => {
    expect(formatAppointmentLocalLabel(STARTS, "America/Bogota")).toBe(
      "2026-12-19 09:00 (sábado)",
    );
  });

  it("confirmación de reserva incluye servicio, staff, hora local/tz, precio y política", () => {
    const text = buildBookingConfirmationMessage({
      serviceName: "Corte de cabello",
      staffName: "Ana Gómez",
      startsAt: STARTS,
      timezone: "America/Bogota",
      priceCents: 5_000_000,
      policyText: "Cancela con 2 horas.",
      status: "confirmed",
    });
    expect(text).toContain("confirmada");
    expect(text).toContain("Corte de cabello");
    expect(text).toContain("Ana Gómez");
    expect(text).toContain("2026-12-19 09:00");
    expect(text).toContain("America/Bogota");
    expect(text).toContain("50");
    expect(text).toContain("Cancela con 2 horas.");
  });

  it("pending_payment incluye instrucción de pago del abono", () => {
    const text = buildBookingConfirmationMessage({
      serviceName: "Corte",
      staffName: "Ana",
      startsAt: STARTS,
      timezone: "America/Bogota",
      status: "pending_payment",
    });
    expect(text).toMatch(/pendiente de pago/i);
    expect(text).toMatch(/paga el abono/i);
  });

  it("incluye el link del portal self-service en confirmación y reagendado", () => {
    const booking = buildBookingConfirmationMessage({
      serviceName: "Corte",
      staffName: "Ana",
      startsAt: STARTS,
      timezone: "America/Bogota",
      portalUrl: "https://chatteo.test/b/signed.token",
    });
    expect(booking).toContain("Gestiona tu cita: https://chatteo.test/b/signed.token");

    const rescheduled = buildRescheduleConfirmationMessage({
      serviceName: "Corte",
      staffName: "Ana",
      startsAt: STARTS,
      previousStartsAt: "2026-12-18T14:00:00.000Z",
      timezone: "America/Bogota",
      portalUrl: "https://chatteo.test/b/signed.token",
    });
    expect(rescheduled).toContain(
      "Gestiona tu cita: https://chatteo.test/b/signed.token",
    );

    const withoutLink = buildBookingConfirmationMessage({
      serviceName: "Corte",
      staffName: "Ana",
      startsAt: STARTS,
      timezone: "America/Bogota",
      portalUrl: null,
    });
    expect(withoutLink).not.toContain("Gestiona tu cita");
  });

  it("reagendada muestra horario nuevo y anterior", () => {
    const text = buildRescheduleConfirmationMessage({
      serviceName: "Corte",
      staffName: "Ana",
      startsAt: "2026-12-20T15:00:00.000Z",
      previousStartsAt: STARTS,
      timezone: "America/Bogota",
    });
    expect(text).toMatch(/reagendada/i);
    expect(text).toContain("2026-12-20 10:00");
    expect(text).toContain("2026-12-19 09:00");
  });

  it("cancelada incluye servicio y horario", () => {
    const text = buildCancelConfirmationMessage({
      serviceName: "Corte",
      staffName: "Ana",
      startsAt: STARTS,
      timezone: "America/Bogota",
    });
    expect(text).toMatch(/cancelada/i);
    expect(text).toContain("Corte");
    expect(text).toContain("2026-12-19 09:00");
  });
});

describe("sendSchedulingMessage — best-effort", () => {
  it("envía texto al chat con senderId y devuelve true", async () => {
    const db = {} as never;
    const ok = await sendSchedulingMessage({
      db,
      accountId: "acct-1",
      conversationId: "conv-1",
      senderUserId: "user-1",
      text: "Hola",
    });
    expect(ok).toBe(true);
    expect(h.sendMessageToConversation).toHaveBeenCalledWith(db, "acct-1", {
      conversationId: "conv-1",
      messageType: "text",
      contentText: "Hola",
      senderId: "user-1",
      bypassConversationQuota: true,
    });
  });

  it("passes bypassConversationQuota false when the AI tool opts out", async () => {
    const db = {} as never;
    const ok = await sendSchedulingMessage({
      db,
      accountId: "acct-1",
      conversationId: "conv-1",
      senderUserId: "user-1",
      text: "Hola",
      bypassConversationQuota: false,
    });
    expect(ok).toBe(true);
    expect(h.sendMessageToConversation).toHaveBeenCalledWith(
      db,
      "acct-1",
      expect.objectContaining({ bypassConversationQuota: false }),
    );
  });

  it("sin conversationId no llama a Meta y devuelve false", async () => {
    const ok = await sendSchedulingMessage({
      db: {} as never,
      accountId: "acct-1",
      conversationId: "   ",
      senderUserId: "user-1",
      text: "Hola",
    });
    expect(ok).toBe(false);
    expect(h.sendMessageToConversation).not.toHaveBeenCalled();
  });

  it("fallo de Meta → false, log solo ids/código sin texto ni PII", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    h.sendMessageToConversation.mockRejectedValue(
      Object.assign(new Error("fallo con teléfono 3001234567"), {
        code: "meta_error",
      }),
    );
    const ok = await sendSchedulingMessage({
      db: {} as never,
      accountId: "acct-1",
      conversationId: "conv-1",
      senderUserId: "user-1",
      text: "MENSAJE_CON_PHI",
    });
    expect(ok).toBe(false);
    const logged = log.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain("meta_error");
    expect(logged).not.toContain("MENSAJE_CON_PHI");
    expect(logged).not.toContain("3001234567");
    log.mockRestore();
  });
});
