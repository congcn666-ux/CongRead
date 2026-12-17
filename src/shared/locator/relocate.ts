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
  if (!isTextQuote(quote)) throw new LocatorValidationError('Invalid text quote')
  if (maxOffsets !== Infinity && (!Number.isSafeInteger(maxOffsets) || maxOffsets < 2)) {
    throw new LocatorValidationError('Invalid offset limit')
  }

  const maximum = 0.5 + (quote.prefix ? 0.25 : 0) + (quote.suffix ? 0.25 : 0)
  const offsets: number[] = []
  let confidence = 0
  let searchFrom = 0
  while (searchFrom <= text.length - quote.exact.length) {
    const offset = text.indexOf(quote.exact, searchFrom)
    if (offset === -1) break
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
