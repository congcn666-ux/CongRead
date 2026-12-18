import { useEffect, useRef } from 'react'
import type { EpubNavigationItem } from '../../../shared/epub'

interface Props {
  readonly items: readonly EpubNavigationItem[]
  readonly activeSpineIndex: number
  readonly onNavigate: (item: EpubNavigationItem) => void
  readonly onClose: () => void
}

export function EpubChapterPanel({ items, activeSpineIndex, onNavigate, onClose }: Props) {
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true })
  }, [])

  const activeIndex = (() => {
    let matched = -1
    for (let i = 0; i < items.length; i++) {
      if (items[i]!.locator.spineIndex <= activeSpineIndex) matched = i
      else break
    }
    return matched
  })()

  return (
    <aside
      id="book-chapters"
      role="region"
      aria-label="目录"
      className="book-search-panel chapter-panel"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="book-search-heading">
        <h2>目录</h2>
        <button
          ref={closeRef}
          className="toolbar-button"
          type="button"
          aria-label="关闭目录"
          onClick={onClose}
        >
          ×
        </button>
      </div>
      {items.length === 0 ? (
        <p className="book-search-status" role="status">本书未提供目录。</p>
      ) : (
        <ol className="book-search-snippets chapter-list" aria-label="章节目录">
          {items.map((item, index) => {
            const current = index === activeIndex
            return (
              <li key={item.id}>
                <button
                  type="button"
                  className="book-search-hit chapter-item"
                  aria-current={current ? 'location' : undefined}
                  style={{ paddingLeft: `${12 + Math.min(item.level, 5) * 16}px` }}
                  onClick={() => onNavigate(item)}
                >
                  {item.title}
                </button>
              </li>
            )
          })}
        </ol>
      )}
    </aside>
  )
}
