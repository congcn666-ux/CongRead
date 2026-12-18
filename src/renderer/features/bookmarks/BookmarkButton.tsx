import { useState } from 'react'
import { LOCATOR_SCHEMA_VERSION, type EpubLocator, type Locator } from '../../../shared/locator/types'
import type { ChapterPositionSource } from '../chapters/useCurrentChapter'

const statusText = {
  idle: '',
  saving: '正在添加…',
  added: '已添加书签',
  failed: '添加失败，请重试',
}

export function BookmarkButton({
  positionSource,
  getEpubBookmark,
  getCustomBookmark,
  onAdded,
}: {
  positionSource: ChapterPositionSource
  getEpubBookmark?: () => { readonly locator: EpubLocator; readonly quote: string | null } | null
  getCustomBookmark?: () => { readonly locator: Locator; readonly quote: string | null } | null
  onAdded(): void
}) {
  const [status, setStatus] = useState<keyof typeof statusText>('idle')

  const addBookmark = async () => {
    if (status === 'saving') return
    const position = positionSource.getSnapshot()
    if (!position) return
    const customBookmark = getCustomBookmark?.() ?? getEpubBookmark?.() ?? null

    setStatus('saving')
    try {
      const result = await window.congRead.annotations.create({
        bookId: position.bookId,
        contentHash: position.contentHash,
        kind: 'bookmark',
        start: customBookmark
          ? customBookmark.locator
          : { schemaVersion: LOCATOR_SCHEMA_VERSION, format: 'txt', offset: position.offset },
        end: null,
        quote: customBookmark ? customBookmark.quote : null,
        note: null,
      })
      setStatus(result.ok ? 'added' : 'failed')
      if (result.ok) onAdded()
    } catch {
      setStatus('failed')
    }
  }

  return (
    <div className="bookmark-control">
      <button className="toolbar-button bookmark-trigger" type="button" aria-disabled={status === 'saving' || undefined}
        onClick={() => void addBookmark()}>添加书签</button>
      <span className="bookmark-status" role="status" aria-label="书签状态">{statusText[status]}</span>
    </div>
  )
}
