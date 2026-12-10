// ============================================================
// amounts — conversión pesos ↔ centavos COP para cobranza (M4).
//
// Helper PURO y total: cualquier entrada inválida → null. La UI lo
// usa para convertir el input de texto libre (separadores ES: punto
// de miles, coma decimal, espacios) a centavos enteros ANTES de
// enviar; la ruta revalida con parseAmountCents (entero > 0).
//
// Por qué matemática de strings y no flotantes: 90.000,50 pesos no
// es representable exacto en IEEE-754 y un Math.round(x * 100) puede
// caer del lado equivocado del centavo. Acá la parte fraccional se
// redondea dígito a dígito: MEDIO ARRIBA (0,005 → 1 centavo;
// truncar perdería medio centavo sistemáticamente).
//
// Ambigüedad fijada (convención ES colombiana):
//   - ',' SIEMPRE decimal; '.' y ' ' SIEMPRE miles.
//   - Excepción: '.' solitario con grupo que NO es de 3 dígitos se
//     lee decimal ("90.5" → 90,5) — teclados en inglés.
//   - Grupos de punto no uniformes ("1.23.45") → null, no adivinamos.
// ============================================================

/** Dígitos de la fracción de peso → centavos, redondeo medio arriba. */
function fracToCents(frac: string): number {
  if (!frac) return 0;
  const cents = Number((frac + "00").slice(0, 2));
  const roundDigit = frac.length > 2 ? Number(frac[2]) : 0;
  return roundDigit >= 5 ? cents + 1 : cents;
}

export function pesosToCents(input: string): number | null {
  if (typeof input !== "string") return null;
  const raw = input.trim();
  if (!raw) return null;

  // Solo dígitos y separadores; cualquier otra cosa (signos, letras,
  // notación científica) es entrada inválida, no un monto.
  if (!/^[\d .,]+$/.test(raw)) return null;

  const s = raw.replace(/ /g, "");
  if (!s) return null;

  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");

  let intPart: string;
  let fracPart: string;

  if (lastComma !== -1 && lastDot !== -1) {
    // Ambos separadores: el ÚLTIMO es el decimal; el otro, miles.
    if (lastComma > lastDot) {
      const head = s.slice(0, lastComma);
      fracPart = s.slice(lastComma + 1);
      if (head !== "" && !/^\d{1,3}(\.\d{3})*$/.test(head)) return null;
      intPart = head.replace(/\./g, "");
    } else {
      const head = s.slice(0, lastDot);
      fracPart = s.slice(lastDot + 1);
      if (head !== "" && !/^\d{1,3}(,\d{3})*$/.test(head)) return null;
      intPart = head.replace(/,/g, "");
    }
    if (!/^\d+$/.test(fracPart)) return null;
  } else if (lastComma !== -1) {
    // Solo coma: decimal ES. Más de una coma → ambiguo.
    if (s.includes(",", s.indexOf(",") + 1)) return null;
    intPart = s.slice(0, lastComma);
    fracPart = s.slice(lastComma + 1);
    if (!/^\d*$/.test(intPart)) return null;
    if (!/^\d*$/.test(fracPart)) return null;
  } else if (lastDot !== -1) {
    // Solo puntos: miles cuando todos los grupos son de 3 dígitos
    // ("90.000", "1.234.567"); si no, un único punto decimal corto
    // ("90.5"). Cualquier otra forma ("10..2", "1.23.45") → null.
    if (/^\d{1,3}(\.\d{3})+$/.test(s)) {
      intPart = s.replace(/\./g, "");
      fracPart = "";
    } else if (/^\d+\.\d+$/.test(s)) {
      intPart = s.slice(0, lastDot);
      fracPart = s.slice(lastDot + 1);
    } else {
      return null;
    }
  } else {
    // Solo dígitos.
    if (!/^\d+$/.test(s)) return null;
    intPart = s;
    fracPart = "";
  }

  if (intPart !== "" && !/^\d+$/.test(intPart)) return null;

  const pesos = intPart === "" ? 0 : Number(intPart);
  if (!Number.isSafeInteger(pesos)) return null;

  const cents = pesos * 100 + fracToCents(fracPart);
  if (!Number.isSafeInteger(cents) || cents <= 0) return null;
  return cents;
}
