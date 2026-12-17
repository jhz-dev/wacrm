import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";

import esMessages from "../../../../../../messages/es.json";
import { CheckoutChargeDisclosure } from "./charge-disclosure";

function render(interval: "monthly" | "yearly", totalCop: number): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      <CheckoutChargeDisclosure interval={interval} totalCop={totalCop} />
    </NextIntlClientProvider>,
  );
}

describe("CheckoutChargeDisclosure — cobro, renovación e IVA", () => {
  it("mensual: cobro hoy, renovación mensual y nota de IVA", () => {
    const html = render("monthly", 90_000);
    expect(html).toContain(
      "Se cobra hoy $90.000 por 1 mes. Se renueva automáticamente cada mes hasta que canceles.",
    );
    expect(html).toContain(
      "Precios en COP · IVA no aplica (servicio excluido de IVA)",
    );
  });

  it("anual: cobro hoy por 12 meses y renovación anual", () => {
    const html = render("yearly", 990_000);
    expect(html).toContain(
      "Se cobra hoy $990.000 por 12 meses. Se renueva automáticamente cada año hasta que canceles.",
    );
    expect(html).toContain(
      "Precios en COP · IVA no aplica (servicio excluido de IVA)",
    );
  });
});
