// ============================================================
// Deterministic price guardrail (S6).
//
// The model must never invent prices. This module scans a generated
// reply for money amounts (COP formats, currency symbols, thousands
// separators, "mil"/"k"/"millones" multipliers) and compares them
// against the amounts present in the active knowledge-base excerpts
// returned for this turn (plus optional trusted business/profile text).
//
// It is intentionally conservative and 100% deterministic (no LLM):
//   - amounts must be clearly price-like: a currency marker, a price
//     keyword in the same sentence, or a price multiplier;
//   - phone numbers, dates/times, order/document ids, URLs, percentages,
//     years and plain quantities are ignored so ordinary replies never
//     trigger a handoff.
//
// Allowed authority: the caller passes ONLY active KB chunks in
// `knowledge` (retrieval already filters document status='active').
// Memory/contact facts must NOT authorize prices — if the model quotes
// a memory amount that is not backed by active KB, this guardrail
// flags it.
// ============================================================

const WEAK_PRICE_KEYWORD_RE =
  /\b(?:precio|precios|tarifa|tarifas|cuesta|cuestan|costar[aá]|vale|valen|sale|salen|cobra|cobran|costo|costos|total|pagar|pago|pagos|abono|anticipo|mensualidad|mensual|mensuales|anual|anuales|env[ií]o|env[ií]os|domicilio|descuento|oferta|promoci[oó]n|plan|planes|paquete|paquetes|servicio|servicios|producto|productos|cobro|factura|invers[ií][oó]n|presupuesto|cotizaci[oó]n|est[aá]\s+en|queda\s+en)\b/i

const CURRENCY_BEFORE_RE = /(?:\$|\b(?:usd|cop|us\$|eur|ars))\s*$/i
const CURRENCY_AFTER_RE =
  /^\s*(?:cop\b|pesos?\b|usd\b|us\$\b|d[oó]lares?\b)/i

// Dates, times, phone numbers, URLs and quantity ranges are masked out
// BEFORE number scanning so their digits can never look like a price.
const EXCLUDED_SPAN_PATTERNS: readonly RegExp[] = [
  /https?:\/\/\S+|www\.\S+/gi,
  /\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/g,
  /\b\d{4}-\d{1,2}-\d{1,2}\b/g,
  /\b\d{1,2}\s+de\s+(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)(?:\s+de\s+\d{2,4})?\b/gi,
  /\b(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)\s+\d{1,2}(?:\s+de\s+\d{2,4})?\b/gi,
  /\b\d{1,2}:\d{2}(?:\s*[ap]\.?m\.?)?\b/gi,
  /\b\d{1,2}\s*[ap]\.?m\.?\b/gi,
  /\b\d{1,2}\s*(?:a|hasta|-)\s*\d{1,2}\s*(?:horas?|hs?|h)\b/gi,
  /(?:\+?57[\s.-]?)?\b3\d{2}[\s.-]?\d{3}[\s.-]?\d{4}\b/g,
  /\+\d{1,3}[\s.-]?(?:\d[\s().-]?){6,}\d/g,
  /\b\d+\s*[x×]\s*\d+\b/gi,
]

const NUMBER_TOKEN_RE =
  /\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?/g

