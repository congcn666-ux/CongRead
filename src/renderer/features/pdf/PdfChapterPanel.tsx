import { useEffect, useMemo, useRef } from 'react'
import type { PdfLocator } from '../../../shared/locator'
import type { PdfOutlineItem } from '../../../shared/pdf/inspection'
import { localizeMessage, useLocale, useTr } from '../../i18n'

interface FlatOutlineEntry {
  readonly key: string
  readonly title: string
  readonly level: number
  readonly locator: PdfLocator | null
}

function flattenOutline(items: readonly PdfOutlineItem[], level = 0, prefix = 'o'): FlatOutlineEntry[] {
  const flat: FlatOutlineEntry[] = []
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!
    const key = `${prefix}-${i}`
    flat.push({
      key,
      title: item.title,
      level,
      locator: item.locator,
    })
    if (item.children.length > 0) {
      flat.push(...flattenOutline(item.children, level + 1, key))
    }
  }
  return flat
}

export interface PdfChapterPanelProps {
  readonly items: readonly PdfOutlineItem[]
  readonly loading?: boolean
  readonly truncated?: boolean
  readonly activePageIndex: number
  readonly onNavigate: (locator: PdfLocator) => void
  readonly onClose: () => void
}

export function PdfChapterPanel({
  items,
  loading = false,
  truncated = false,
  activePageIndex,
  onNavigate,
  onClose,
}: PdfChapterPanelProps) {
  const locale = useLocale()
  const tr = useTr()
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true })
  }, [])

  const flatItems = useMemo(() => flattenOutline(items), [items])

  const activeKey = useMemo(() => {
    let bestKey: string | null = null
    let bestPage = -1
    for (const entry of flatItems) {
      if (!entry.locator) continue
      const page = entry.locator.pageIndex
      if (page <= activePageIndex && page >= bestPage) {
        bestPage = page
        bestKey = entry.key
      }
    }
    return bestKey
  }, [flatItems, activePageIndex])

  return (
    <aside
      id="book-chapters"
      role="region"
      aria-label={tr('目录', 'Contents')}
      className="book-search-panel chapter-panel"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="book-search-heading">
        <h2>{tr('目录', 'Contents')}</h2>
        <button
          ref={closeRef}
          className="toolbar-button"
          type="button"
          aria-label={tr('关闭目录', 'Close contents')}
          onClick={onClose}
        >
          ×
        </button>
      </div>
      {loading ? (
        <p className="book-search-status" role="status">{tr('正在读取目录…', 'Loading contents…')}</p>
      ) : flatItems.length === 0 ? (
        <p className="book-search-status" role="status">{tr('本书未提供目录。', 'This PDF does not include an outline.')}</p>
      ) : (
        <>
          {truncated && (
            <p className="book-search-status" role="status">{tr('目录条目过多，仅显示前部分内容。', 'Outline truncated due to length.')}</p>
          )}
          <ol className="book-search-snippets chapter-list" aria-label={tr('章节目录', 'Table of contents')}>
            {flatItems.map((entry) => {
              const indent = `${12 + Math.min(entry.level, 5) * 16}px`
              if (!entry.locator) {
                return (
                  <li key={entry.key}>
                    <span className="chapter-item pdf-outline-group" style={{ paddingLeft: indent }}>
                      {localizeMessage(entry.title, locale)}
                    </span>
                  </li>
                )
              }
              const target = entry.locator
              const current = entry.key === activeKey
              return (
                <li key={entry.key}>
                  <button
                    type="button"
                    className="book-search-hit chapter-item pdf-outline-item"
                    aria-current={current ? 'location' : undefined}
                    style={{ paddingLeft: indent }}
                    onClick={() => onNavigate(target)}
                  >
                    <span className="pdf-outline-title">{localizeMessage(entry.title, locale)}</span>
                    <span className="pdf-outline-page">
                      {locale === 'en' ? `p. ${target.pageIndex + 1}` : `第 ${target.pageIndex + 1} 页`}
                    </span>
                  </button>
                </li>
              )
            })}
          </ol>
        </>
      )}
    </aside>
  )
}
