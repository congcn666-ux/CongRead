import type { EncodingAnchor, EncodingMatch } from '../../shared/encoding'
import { createBatchRelocator, isTxtLocatorWithinBounds, relocateTextQuote, type TxtLocator } from '../../shared/locator'

const WINDOW = 16

function matchesSource(text: string, locator: TxtLocator): boolean {
  if (!isTxtLocatorWithinBounds(locator, text.length)) return false
  const { offset, quote } = locator
  return !quote || (text.startsWith(quote.exact, offset) &&
    (!quote.prefix || text.endsWith(quote.prefix, offset)) &&
    (!quote.suffix || text.startsWith(quote.suffix, offset + quote.exact.length)))
}

function pointEnd(text: string, { offset, quote }: TxtLocator): number {
  if (quote) return offset + quote.exact.length
  const sample = text.slice(offset, offset + WINDOW)
  const newline = sample.indexOf('\n')
  return offset + (newline < 0 ? sample.length : Math.max(1, newline))
}

export function prepareEncodingAnchors(before: string, after: string) {
  const unchanged = before === after
  const splitsPair = (index: number) => /[\uDC00-\uDFFF]/u.test(before.charAt(index))
  return ({ id, kind, start, end, orphaned }: EncodingAnchor): EncodingMatch | {
    from: number
    context: { exact: string; prefix: string; suffix: string }
  } => {
    const { offset, quote } = start
    if (orphaned || !matchesSource(before, start) ||
      (end && (!matchesSource(before, end) || end.offset <= offset))) {
      return { id, kind, status: 'missing', confidence: 0, start: null, end: null }
    }
    if (unchanged) return { id, kind, status: 'found', confidence: 1, start: offset, end: end?.offset ?? null }
    if (!end && !quote && (offset === 0 || offset === before.length)) {
      return { id, kind, status: 'found', confidence: 1, start: offset === 0 ? 0 : after.length, end: null }
    }

    // Match a range as one quote. UTF-16 locators may fall inside a pair, so expand
    // the quote to whole characters and restore the original relative offsets.
    const from = splitsPair(offset) ? offset - 1 : offset
    let to = end?.offset ?? pointEnd(before, start)
    if (splitsPair(to)) to++
    const left = Math.max(0, from - (quote?.prefix?.length ?? WINDOW))
    const right = to + (end ? WINDOW : quote?.suffix?.length ?? WINDOW)
    const context = {
      exact: before.slice(from, to),
      prefix: before.slice(splitsPair(left) ? left + 1 : left, from),
      suffix: before.slice(to, splitsPair(right) ? right - 1 : right),
    }
    return { context, from }
  }
}

export function relocateEncodingAnchors(before: string, after: string, anchors: readonly EncodingAnchor[]): EncodingMatch[] {
  const batch = anchors.length >= 8 ? createBatchRelocator(after) : undefined
  const prepare = prepareEncodingAnchors(before, after)
  return anchors.map(anchor => {
    const prepared = prepare(anchor)
    if ('status' in prepared) return prepared
    const { id, kind, start: { offset }, end } = anchor
    const { context, from } = prepared
    const result = batch ? batch(context) : relocateTextQuote(after, context, 2)
    const { status, confidence } = result
    if (result.status !== 'found') return { id, kind, status, confidence, start: null, end: null }
    const shift = result.offset - from
    return { id, kind, status, confidence, start: offset + shift, end: end ? end.offset + shift : null }
  })
}
