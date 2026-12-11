// ============================================================
// Formato de moneda del landing — subconjunto de src/lib/currency.ts
// del app: solo `formatCop`, que es lo único que la landing usa
// (los precios públicos son SIEMPRE en COP). Sin dependencia de
// getT ni del locale configurable del runtime: la UI pública es
// Colombia-first y el formato es fijo.
// ============================================================

/**
 * COP formateado con locale colombiano fijo (es-CO) para la UI
 * pública de chatteo: "$90.000" — punto de miles y sin espacio
 * entre el símbolo y el número. es-CO inserta un NBSP tras el
 * "$"; el uso colombiano escrito no lo lleva, por eso se recorta.
 */
export function formatCop(value: number): string {
  const amount = Number.isFinite(Number(value)) ? Number(value) : 0;
  return new Intl.NumberFormat("es-CO", {
    style: "currency",
    currency: "COP",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  })
    .format(amount)
    .replace(/[\u00a0\u202f]/g, "");
}