const ID_PREFIX_RE =
  /\b(?:pedido|orden|factura|gu[ií]a|referencia|radicado|documento|doc|id|c[oó]digo|transacci[oó]n|compra|ticket)\s*[:#]?\s*$/i

const NON_PRICE_UNIT_AFTER_RE =
  /^\s*(?:d[ií]as?|semanas?|meses|años?|anos?|horas?|hs?|minutos?|segundos?|unidades?|uds?|productos?|art[ií]culos?|planes?|personas?|veces?|viajes?|noches?|kg|kilos?|gramos?|g|lb|libras?|ml|litros?|cm|mm|km|puntos?|estrellas?|habitantes?)\b/i

export interface UnsupportedPriceOptions {
  /**
   * Additional TRUSTED text (e.g. an operator-authored business profile)
   * whose amounts are allowed. Keep untrusted conversation/memory out.
   */
  trustedContext?: string | readonly string[] | null
}

export interface UnsupportedPriceCheck {
  /** True when the reply states at least one price not backed by KB. */
  flagged: boolean
  /**
   * Offending amounts canonicalized to plain numeric strings (e.g.
   * "150000"), safe to log: no reply text, no surrounding PII.
   */
  offendingAmounts: string[]
  /** Numeric values of `offendingAmounts`, in detection order. */
  offendingValues: number[]
  /** True when the reply contains currency symbols/codes or price words. */
  hasPriceLanguage: boolean
}

interface ParsedAmount {
  raw: string
  value: number
  start: number
  end: number
  currency: boolean
  strong: boolean
}

type Span = readonly [number, number]

function findExcludedSpans(text: string): Span[] {
  const spans: Span[] = []
  for (const pattern of EXCLUDED_SPAN_PATTERNS) {
    // Fresh regex state per call; NOT shared because patterns are global.
    const re = new RegExp(pattern.source, pattern.flags)
    let match: RegExpExecArray | null
    while ((match = re.exec(text)) !== null) {
      spans.push([match.index, match.index + match[0].length])
      if (match[0].length === 0) re.lastIndex += 1
    }
  }
  return spans
}

function isInsideExcluded(spans: readonly Span[], start: number, end: number): boolean {
  return spans.some(([s, e]) => start < e && end > s)
}

function parseNumericToken(raw: string): number | null {
  const hasDot = raw.includes('.')
  const hasComma = raw.includes(',')
  let normalized = raw

  if (hasDot && hasComma) {
    const decimalSep = raw.lastIndexOf('.') > raw.lastIndexOf(',') ? '.' : ','
    const parts = raw.split(decimalSep)
    const decimal = parts.pop() ?? ''
    const integer = parts.join('').replace(/[.,]/g, '')
    normalized = `${integer}.${decimal}`
  } else if (hasDot || hasComma) {
    const sep = hasComma ? ',' : '.'
    const parts = raw.split(sep)
    const after = parts[parts.length - 1] ?? ''
    const isThousands =
      parts.length > 2 ||
      (after.length === 3 && (parts[0]?.length ?? 0) >= 1 && (parts[0]?.length ?? 0) <= 3)
    normalized = isThousands
      ? parts.join('')
      : `${parts.slice(0, -1).join('')}.${after}`
  }

  const value = Number(normalized)
  return Number.isFinite(value) ? value : null
}

function hasCurrencyMarker(
  text: string,
  start: number,
  end: number,
): boolean {
  const before = text.slice(Math.max(0, start - 16), start)
  const after = text.slice(end, end + 18)
  return CURRENCY_BEFORE_RE.test(before) || CURRENCY_AFTER_RE.test(after)
}

function sentenceAt(text: string, index: number): string {
  const boundaryRe = /[.!?]+(?=\s|$)|\n/g
  let start = 0
  let end = text.length
  let match: RegExpExecArray | null
  while ((match = boundaryRe.exec(text)) !== null) {
    const boundaryEnd = match.index + match[0].length
    if (boundaryEnd <= index) {
      start = boundaryEnd
    } else {
      end = match.index
      break
    }
  }
  return text.slice(start, end)
}

function extractAmounts(
  text: string,
  opts: { requirePriceContext: boolean },
): ParsedAmount[] {
  if (!text) return []
  const excluded = findExcludedSpans(text)
  const out: ParsedAmount[] = []
  const re = new RegExp(NUMBER_TOKEN_RE.source, NUMBER_TOKEN_RE.flags)
  let match: RegExpExecArray | null

  while ((match = re.exec(text)) !== null) {
    const raw = match[0]
    const start = match.index
    const baseEnd = start + raw.length
    const prev = start > 0 ? text[start - 1] : ''
    const prevPrev = start > 1 ? text[start - 2] : ''

    // Never start inside an alphanumeric token (e.g. ABC123) or directly
    // after a phone/sign "+57". A leading currency sign is fine.
    if (prev && /[A-Za-z0-9_]/.test(prev)) continue
    if (prev === '+' && prevPrev !== '$') continue
    if (isInsideExcluded(excluded, start, baseEnd)) continue

    const beforeBase = text.slice(Math.max(0, start - 24), start)
    if (/#\s*$/.test(beforeBase)) continue
    if (ID_PREFIX_RE.test(beforeBase)) continue

    const rest = text.slice(baseEnd)
    const multiplierMatch = /^(\s*)(millones|mill[oó]n|mil|k)\b/i.exec(rest)
    let multiplier = 1
    let end = baseEnd
    if (multiplierMatch) {
      const unit = multiplierMatch[2].toLowerCase()
      multiplier =
        unit === 'mil' || unit === 'k'
          ? 1_000
          : 1_000_000
      end = baseEnd + multiplierMatch[0].length
    }

    const next = end < text.length ? text[end] : ''
    if (next && /[A-Za-z0-9_]/.test(next)) continue
    const afterToken = text.slice(end)
    // Percentages are never prices.
    if (/^\s*(?:%|por\s*ciento)/i.test(afterToken)) continue

    const parsed = parseNumericToken(raw)
    if (parsed === null) continue
    const value = parsed * multiplier
    if (!Number.isFinite(value) || value <= 0) continue

    const currency = hasCurrencyMarker(text, start, end)
    const strong = currency || Boolean(multiplierMatch)

    if (opts.requirePriceContext) {
      if (!currency) {
        // Years, plain quantities/units and long contiguous digit runs
        // (ids/phones) are not prices unless a currency marker says so.
        if (/^(?:19|20)\d{2}$/.test(raw)) continue
        if (!/[.,]/.test(raw) && raw.length >= 7) continue
        if (NON_PRICE_UNIT_AFTER_RE.test(afterToken)) continue
        if (/^\s*[x×]\s*\d/i.test(afterToken)) continue
        if (/\d\s*[x×]\s*$/i.test(beforeBase)) continue
      }
      if (!strong) {
        const sentence = sentenceAt(text, start)
        if (!WEAK_PRICE_KEYWORD_RE.test(sentence)) continue
      }
    }

    out.push({ raw, value, start, end, currency, strong })
  }

  return out
}

function amountKey(value: number): string {
  return (Math.round(value * 100) / 100).toFixed(2)
}

function formatAmount(value: number): string {
  return String(Math.round(value * 100) / 100)
}

function collectAllowedValues(
  knowledge: readonly string[],
  trustedContext?: string | readonly string[] | null,
): Set<string> {
  const allowed = new Set<string>()
  const trusted =
    typeof trustedContext === 'string'
      ? [trustedContext]
      : trustedContext ?? []

  for (const source of [...knowledge, ...trusted]) {
    if (!source) continue
    for (const amount of extractAmounts(source, { requirePriceContext: false })) {
      allowed.add(amountKey(amount.value))
    }
  }
  return allowed
}

/**
 * Deterministic guardrail for one generated reply.
 *
 * Every amount in `text` that looks like a price must match an amount
 * present in the active KB `knowledge` chunks (or optional trusted
 * profile text). Returns a structured check with the offending amounts
 * (canonical numeric strings only — safe for logs without PII).
 */
export function findUnsupportedPriceReply(
  text: string,
  knowledge: readonly string[],
  opts: UnsupportedPriceOptions = {},
): UnsupportedPriceCheck {
  const trimmed = typeof text === 'string' ? text : ''
  const hasPriceLanguage =
    /\$|\b(?:cop|pesos?|usd|us\$|d[oó]lares?)\b/i.test(trimmed) ||
    WEAK_PRICE_KEYWORD_RE.test(trimmed)

  if (!trimmed.trim()) {
    return {
      flagged: false,
      offendingAmounts: [],
      offendingValues: [],
      hasPriceLanguage: false,
    }
  }

  const allowed = collectAllowedValues(knowledge, opts.trustedContext)
  const mentioned = extractAmounts(trimmed, { requirePriceContext: true })
  const offendingAmounts: string[] = []
  const offendingValues: number[] = []
  const seen = new Set<string>()

  for (const amount of mentioned) {
    const key = amountKey(amount.value)
    if (allowed.has(key)) continue
    if (seen.has(key)) continue
    seen.add(key)
    offendingAmounts.push(formatAmount(amount.value))
    offendingValues.push(Math.round(amount.value * 100) / 100)
  }

  return {
    flagged: offendingAmounts.length > 0,
    offendingAmounts,
    offendingValues,
    hasPriceLanguage,
  }
}

/**
 * Convenience helper for log lines: only the canonical offending amount
 * strings, never reply text or any other PII.
 */
export function findUnsupportedPriceAmounts(
  text: string,
  knowledge: readonly string[],
  opts: UnsupportedPriceOptions = {},
): string[] {
  return findUnsupportedPriceReply(text, knowledge, opts).offendingAmounts
}

/**
 * Extra instruction appended to the system prompt for the single strict
 * retry after the guardrail flags an unsupported price. The retry must
 * either ground every amount in the KB or hand off / defer.
 */
export const PRICE_GUARDRAIL_RETRY_PROMPT =
  'PRICE GUARDRAIL: Your previous draft stated a price or amount that is NOT supported by the Knowledge base excerpts above. ' +
  'Never invent, estimate, negotiate, or imply prices, amounts, discounts, or fees. ' +
  'Only state an amount if it appears verbatim in the Knowledge base excerpts. ' +
  'If the question needs a price that is not in the Knowledge base, do not give a number: ' +
  'reply with exactly [[HANDOFF]] and nothing else.'

export const PRICE_GUARDRAIL_RETRY_PROMPT_DRAFT =
  'PRICE GUARDRAIL: Your previous draft stated a price or amount that is NOT supported by the Knowledge base excerpts above. ' +
  'Never invent, estimate, negotiate, or imply prices, amounts, discounts, or fees. ' +
  'Only state an amount if it appears verbatim in the Knowledge base excerpts. ' +
  'If the question needs a price that is not in the Knowledge base, do not give a number: ' +
  'briefly say you will confirm the price with the team and follow up.'

/** Pick the retry instruction for the prompt mode (`draft` vs handoff-capable). */
export function priceGuardrailRetryPrompt(
  mode: 'draft' | 'auto_reply',
): string {
  return mode === 'draft'
    ? PRICE_GUARDRAIL_RETRY_PROMPT_DRAFT
    : PRICE_GUARDRAIL_RETRY_PROMPT
}
