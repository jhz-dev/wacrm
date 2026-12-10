/**
 * /gracias — página pública post-pago (redirect_url de los links de
 * pago BYOA). Sin auth (route group marketing) y NO indexable: es una
 * página transaccional, no contenido de SERP — sobreescribe el
 * index:true del layout de (marketing).
 *
 * next-intl/server solo se resuelve bajo react-server; fuera de ahí
 * exporta stubs que lanzan (ver request.test.ts). El mock reduce
 * getTranslations a un createTranslator sobre el catálogo en (el
 * locale pinneado por vitest.config.ts).
 */
import { describe, expect, it, vi } from "vitest";
import { createTranslator } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";

import enMessages from "@app-messages";

vi.mock("next-intl/server", () => ({
  getTranslations: async (namespace: string) =>
    createTranslator({
      locale: "en",
      messages: enMessages,
      namespace: namespace as never,
    }),
}));

import GraciasPage, { generateMetadata } from "./page";

const thanks = enMessages.Collections.thanks;

describe("GET /gracias (página pública post-pago)", () => {
  it("metadata: robots index:false (transaccional, no SERP)", async () => {
    const meta = await generateMetadata();
    expect(meta.robots).toMatchObject({ index: false, follow: false });
    expect((meta.title as { absolute: string }).absolute).toBe(thanks.title);
    expect(meta.description).toBe(thanks.description);
  });

  it("renderiza el copy ES traducido (catálogo en en tests)", async () => {
    const html = renderToStaticMarkup(await GraciasPage());
    expect(html).toContain(thanks.heading);
    expect(html).toContain(thanks.body);
    expect(html).toContain(thanks.back);
  });
});
