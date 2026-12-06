import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import type { BookContent, TextBlock } from '../../../shared/models'
import { createLiteralMatcher } from '../../../shared/search/literal-matcher'
import { searchHighlightRanges, type PublishSearchHighlights, type SearchHighlightPage } from './search-highlight-ranges'

const MATCH_HIGHLIGHT = 'congread-search-match'
const CURRENT_HIGHLIGHT = 'congread-search-current'

type Bounds = Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right'>

function intersects(rect: Bounds, viewport: Bounds) {
  return Math.max(rect.top, viewport.top) < Math.min(rect.bottom, viewport.bottom) &&
    Math.max(rect.left, viewport.left) < Math.min(rect.right, viewport.right)
}

function visibleHighlights(scroll: HTMLDivElement, text: string, blocks: readonly TextBlock[], page: SearchHighlightPage) {
  const match = new Highlight()
  const current = new Highlight()
  current.priority = 1

  const rect = scroll.getBoundingClientRect()
  const left = rect.left + scroll.clientLeft
  const top = rect.top + scroll.clientTop
  const viewport = { left, top, right: left + scroll.clientWidth, bottom: top + scroll.clientHeight }
  const matches = createLiteralMatcher(page.keyword)
  let scratch: Range | undefined
  for (const paragraph of scroll.querySelectorAll<HTMLParagraphElement>('.text-block[data-index]')) {
    const bounds = paragraph.getBoundingClientRect()
    if (!intersects(bounds, viewport)) continue
    const block = blocks[Number(paragraph.dataset.index)]
    const node = paragraph.firstChild
    if (!block || !(node instanceof Text) || node !== paragraph.lastChild || node.data !== block.text) continue
    const fullyVisible = bounds.top >= viewport.top && bounds.bottom <= viewport.bottom &&
      bounds.left >= viewport.left && bounds.right <= viewport.right

    for (const range of searchHighlightRanges(text, block, page, matches)) {
      if (!fullyVisible) {
        scratch ??= scroll.ownerDocument.createRange()
        scratch.setStart(node, range.start)
        scratch.setEnd(node, range.end)
        if (!scratch.getClientRects || !Array.from(scratch.getClientRects()).some((part) => intersects(part, viewport))) continue
      }
      const highlight = range.current ? current : match
      highlight.add(new StaticRange({ startContainer: node, startOffset: range.start, endContainer: node, endOffset: range.end }))
    }
  }

  return { match, current }
}

export function useReaderSearchHighlights(
  scrollRef: RefObject<HTMLDivElement | null>,
  content: BookContent | null,
  blocks: readonly TextBlock[],
) {
  const displayed = useRef<{ owner: symbol; page: SearchHighlightPage } | null>(null)
  const layout = useRef<{ scroll: HTMLDivElement; content: BookContent; blocks: readonly TextBlock[] } | null>(null)
  const frame = useRef<number | null>(null)
  const applied = useRef<{ registry: HighlightRegistry; match: Highlight; current: Highlight } | null>(null)

  const removeHighlights = useCallback(() => {
    if (!applied.current) return
    const { registry, match, current } = applied.current
    if (registry.get(MATCH_HIGHLIGHT) === match) registry.delete(MATCH_HIGHLIGHT)
    if (registry.get(CURRENT_HIGHLIGHT) === current) registry.delete(CURRENT_HIGHLIGHT)
    applied.current = null
  }, [])

  const cancelFrame = useCallback(() => {
    if (frame.current === null) return
    cancelAnimationFrame(frame.current)
    frame.current = null
  }, [])

  const clear = useCallback(() => {
    displayed.current = null
    cancelFrame()
    removeHighlights()
  }, [cancelFrame, removeHighlights])

  const stop = useCallback(() => {
    layout.current = null
    clear()
  }, [clear])

  const schedule = useCallback(() => {
    const target = displayed.current
    const source = layout.current
    const registry = typeof CSS === 'undefined' ? undefined : CSS.highlights
    if (!target || !source || frame.current !== null || !registry ||
      typeof Highlight !== 'function' || typeof StaticRange !== 'function') return
    const id = requestAnimationFrame(() => {
      if (frame.current !== id || displayed.current !== target || layout.current !== source) return
      frame.current = null
      const { match, current } = visibleHighlights(source.scroll, source.content.text, source.blocks, target.page)
      removeHighlights()
      if (match.size) registry.set(MATCH_HIGHLIGHT, match)
      if (current.size) registry.set(CURRENT_HIGHLIGHT, current)
      applied.current = { registry, match, current }
    })
    frame.current = id
  }, [removeHighlights])

  const publish: PublishSearchHighlights = useCallback((owner, page) => {
    const previous = displayed.current
    if (!page) {
      if (previous?.owner === owner) clear()
      return
    }
    const book = layout.current?.content.book
    if (!book || page.bookId !== book.id || page.contentHash !== book.contentHash) return
    if (previous?.owner === owner && previous.page.page === page.page) return
    if (previous?.owner !== owner || previous.page.snapshotId !== page.snapshotId || previous.page.keyword !== page.keyword) clear()
    else cancelFrame()
    displayed.current = { owner, page }
    schedule()
  }, [cancelFrame, clear, schedule])

  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (!scroll || !content) return
    layout.current = { scroll, content, blocks }
    scroll.addEventListener('scroll', schedule, { passive: true })
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : undefined
    resize?.observe(scroll)
    return () => {
      stop()
      resize?.disconnect()
      scroll.removeEventListener('scroll', schedule)
    }
  }, [blocks, content, schedule, scrollRef, stop])

  return { stop, publish, schedule }
}
