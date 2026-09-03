import { LocatorValidationError } from './errors'
import { isTextQuote, type TextQuote } from './types'

export type TextRelocationResult =
  | { status: 'found'; offset: number; confidence: number }
  | { status: 'ambiguous'; offsets: number[]; confidence: number }
  | { status: 'missing'; confidence: 0 }

interface ScoredOffset {
  offset: number
  confidence: number
}

function scoreOffset(text: string, quote: TextQuote, offset: number, occurrenceCount: number): number {
  if (occurrenceCount === 1) return 1
  let confidence = 0.5
  if (quote.prefix && text.slice(0, offset).endsWith(quote.prefix)) confidence += 0.25
  const suffixOffset = offset + quote.exact.length
  if (quote.suffix && text.slice(suffixOffset).startsWith(quote.suffix)) confidence += 0.25
  return confidence
}

export function relocateTextQuote(text: string, quote: TextQuote): TextRelocationResult {
  if (!isTextQuote(quote)) throw new LocatorValidationError('Invalid text quote')

  const offsets: number[] = []
  let searchFrom = 0
  while (searchFrom <= text.length - quote.exact.length) {
    const offset = text.indexOf(quote.exact, searchFrom)
    if (offset === -1) break
    offsets.push(offset)
    searchFrom = offset + 1
  }

  if (offsets.length === 0) return { status: 'missing', confidence: 0 }

  const scored: ScoredOffset[] = offsets.map((offset) => ({
    offset,
    confidence: scoreOffset(text, quote, offset, offsets.length),
  }))
  const bestConfidence = Math.max(...scored.map((candidate) => candidate.confidence))
  const best = scored.filter((candidate) => candidate.confidence === bestConfidence)
  if (best.length === 1) {
    return { status: 'found', offset: best[0].offset, confidence: bestConfidence }
  }
  return {
    status: 'ambiguous',
    offsets: best.map((candidate) => candidate.offset),
    confidence: bestConfidence,
  }
}
