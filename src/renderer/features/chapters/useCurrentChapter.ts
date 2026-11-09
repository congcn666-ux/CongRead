import { useEffect, useState } from 'react'
import type { ChapterItem } from '../../../shared/chapters/contracts'

export interface ChapterReadingPosition {
  readonly bookId: string
  readonly contentHash: string
  readonly offset: number
  readonly session: number
  readonly scrollRevision: number
}
export interface ChapterPositionSource {
  getSnapshot(): ChapterReadingPosition | null
  isCurrent(position: ChapterReadingPosition): boolean
  subscribe(listener: () => void): () => void
}

/** Follow the live reading anchor without moving either scroll surface or saving progress. */
export function useCurrentChapter(bookId: string, revision: string | null, visibleCount: number,
  source: ChapterPositionSource | undefined, onConflict: () => void, retryVersion = 0) {
  const [chapter, setChapter] = useState<ChapterItem | null | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    setChapter(undefined); setError(null)
    if (!source || revision === null) return
    if (visibleCount === 0) { setChapter(null); return }
    let active = true, running = false, dirty = false
    let lastPosition: string | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    const schedule = () => {
      dirty = true
      if (!active || running || timer !== null) return
      timer = setTimeout(() => { timer = null; void run() }, 150)
    }
    const run = async () => {
      if (!active || running) return
      dirty = false
      const position = source.getSnapshot()
      if (!position || position.bookId !== bookId) return
      const key = JSON.stringify(position)
      if (key === lastPosition) return
      lastPosition = key; running = true
      try {
        const response = await window.congRead.chapters.locate({ schemaVersion: 1, bookId, revision,
          contentHash: position.contentHash, locator: { schemaVersion: 1, format: 'txt', offset: position.offset } })
        // isCurrent reads synchronous Reader refs, even before React has rendered the next scroll.
        if (!active || !source.isCurrent(position)) return
        if (!response.ok) {
          setError('无法确认当前章节，可重新加载目录。')
          if (response.error.code === 'CONFLICT') onConflict()
          return
        }
        setChapter(response.value.chapter); setError(null)
      } catch { if (active && source.isCurrent(position)) setError('无法确认当前章节，可重新加载目录。') }
      finally { running = false; if (active && dirty) schedule() }
    }
    const unsubscribe = source.subscribe(schedule)
    void run()
    return () => {
      active = false
      if (timer !== null) clearTimeout(timer)
      unsubscribe()
    }
  }, [bookId, revision, visibleCount, source, onConflict, retryVersion])
  return { chapter, error }
}
