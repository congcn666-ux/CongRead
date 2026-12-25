import { useState } from 'react'
import { LOCATOR_SCHEMA_VERSION, type EpubLocator, type Locator } from '../../../shared/locator/types'
import { useTr } from '../../i18n'
import type { ChapterPositionSource } from '../chapters/useCurrentChapter'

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
  const tr = useTr()
  const [status, setStatus] = useState<'idle' | 'saving' | 'added' | 'failed'>('idle')
  const statusText = {
    idle: '',
    saving: tr('正在添加…', 'Adding…'),
    added: tr('已添加书签', 'Bookmark added'),
    failed: tr('添加失败，请重试', 'Failed to add bookmark'),
  }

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
        onClick={() => void addBookmark()}>{tr('添加书签', 'Add Bookmark')}</button>
      <span className="bookmark-status" role="status" aria-label={tr('书签状态', 'Bookmark status')}>{statusText[status]}</span>
    </div>
  )
}
