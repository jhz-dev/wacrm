/**
 * `<RequireModule module="…">` — espejo cliente de `requireModule`
 * (server). Contrato: FAIL-CLOSED. Mientras la suscripción no se
 * resolvió (o la fetch falla), renderiza el fallback y NUNCA los
 * children — igual que `RequireRole` con `profileLoading`.
 *
 * `renderToStaticMarkup` no corre effects: el markup inicial es
 * exactamente el estado "aún no sabemos" que debe ser cerrado.
 *
 * `resolveModuleGrant` es la pura decisión de concesión (fix F1): debe
 * aplicar la MISMA regla que el gate server (`account_has_module`, 061)
 * — conceder solo con suscripción viva, no solo porque el módulo esté
 * en el array del plan.
 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { RequireModule, resolveModuleGrant } from "./require-module";

describe("RequireModule (cliente)", () => {
  it("no revela los children antes de resolver la suscripción", () => {
    const html = renderToStaticMarkup(
      <RequireModule module="dian" fallback={<span>bloqueado</span>}>
        <span>contenido-gated</span>
      </RequireModule>,
    );
    expect(html).toContain("bloqueado");
    expect(html).not.toContain("contenido-gated");
  });

  it("el fallback por defecto es null (el slot no revela contenido)", () => {
    const html = renderToStaticMarkup(
      <RequireModule module="collections">
        <span>contenido-gated</span>
      </RequireModule>,
    );
    expect(html).toBe("");
  });
});

const NOW = new Date("2026-12-10T12:00:00Z");

function payload(
  status: string,
  trialEndsAt: string | null,
  modules: string[] = ["crm_ai", "collections"],
) {
  return { subscription: { status, trialEndsAt, plan: { modules } } };
}

describe("resolveModuleGrant — misma regla que account_has_module (F1)", () => {
  it("status active + módulo en el plan → concede", () => {
    expect(resolveModuleGrant(payload("active", null), "collections", NOW)).toBe(
      true,
    );
  });

  it("status trialing con trial NO vencido → concede", () => {
    expect(
      resolveModuleGrant(
        payload("trialing", "2026-12-30T00:00:00Z"),
        "collections",
        NOW,
      ),
    ).toBe(true);
  });

  it("status past_due + módulo en el plan → NIEGA (el bug F1)", () => {
    expect(
      resolveModuleGrant(payload("past_due", null), "collections", NOW),
    ).toBe(false);
  });

  it("status canceled + módulo en el plan → NIEGA", () => {
    expect(
      resolveModuleGrant(payload("canceled", null), "collections", NOW),
    ).toBe(false);
  });

  it("status trialing con trial VENCIDO → NIEGA", () => {
    expect(
      resolveModuleGrant(
        payload("trialing", "2026-12-01T00:00:00Z"),
        "collections",
        NOW,
      ),
    ).toBe(false);
  });

  it("módulo ausente del plan → NIEGA aunque la suscripción esté viva", () => {
    expect(resolveModuleGrant(payload("active", null), "dian", NOW)).toBe(false);
  });

  it("sin suscripción (null) → NIEGA", () => {
    expect(resolveModuleGrant({ subscription: null }, "collections", NOW)).toBe(
      false,
    );
  });

  it("payload vacío / fetch fallida → NIEGA", () => {
    expect(resolveModuleGrant(null, "collections", NOW)).toBe(false);
    expect(resolveModuleGrant(undefined, "collections", NOW)).toBe(false);
  });

  it("trialing sin trialEndsAt parseable → NIEGA (fail-closed)", () => {
    expect(
      resolveModuleGrant(payload("trialing", null), "collections", NOW),
    ).toBe(false);
    expect(
      resolveModuleGrant(payload("trialing", "no-una-fecha"), "collections", NOW),
    ).toBe(false);
  });

  it("trialing con trial que vence exactamente ahora → NIEGA (no es > now)", () => {
    expect(
      resolveModuleGrant(
        payload("trialing", NOW.toISOString()),
        "collections",
        NOW,
      ),
    ).toBe(false);
  });
});
