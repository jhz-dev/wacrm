import { describe, expect, it } from "vitest";
import { collectVariableSlots } from "./template-slots";

describe("collectVariableSlots", () => {
  it("collects positional body variables in numeric order", () => {
    expect(
      collectVariableSlots({
        body_text: "Hola {{1}}, tu pedido de {{2}} está listo.",
      }),
    ).toEqual({ bodyVars: ["1", "2"], headerVar: null, urlButtonSlots: [] });
  });

  it("collects named body variables sorted by name", () => {
    expect(
      collectVariableSlots({
        body_text: "Hola {{customer_name}}, pedido {{order_summary}}",
      }),
    ).toEqual({
      bodyVars: ["customer_name", "order_summary"],
      headerVar: null,
      urlButtonSlots: [],
    });
  });

  it("collects a text header variable and URL button suffixes", () => {
    expect(
      collectVariableSlots({
        body_text: "Hola {{1}}",
        header_type: "text",
        header_content: "Pedido {{1}}",
        buttons: [
          { type: "URL", text: "Ver pedido", url: "https://example.test/o/{{1}}" },
          { type: "QUICK_REPLY", text: "Ok", url: null },
          { type: "URL", text: null, url: "https://example.test/fixed" },
        ],
      }),
    ).toEqual({
      bodyVars: ["1"],
      headerVar: "1",
      urlButtonSlots: [
        { index: 0, text: "Ver pedido", url: "https://example.test/o/{{1}}" },
      ],
    });
  });

  it("ignores media headers and templates without variables", () => {
    expect(
      collectVariableSlots({
        body_text: "Tu pedido está listo",
        header_type: "image",
        header_content: "{{1}}",
        buttons: [],
      }),
    ).toEqual({ bodyVars: [], headerVar: null, urlButtonSlots: [] });
  });
});
