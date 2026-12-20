import { LocatorValidationError } from './errors'
import { isTextQuote, type TextQuote } from './types'

export type TextRelocationResult =
  | { status: 'found'; offset: number; confidence: number }
  | { status: 'ambiguous'; offsets: number[]; confidence: number }
  | { status: 'missing'; confidence: 0 }

function scoreOffset(text: string, quote: TextQuote, offset: number): number {
  let confidence = 0.5
  if (quote.prefix && text.endsWith(quote.prefix, offset)) confidence += 0.25
  const suffixOffset = offset + quote.exact.length
  if (quote.suffix && text.startsWith(quote.suffix, suffixOffset)) confidence += 0.25
  return confidence
}

/** The limit only caps reported ties. Two offsets suffice to detect ambiguity. */
export function relocateTextQuote(text: string, quote: TextQuote, maxOffsets = Infinity): TextRelocationResult {
  return locate(text, quote, maxOffsets)
}

// Scope candidate lists to one batch. Index only recurring prefixes and fall
// back to native indexOf for dense prefixes instead of retaining the full text index.
export function createBatchRelocator(text: string) {
  const prefixes = new Map<string, number[] | null>()
  const seen = new Set<string>()
  return (quote: TextQuote): TextRelocationResult => {
    const prefix = quote.exact.slice(0, 4)
    if (prefix.length < 4) return locate(text, quote, 2)
    if (!seen.has(prefix)) {
      if (seen.size < 256) seen.add(prefix)
      return locate(text, quote, 2)
    }
    if (!prefixes.has(prefix) && prefixes.size < 32) {
      const starts: number[] = []
      for (let pos = text.indexOf(prefix); pos !== -1 && starts.length <= 1024; pos = text.indexOf(prefix, pos + 1)) {
        starts.push(pos)
      }
      prefixes.set(prefix, starts.length > 1024 ? null : starts)
    }
    return locate(text, quote, 2, prefixes.get(prefix) ?? undefined)
  }
}

function locate(text: string, quote: TextQuote, maxOffsets: number, candidates?: readonly number[]): TextRelocationResult {
  if (!isTextQuote(quote)) throw new LocatorValidationError('Invalid text quote')
  if (maxOffsets !== Infinity && (!Number.isSafeInteger(maxOffsets) || maxOffsets < 2)) {
    throw new LocatorValidationError('Invalid offset limit')
  }

  const maximum = 0.5 + (quote.prefix ? 0.25 : 0) + (quote.suffix ? 0.25 : 0)
  const offsets: number[] = []
  let confidence = 0
  let searchFrom = 0, candidate = 0
  while (searchFrom <= text.length - quote.exact.length) {
    const offset = candidates ? candidates[candidate++] ?? -1 : text.indexOf(quote.exact, searchFrom)
    if (offset === -1) break
    if (candidates && !text.startsWith(quote.exact, offset)) continue
    const score = scoreOffset(text, quote, offset)
    if (score > confidence) {
      confidence = score
      offsets.length = 0
    }
    if (score === confidence && offsets.length < maxOffsets) offsets.push(offset)
    if (offsets.length === maxOffsets && confidence === maximum) break
    searchFrom = offset + 1
  }

  if (offsets.length === 0) return { status: 'missing', confidence: 0 }
  if (offsets.length === 1) return { status: 'found', offset: offsets[0], confidence }
  return { status: 'ambiguous', offsets, confidence }
}
