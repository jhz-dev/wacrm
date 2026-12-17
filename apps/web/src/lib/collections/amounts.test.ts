/**
 * pesosToCents — conversión de entrada en PESOS (texto libre con
 * separadores ES: punto de miles, coma decimal, espacios) a CENTAVOS
 * COP enteros. Helper puro y total: cualquier entrada inválida → null.
 *
 * Reglas fijadas acá (no flotantes, matemática de strings):
 *   - ',' es el separador decimal; '.' y ' ' son de miles
 *     (convención ES colombiana: "90.000,50").
 *   - Excepción: '.' como decimal cuando el grupo NO es de 3 dígitos
 *     ("90.5" → 90,5 pesos) — entrada mixta de teclados en inglés.
 *   - Fracciones de centavo: REDONDEO MEDIO ARRIBA ("0,005" → 1;
 *     truncamiento daría 0 y perdería medio centavo sistemáticamente).
 *   - Negativos, vacío, basura, separadores ambiguos → null.
 */
import { describe, expect, it } from "vitest";

import { pesosToCents } from "./amounts";

describe("pesosToCents", () => {
  it.each([
    ["50000", 5_000_000],
    ["90.000", 9_000_000],
    ["90.000,50", 9_000_050],
    ["1.234.567", 123_456_700],
    ["1 234 567", 123_456_700],
    [" 90.000 ", 9_000_000],
    ["90,5", 9_050],
    ["90,50", 9_050],
    ["90.5", 9_050], // grupo de 1 dígito → punto decimal
    [",5", 50], // sin parte entera
    ["0,01", 1],
  ])("'%s' → %i centavos", (input, expected) => {
    expect(pesosToCents(input)).toBe(expected);
  });

  it("redondeo medio arriba (no truncamiento) en fracciones de centavo", () => {
    expect(pesosToCents("0,005")).toBe(1); // trunc daría 0
    expect(pesosToCents("0,004")).toBeNull(); // 0.4 centavos → 0 → inválido
    expect(pesosToCents("1,239")).toBe(124); // 123.9 → 124; trunc daría 123
    expect(pesosToCents("1,2349")).toBe(123); // .49 < .5 → baja
    expect(pesosToCents("1,2350")).toBe(124); // .50 exacto → sube (medio arriba)
  });

  it.each([
    "",
    "   ",
    "abc",
    "50.000 pesos",
    "-100",
    "-0,5",
    "0",
    "0,00",
    "10..2",
    "1,2,3",
    "1.23.45", // grupos de punto no uniformes → ambiguo
    "+100",
    "1e5",
    ".",
    ",",
  ])("entrada inválida '%s' → null", (input) => {
    expect(pesosToCents(input)).toBeNull();
  });
});
