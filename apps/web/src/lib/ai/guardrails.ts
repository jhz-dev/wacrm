// ============================================================
// Deterministic price guardrail (S6).
//
// The model must never invent prices. This module scans a generated
// reply for money amounts (COP formats, currency symbols, thousands
// separators, "mil"/"k"/"millones" multipliers) and compares them
// against the amounts present in the active knowledge-base excerpts
// returned for this turn (plus optional trusted business/profile text).
//
// Derived totals rule: when the KB/trusted context defines at least two
// distinct prices, an amount is also accepted when it is an exact
// non-negative integer linear combination of those prices (e.g.
// 3 x $120.000 + 4 x $13.000 = $412.000), with at most 50 total units
// and bounded to a safe target/DP size. A single-price KB keeps legacy
// exact-match strictness (so a lone price cannot authorize arbitrary
// multiples), and anything not an exact combination (or outside bounds)
// is still flagged.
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

// Derived-total bounds: cheap, deterministic, and safe against absurd
// replies. At most 50 items/units can be combined, targets are capped at
// 100M currency units, and the scaled DP table never exceeds 1M slots.
const MAX_DERIVED_UNITS = 50
const MAX_DERIVED_AMOUNT_CENTS = 10_000_000_000 // 100,000,000 * 100
const MAX_DERIVED_DP_STATES = 1_000_000
const DERIVED_UNREACHABLE = 255
const DERIVED_LIMIT = MAX_DERIVED_UNITS + 1

function toPositiveCents(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null
  const cents = Math.round(value * 100)
  if (!Number.isSafeInteger(cents) || cents <= 0) return null
  return cents
}

function gcd(a: number, b: number): number {
  let x = a
  let y = b
  while (y !== 0) {
    const next = x % y
    x = y
    y = next
  }
  return x
}

function collectTrustedAmounts(
  knowledge: readonly string[],
  trustedContext?: string | readonly string[] | null,
): { allowed: Set<string>; coins: number[] } {
  const allowed = new Set<string>()
  const coins = new Set<number>()
  const trusted =
    typeof trustedContext === 'string'
      ? [trustedContext]
      : trustedContext ?? []

  for (const source of [...knowledge, ...trusted]) {
    if (!source) continue
    for (const amount of extractAmounts(source, { requirePriceContext: false })) {
      allowed.add(amountKey(amount.value))
      const cents = toPositiveCents(amount.value)
      if (cents !== null) coins.add(cents)
    }
  }
  return {
    allowed,
    coins: [...coins].sort((a, b) => a - b),
  }
}

/**
 * Exact bounded coin-change check: returns targets that are a sum of at
 * most MAX_DERIVED_UNITS KB prices. Uses scaled integer cents and limits
 * the DP table size; anything outside bounds stays unsupported (flagged).
 */
function findDerivableTargets(
  coins: readonly number[],
  targets: readonly number[],
): Set<number> {
  const derivable = new Set<number>()
  const candidateTargets = [...new Set(targets)].filter(
    (target) =>
      Number.isSafeInteger(target) &&
      target > 0 &&
      target <= MAX_DERIVED_AMOUNT_CENTS,
  )
  // Require >= 2 distinct trusted prices: a single price/fee must not
  // authorize arbitrary multiples (preserves strict legacy behavior).
  if (coins.length < 2 || candidateTargets.length === 0) return derivable

  const maxTarget = Math.max(...candidateTargets)
  const relevantCoins = coins.filter((coin) => coin <= maxTarget)
  if (relevantCoins.length === 0) return derivable

  const divisor = relevantCoins.reduce((acc, coin) => gcd(acc, coin), 0)
  if (divisor <= 0) return derivable

  const scaledCoins = [
    ...new Set(
      relevantCoins.map((coin) => coin / divisor).filter((coin) => coin > 0),
    ),
  ].sort((a, b) => a - b)

  const scaledTargets: Array<{ target: number; scaled: number }> = []
  for (const target of candidateTargets) {
    if (target % divisor !== 0) continue
    const scaled = target / divisor
    if (!Number.isSafeInteger(scaled) || scaled <= 0) continue
    if (scaled > MAX_DERIVED_DP_STATES) continue
    scaledTargets.push({ target, scaled })
  }
  if (scaledTargets.length === 0) return derivable

  const maxScaled = Math.max(...scaledTargets.map((item) => item.scaled))
  const usableCoins = scaledCoins.filter((coin) => coin <= maxScaled)
  if (usableCoins.length === 0) return derivable

  // minCoins[s] = minimum number of KB prices needed to sum to s
  // (capped at MAX_DERIVED_UNITS + 1; 255 = unreachable).
  const minCoins = new Uint8Array(maxScaled + 1)
  minCoins.fill(DERIVED_UNREACHABLE)
  minCoins[0] = 0

  for (let sum = 1; sum <= maxScaled; sum += 1) {
    let best = DERIVED_UNREACHABLE
    for (const coin of usableCoins) {
      if (coin > sum) break
      const prev = minCoins[sum - coin]
      if (prev === DERIVED_UNREACHABLE) continue
      const count = prev >= MAX_DERIVED_UNITS ? DERIVED_LIMIT : prev + 1
      if (count < best) {
        best = count
        if (best === 1) break
      }
    }
    minCoins[sum] = best
  }

  for (const { target, scaled } of scaledTargets) {
    if (minCoins[scaled] <= MAX_DERIVED_UNITS) derivable.add(target)
  }
  return derivable
}

/**
 * Deterministic guardrail for one generated reply.
 *
 * Every amount in `text` that looks like a price must match an amount
 * present in the active KB `knowledge` chunks (or optional trusted
 * profile text), or be an exact bounded combination of those KB prices
 * (derived totals). Returns a structured check with the offending amounts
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

  const { allowed, coins } = collectTrustedAmounts(knowledge, opts.trustedContext)
  const mentioned = extractAmounts(trimmed, { requirePriceContext: true })
  const pending: ParsedAmount[] = []
  const pendingSeen = new Set<string>()

  for (const amount of mentioned) {
    const key = amountKey(amount.value)
    if (allowed.has(key)) continue
    if (pendingSeen.has(key)) continue
    pendingSeen.add(key)
    pending.push(amount)
  }

  const unresolved: ParsedAmount[] = []
  const targetCents: number[] = []
  for (const amount of pending) {
    const cents = toPositiveCents(amount.value)
    if (cents !== null) {
      targetCents.push(cents)
    }
    unresolved.push(amount)
  }
  const derivable =
    pending.length > 0 ? findDerivableTargets(coins, targetCents) : new Set<number>()

  const offendingAmounts: string[] = []
  const offendingValues: number[] = []
  const seen = new Set<string>()

  for (const amount of unresolved) {
    const key = amountKey(amount.value)
    const cents = toPositiveCents(amount.value)
    if (cents !== null && derivable.has(cents)) continue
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
