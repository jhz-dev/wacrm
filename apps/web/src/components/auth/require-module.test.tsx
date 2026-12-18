/**
 * `<RequireModule module="…">` — gate cliente por módulo, espejo
 * cliente de `requireModule` (server). Contrato: FAIL-CLOSED.
 *
 * Mientras el snapshot compartido de `FeatureFlagsProvider` carga,
 * renderiza `loadingFallback` (placeholder neutro) y NUNCA children.
 * Una vez resuelto, concede `children` solo si `features[module]` es
 * true; si no, `fallback`. La fuente es el snapshot preloaded por el
 * layout del dashboard, así no hay fetch por gate.
 */
import React from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { FeatureFlagsProvider } from "@/components/providers/feature-flags-provider";
import { RequireModule } from "./require-module";

describe("RequireModule (cliente)", () => {
  it("mientras carga no revela children y muestra el loadingFallback", () => {
    const html = renderToStaticMarkup(
      <RequireModule
        module="dian"
        loadingFallback={<span>cargando-gate</span>}
        fallback={<span>bloqueado</span>}
      >
        <span>contenido-gated</span>
      </RequireModule>,
    );
    expect(html).toContain("cargando-gate");
    expect(html).not.toContain("bloqueado");
    expect(html).not.toContain("contenido-gated");
  });

  it("sin loadingFallback el estado de carga es null (fail-closed)", () => {
    const html = renderToStaticMarkup(
      <RequireModule module="collections">
        <span>contenido-gated</span>
      </RequireModule>,
    );
    expect(html).toBe("");
  });

  it("con snapshot precargado y módulo concedido → renderiza children", () => {
    const html = renderToStaticMarkup(
      <FeatureFlagsProvider initialFeatures={{ dian: true }}>
        <RequireModule module="dian" fallback={<span>bloqueado</span>}>
          <span>contenido-gated</span>
        </RequireModule>
      </FeatureFlagsProvider>,
    );
    expect(html).toContain("contenido-gated");
    expect(html).not.toContain("bloqueado");
  });

  it("con snapshot precargado y módulo ausente/denegado → renderiza fallback", () => {
    const denied = renderToStaticMarkup(
      <FeatureFlagsProvider initialFeatures={{ dian: false }}>
        <RequireModule module="dian" fallback={<span>bloqueado</span>}>
          <span>contenido-gated</span>
        </RequireModule>
      </FeatureFlagsProvider>,
    );
    expect(denied).toContain("bloqueado");
    expect(denied).not.toContain("contenido-gated");

    const missing = renderToStaticMarkup(
      <FeatureFlagsProvider initialFeatures={{ scheduling: true }}>
        <RequireModule module="dian" fallback={<span>bloqueado</span>}>
          <span>contenido-gated</span>
        </RequireModule>
      </FeatureFlagsProvider>,
    );
    expect(missing).toContain("bloqueado");
    expect(missing).not.toContain("contenido-gated");
  });
});
