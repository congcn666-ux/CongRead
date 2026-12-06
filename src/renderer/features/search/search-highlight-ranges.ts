import type { TextBlock } from '../../../shared/models'
import type { createLiteralMatcher } from '../../../shared/search/literal-matcher'

export interface SearchHighlightPage {
  page: symbol
  bookId: string
  contentHash: string
  snapshotId: string
  keyword: string
  current: { offset: number; length: number } | null
}

export type PublishSearchHighlights = (owner: symbol, page: SearchHighlightPage | null) => void

interface PaintRange { start: number; end: number; current: boolean }

/** Match against the original text before clipping to this paragraph's UTF-16 offsets. */
export function* searchHighlightRanges(
  text: string,
  block: TextBlock,
  target: Pick<SearchHighlightPage, 'keyword' | 'current'>,
  matches: ReturnType<typeof createLiteralMatcher>,
): Iterable<PaintRange> {
  const length = target.keyword.length
  const context = length - 1
  const from = Math.max(0, block.startOffset - context)
  const owned = block.endOffset - from
  const sample = text.slice(from, block.endOffset + context)
  let ordinary: PaintRange | undefined
  for (const match of matches(sample, owned)) {
    const offset = from + match
    const start = Math.max(block.startOffset, offset) - block.startOffset
    const end = Math.min(block.endOffset, offset + length) - block.startOffset
    const current = offset === target.current?.offset && length === target.current.length
    if (current) {
      yield { start, end, current: true }
    } else if (ordinary && start <= ordinary.end) {
      ordinary.end = end
    } else {
      if (ordinary) yield ordinary
      ordinary = { start, end, current: false }
    }
  }
  if (ordinary) yield ordinary
}
