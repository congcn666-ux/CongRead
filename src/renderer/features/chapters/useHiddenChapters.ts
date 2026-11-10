import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChapterHiddenChoice, ChapterHiddenStatus, ChapterItem } from '../../../shared/chapters/contracts'

export interface ChapterContentIdentity { readonly contentHash: string; readonly contentLength: number }

/** One mounted reader/panel session owns all hidden reads and serialized writes. */
export function useHiddenChapters(bookId: string, identity: ChapterContentIdentity | null,
  onChanged: () => void) {
  const [status, setStatus] = useState<ChapterHiddenStatus | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [undo, setUndo] = useState<(ChapterHiddenChoice & { readonly revision: string }) | null>(null)
  const active = useRef(false), locked = useRef(false), read = useRef(0)
  const latest = useRef<ChapterHiddenStatus | null>(null)
  const currentIdentity = useRef(identity)
  currentIdentity.current = identity
  useEffect(() => {
    active.current = true
    return () => { active.current = false; ++read.current }
  }, [])
  const matches = useCallback((value: ChapterContentIdentity) => active.current && currentIdentity.current !== null &&
    value.contentHash === currentIdentity.current.contentHash && value.contentLength === currentIdentity.current.contentLength, [])

  const refresh = useCallback(async () => {
    const expected = currentIdentity.current, token = ++read.current
    if (!expected || !active.current) return null
    try {
      const response = await window.congRead.chapters.hiddenStatus({ schemaVersion: 1, bookId })
      if (!matches(expected) || token !== read.current) return null
      if (!response.ok) throw new Error('read')
      if (!matches(response.value) || response.value.bookId !== bookId) {
        latest.current = null; setStatus(null)
        setError('书籍内容已变化，请关闭阅读器后重新打开。')
        return null
      }
      latest.current = response.value; setStatus(response.value); setError(null)
      return response.value
    } catch {
      if (matches(expected) && token === read.current) {
        latest.current = null; setStatus(null); setError('无法读取已隐藏章节，请重试。')
      }
      return null
    }
  }, [bookId, matches])

  const mutate = async (operation: 'hide' | 'restore', item: ChapterItem | ChapterHiddenChoice,
    revision: string | null, beforeRefresh?: () => void) => {
    const expected = currentIdentity.current
    if (!expected || !active.current || locked.current) return false
    locked.current = true; setPending(true); setError(null); setNotice(null)
    try {
      const hidden = latest.current ?? await refresh()
      if (!hidden || !matches(expected)) return false
      const response = operation === 'hide' && 'id' in item && revision
        ? await window.congRead.chapters.hide({ schemaVersion: 1, bookId, contentHash: expected.contentHash,
          revision, hiddenRevision: hidden.revision, chapterId: item.id })
        : operation === 'restore' && 'startOffset' in item
          ? await window.congRead.chapters.restore({ schemaVersion: 1, bookId, revision: revision!, startOffset: item.startOffset })
          : null
      if (!matches(expected) || !response) return false
      if (!response.ok) {
        if (response.error.code === 'CONFLICT') {
          setUndo(null)
          onChanged()
          await refresh()
          if (matches(expected)) setError('目录已变化，本次操作未完成。已重新加载，请再试一次。')
        } else setError(operation === 'hide' ? '隐藏章节失败，请重试。' : '恢复章节失败，请重试。')
        return false
      }
      beforeRefresh?.()
      onChanged()
      const fresh = await refresh()
      if (!matches(expected)) return false
      if (operation === 'hide' && 'id' in item) {
        setUndo(fresh ? { startOffset: item.start.offset, title: item.title, recognized: true, revision: fresh.revision } : null)
        setNotice(`已隐藏“${item.title}”，正文和阅读位置保持不变。`)
      } else {
        setUndo(null)
        setNotice('recognized' in item && !item.recognized ? '已取消隐藏；此项目前未被识别为章节。' : '已恢复章节。')
      }
      return true
    } catch {
      if (matches(expected)) setError('操作未完成，请重新加载后重试。')
      return false
    } finally {
      if (matches(expected)) { locked.current = false; setPending(false) }
    }
  }
  return { status, pending, error, notice, undo, refresh,
    hide: (item: ChapterItem, revision: string, beforeRefresh?: () => void) => mutate('hide', item, revision, beforeRefresh),
    restore: (item: ChapterHiddenChoice, revision: string, beforeRefresh?: () => void) => mutate('restore', item, revision, beforeRefresh) }
}
