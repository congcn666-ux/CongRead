import { useEffect, useLayoutEffect, useMemo, useReducer, useState, type RefObject } from 'react'
import type { AnnotationMarkKind, AnnotationRecord } from '../../../shared/ipc/contracts'
import type { BookContent, TextBlock } from '../../../shared/models'
import { findBlockIndexForOffset } from '../../../shared/text'
import { isTxtMarkRecord, MAX_PAGE_SIZE } from '../../../shared/validation'

interface Segment { kind: AnnotationMarkKind; start: number; end: number }

export function markOffset(content: BookContent, mark: AnnotationRecord) {
  if (mark.orphaned || mark.bookId !== content.book.id || !isTxtMarkRecord(mark)) return null
  const { start, end, quote } = mark
  return end.offset <= content.text.length && content.text.slice(start.offset, end.offset) === quote ? start.offset : null
}

export function indexMarkSegments(content: BookContent, blocks: TextBlock[], records: AnnotationRecord[]) {
  const rows = new Map<number, Segment[]>()
  for (const mark of records) {
    const from = markOffset(content, mark)
    if (from === null || mark.kind === 'bookmark' || mark.end?.format !== 'txt') continue
    const to = mark.end.offset
    for (let i = findBlockIndexForOffset(blocks, from); i < blocks.length && blocks[i].startOffset < to; i++) {
      const block = blocks[i]
      const segments = rows.get(i) ?? []
      segments.push({ kind: mark.kind, start: Math.max(0, from - block.startOffset),
        end: Math.min(to, block.endOffset) - block.startOffset })
      rows.set(i, segments)
    }
  }
  return rows
}

export function useReaderMarks(scrollRef: RefObject<HTMLDivElement | null>, content: BookContent | null,
  blocks: TextBlock[], virtualItems: readonly unknown[]) {
  const [revision, reload] = useReducer(n => n + 1, 0)
  const [page, setPage] = useState<{ content: BookContent; items: AnnotationRecord[]; error?: string }>()
  useEffect(() => {
    if (!content) {
      setPage(undefined)
      return
    }
    let active = true
    async function read(book: BookContent) {
      const items: AnnotationRecord[] = []
      let cursor: string | null = null
      do {
        const result = await window.congRead.annotations.listMarks({ bookId: book.book.id, pageSize: MAX_PAGE_SIZE, cursor })
        if (!active) return
        if (!result.ok) return setPage({ content: book, items, error: result.error.message })
        items.push(...result.value.items)
        cursor = result.value.nextCursor
      } while (cursor)
      setPage({ content: book, items })
    }
    void read(content).catch(() => {
      if (active) setPage({ content, items: [], error: '批注读取失败' })
    })
    return () => { active = false }
  }, [content, revision])

  const current = page?.content === content ? page : undefined
  const rows = useMemo(() => current && indexMarkSegments(current.content, blocks, current.items), [current, blocks])
  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (!scroll || !rows?.size) return
    const layers = { highlight: new Highlight(), underline: new Highlight(), note: new Highlight() }
    // Search uses 0 and 1. Keep its current hit readable above all annotations.
    layers.highlight.priority = -3
    layers.underline.priority = -2
    layers.note.priority = -1
    for (const row of scroll.querySelectorAll<HTMLElement>('.text-block[data-index]')) {
      const index = Number(row.dataset.index)
      const node = row.firstChild
      if (!(node instanceof Text) || node.data !== blocks[index]?.text) continue
      for (const segment of rows.get(index) ?? []) {
        layers[segment.kind].add(new StaticRange({ startContainer: node, startOffset: segment.start,
          endContainer: node, endOffset: segment.end }))
      }
    }
    for (const [kind, layer] of Object.entries(layers)) {
      if (layer.size) CSS.highlights.set('congread-' + kind, layer)
    }
    return () => {
      for (const [kind, layer] of Object.entries(layers)) {
        const key = 'congread-' + kind
        if (CSS.highlights.get(key) === layer) CSS.highlights.delete(key)
      }
    }
  }, [rows, blocks, scrollRef, virtualItems])
  return { reload, current }
}
