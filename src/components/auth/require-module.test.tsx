/**
 * `<RequireModule module="…">` — espejo cliente de `requireModule`
 * (server). Contrato: FAIL-CLOSED. Mientras la suscripción no se
 * resolvió (o la fetch falla), renderiza el fallback y NUNCA los
 * children — igual que `RequireRole` con `profileLoading`.
 *
 * `renderToStaticMarkup` no corre effects: el markup inicial es
 * exactamente el estado "aún no sabemos" que debe ser cerrado.
 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { RequireModule } from "./require-module";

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
