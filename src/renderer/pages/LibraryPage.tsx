import { BackupDialog } from './BackupDialog'
import { BookCover } from '../features/library/BookCover'
import { MetadataDialog } from '../features/library/MetadataDialog'
import { useShelfDrop } from '../features/library/useShelfDrop'
import { BatchStatus } from './BatchStatus'
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { SearchHitSelectionResult } from './LibrarySearchPage'

const ReadingStatsPage = lazy(() => import('./ReadingStatsPage').then((module) => ({ default: module.ReadingStatsPage })))
const TrashPage = lazy(() => import('./TrashPage').then((module) => ({ default: module.TrashPage })))
const LibrarySearchPage = lazy(() => import('./LibrarySearchPage').then((module) => ({ default: module.LibrarySearchPage })))
import type { SearchHit } from '../../shared/search'
import type { RestoreBookRequest } from '../../shared/ipc'
import { DEFAULT_SHELF_QUERY, queryShelf, type ShelfQuery } from '../../shared/domain'
import { ShelfFilters } from '../features/library/ShelfFilters'
import type { Book } from '../../shared/models'
import { sortBooksByRecent } from '../../shared/models'
import { OrganizeDialog, statusLabels } from '../features/library/OrganizeDialog'
import { useShelf } from '../features/library/useShelf'
import { useAppStore } from '../stores/app-store'
import { ErrorBanner } from '../components/ErrorBanner'
import { ThemeButton } from '../components/ThemeDialog'
import { UpdateSettingsDialog } from '../features/updates/UpdateSettingsDialog'

function formatRecentTime(book: Book): string {
  const date = new Date(book.lastReadAt ?? book.importedAt)
  const today = new Date()
  if (date.toDateString() === today.toDateString()) {
    return `今天 ${date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`
  }
  return date.toLocaleDateString('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' })
}

export function LibraryPage({ onOpenTheme, active = true }: { onOpenTheme(): void; active?: boolean }) {
  const { books, batch, loading, error, importBook, openBook, openBookWithTarget, deleteBook, setError, shelfFocusBookId } = useAppStore()
  const { data, failed, reload, setData } = useShelf(books)
  const [editing, setEditing] = useState<string | null>(null)
  const [showStats, setShowStats] = useState(false)
  const [showSearch, setShowSearch] = useState(false)
  const [details, setDetails] = useState<Book | null>(null)
  const [showTrash, setShowTrash] = useState(false)
  const searchButton = useRef<HTMLButtonElement>(null)
  const trashButton = useRef<HTMLButtonElement>(null)
  const [undo, setUndo] = useState<{ title: string; request: RestoreBookRequest } | null>(null)
  const [restoring, setRestoring] = useState(false)
  const undoButton = useRef<HTMLButtonElement>(null)
  const focusAfterUndo = useRef(false)
  useLayoutEffect(() => {
    if (focusAfterUndo.current && !restoring) {
      focusAfterUndo.current = false
      trashButton.current?.focus()
    }
  }, [restoring])
  useEffect(() => {
    if (!undo) return
    undoButton.current?.focus({ preventScroll: true })
    const timer = setTimeout(() => {
      if (document.activeElement === undoButton.current) trashButton.current?.focus({ preventScroll: true })
      setUndo(null)
    }, 10_000)
    return () => clearTimeout(timer)
  }, [undo])
  const drop = useShelfDrop(!active || showTrash || showSearch || loading || !!editing || !!details)
  useEffect(() => {
    if (!active || showTrash || showStats || showSearch || editing || details || loading) return
    return window.congRead.onFileDrop(count => {
      if (count) void importBook('drop')
      else setError('未收到本地文件，请拖入电子书或文件夹。')
    })
  }, [active, showTrash, showStats, showSearch, editing, details, loading, importBook, setError])
  useLayoutEffect(() => {
    if (!active || showTrash || showStats || showSearch || editing || details || !shelfFocusBookId) return
    const book = books.find(item => item.id === shelfFocusBookId)
    if (!book) return
    const target = window.document.querySelector<HTMLButtonElement>(`[aria-label="打开《${CSS.escape(book.title)}》"]`)
    target?.focus({ preventScroll: true })
    useAppStore.setState({ shelfFocusBookId: null })
  }, [active, books, details, editing, shelfFocusBookId, showSearch, showStats, showTrash])
  useEffect(() => {
    if (!active || showTrash || showStats || showSearch || editing || details) return
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        setUndo(null)
        setShowSearch(true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, showTrash, showStats, showSearch, editing, details])
  const statsButton = useRef<HTMLButtonElement>(null)
  const current = editing && data?.books.get(editing)
  const [query, setQuery] = useState(DEFAULT_SHELF_QUERY)
  const [limit, setLimit] = useState(36)
  const [selecting, setSelecting] = useState(false)
  const [selectedIds, setSelectedIds] = useState<readonly string[]>([])
  const changeQuery = (next: ShelfQuery) => {
    setQuery(next)
    setLimit(36)
  }
  const visible = useMemo(() => {
    if (!data || !books.every(book => data.books.has(book.id))) return books
    const byId = new Map(books.map(book => [book.id, book]))
    return queryShelf(books.map(book => data.books.get(book.id)!), query).map(row => byId.get(row.id)!)
  }, [books, data, query])
  const visibleKey = visible.map(book => book.id).join('\n')
  useEffect(() => {
    if (!selecting) return
    const allowed = new Set(visible.map(book => book.id))
    setSelectedIds(ids => {
      const next = ids.filter(id => allowed.has(id))
      return next.length === ids.length ? ids : next
    })
  }, [selecting, visible, visibleKey])
  const toggleSelected = (bookId: string) => {
    setSelectedIds(ids => ids.includes(bookId) ? ids.filter(id => id !== bookId) : [...ids, bookId])
  }
  const stopSelecting = () => {
    setSelecting(false)
    setSelectedIds([])
  }

  const confirmDelete = async (book: Book) => {
    if (window.confirm(`从书架删除《${book.title}》？\n\n原始文件不会被删除。`)) {
      const request = await deleteBook(book.id)
      if (request) setUndo({ title: book.title, request })
    }
  }

  const refreshShelf = async () => {
    const result = await window.congRead.listBooks().catch(() => null)
    if (!result?.ok) throw new Error('书籍已恢复，书架刷新失败，请重新打开书架。')
    useAppStore.setState({ books: sortBooksByRecent(result.value), error: null })
  }
  const undoDelete = async () => {
    if (!undo || restoring) return
    setRestoring(true)
    const result = await window.congRead.library.restoreBook(undo.request).catch(() => null)
    if (result?.ok) await refreshShelf().catch((error: Error) => setError(error.message))
    else setError(result?.error.message ?? '撤销失败，请从回收站恢复。')
    focusAfterUndo.current = document.activeElement === document.body || document.activeElement === undoButton.current
    setRestoring(false)
    setUndo(null)
  }

  const handleSelectSearchHit = async (hit: SearchHit): Promise<SearchHitSelectionResult> => {
    const result = await window.congRead.readBook(hit.bookId).catch(() => null)
    if (!result) {
      return { ok: false, message: '无法打开该书籍，请稍后重试。' }
    }
    if (!result.ok) {
      if (result.error.code === 'BOOK_NOT_FOUND') {
        await refreshShelf().catch(() => undefined)
        return { ok: false, message: '该书籍已被移入回收站或删除，搜索结果已失效。', refresh: true }
      }
      return { ok: false, message: result.error.message }
    }
    const { text, highlight } = hit.snippet
    openBookWithTarget(result.value, {
      bookId: hit.bookId,
      field: hit.field,
      sourceId: hit.sourceId,
      locator: hit.locator,
      matchLength: hit.matchLength,
      matchedText: text.slice(highlight.start, highlight.end),
      snippetText: text,
    })
    return { ok: true }
  }

  if (showSearch) {
    return (
      <Suspense fallback={<main className="library-page" aria-busy="true">正在加载…</main>}>
        <LibrarySearchPage
          books={books}
          onSelectHit={handleSelectSearchHit}
          onBack={() => {
            setShowSearch(false)
            requestAnimationFrame(() => searchButton.current?.focus())
          }}
        />
      </Suspense>
    )
  }

  if (showTrash) {
    return (
      <Suspense fallback={<main className="library-page" aria-busy="true">正在加载…</main>}>
        <TrashPage onRestored={refreshShelf} onBack={() => {
          setShowTrash(false)
          requestAnimationFrame(() => trashButton.current?.focus())
        }} />
      </Suspense>
    )
  }

  if (showStats) {
    return (
      <Suspense fallback={<main className="library-page" aria-busy="true">正在加载…</main>}>
        <ReadingStatsPage onBack={() => {
          setShowStats(false)
          requestAnimationFrame(() => statsButton.current?.focus())
        }} />
      </Suspense>
    )
  }

  return (
    <main className="library-page" {...drop.handlers}>
      {drop.overlay}
      <header className="library-header">
        <div className="library-brand">
          <div className="library-brand-row">
            <span className="brand-emblem" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4.5 3.5h9.5a2 2 0 0 1 2 2v11H6a1.5 1.5 0 0 0-1.5 1.5V3.5Z" />
                <path d="M4.5 16.5A1.5 1.5 0 0 1 6 15h10" />
                <path d="M8 7.5h4.5M8 10.5h3" />
              </svg>
            </span>
            <h1>CongRead</h1>
          </div>
          <p className="subtitle">回到文字里，接着上次的地方读。</p>
        </div>
        <div className="library-actions">
          <div className="library-action-group">
            <button type="button" ref={searchButton} className="secondary-button" disabled={loading || restoring}
              onClick={() => { setUndo(null); setShowSearch(true) }}>全库搜索</button>
            <button type="button" ref={statsButton} className="secondary-button" onClick={() => setShowStats(true)}>阅读统计</button>
            <button type="button" ref={trashButton} className="secondary-button" disabled={loading || restoring}
              onClick={() => { setUndo(null); setShowTrash(true) }}>回收站</button>
          </div>
          <div className="library-action-group">
            <button className="secondary-button" type="button" onClick={() => void importBook('folder')} disabled={loading}>导入文件夹</button>
            <BackupDialog disabled={loading || restoring} onRestored={refreshShelf} />
            <ThemeButton className="secondary-button" disabled={loading} onOpen={onOpenTheme} />
            <UpdateSettingsDialog />
          </div>
          {books.length > 0 && <button className="primary-button" type="button" onClick={() => void importBook()} disabled={loading}>
            <span aria-hidden="true">＋</span>
            {loading ? '处理中…' : '导入电子书'}
          </button>}
        </div>
      </header>

      {batch && <BatchStatus key={batch.id} />}
      <ErrorBanner message={error} onDismiss={() => setError(null)} />
      {undo && <div className="trash-undo" role="status">
        <span>《{undo.title}》已移入回收站</span>
        <button className="secondary-button" ref={undoButton} type="button" disabled={restoring}
          onClick={() => void undoDelete()}>{restoring ? '恢复中…' : '撤销删除'}</button>
      </div>}

      {loading && books.length === 0 ? (
        <section className="empty-state" aria-busy="true">
          <div className="book-mark" aria-hidden="true">读</div>
          <h2>正在整理书架…</h2>
        </section>
      ) : books.length === 0 ? (
        <section className="empty-state">
          <div className="book-mark" aria-hidden="true">读</div>
          <h2>书架还是空的</h2>
          <p>导入本地 TXT、EPUB 或 PDF，安静地开始阅读。</p>
          <button className="primary-button" type="button" onClick={() => void importBook()}>
            选择电子书
          </button>
          <button className="sample-book" type="button" onClick={() => void importBook('sample')}>
            添加离线示例《过桥的风》
          </button>
        </section>
      ) : (
        <section aria-label="我的书架">
          <div className="section-heading">
            <h2>我的书架</h2>
            <span aria-live="polite">{visible.length === books.length ? '' : visible.length + ' / '}{books.length} 本</span>
            {!selecting && <button className="secondary-button shelf-select-toggle" type="button"
              onClick={() => setSelecting(true)}>选择</button>}
          </div>
          {selecting && <div className="shelf-selection" role="group" aria-label="批量选择">
            <span role="status" aria-label="选择状态">已选 {selectedIds.length} 本</span>
            <button className="secondary-button" type="button" onClick={() => setSelectedIds(visible.map(book => book.id))}>全选当前结果</button>
            <button className="secondary-button" type="button" onClick={stopSelecting}>取消选择</button>
          </div>}
          {failed && <div className="shelf-error" role="alert">未能读取书架分类。<button className="secondary-button" onClick={reload}>重试</button></div>}
          {data && <ShelfFilters query={query} tags={data.tags} onChange={changeQuery} />}
          {!visible.length && <p className="shelf-empty" role="status">没有符合条件的书籍</p>}
          <div className="book-grid">
            {visible.slice(0, limit).map(book => {
              const record = data?.books.get(book.id)
              const names = record?.tagIds.map(id => data?.tags.get(id)?.name).filter(Boolean).join(' · ')
              return (
                <article className={selectedIds.includes(book.id) ? 'book-card is-selected' : 'book-card'} key={book.id}
                  onFocus={event => {
                    event.currentTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
                  }}>
                  <button
                    className="book-open"
                    type="button"
                    aria-label={`打开《${book.title}》`}
                    onClick={() => openBook(book.id)}
                  >
                    <BookCover key={record?.coverAssetId ?? 'default'} book={book} assetId={record?.coverAssetId} />
                    <div className="book-details">
                      <h3>{book.title}</h3>
                      {record?.author && <p>{record.author}</p>}
                      <p>{book.progress.percentage > 0 ? `已读 ${book.progress.percentage.toFixed(1)}%`
                        : record && record.status !== 'unread' ? '阅读进度 0%' : '尚未开始'}</p>
                      <div className="progress-track" aria-label={`阅读进度 ${book.progress.percentage.toFixed(1)}%`}>
                        <span style={{ width: `${book.progress.percentage}%` }} />
                      </div>
                      <time dateTime={book.lastReadAt ?? book.importedAt}>{formatRecentTime(book)}</time>
                    </div>
                  </button>
                  {record && <div className="book-organization">
                    {selecting && <label className="book-select">
                      <input type="checkbox" checked={selectedIds.includes(book.id)}
                        aria-label={`选择《${book.title}》`}
                        onChange={() => toggleSelected(book.id)} />
                    </label>}
                    <strong className="book-status-badge" data-status={record.status}>{statusLabels[record.status]}</strong>
                    <span title={names}>{names || '无标签'}</span>
                    <button type="button" className="toolbar-button" aria-label={'书籍信息《' + book.title + '》'}
                      aria-haspopup="dialog" onClick={() => setDetails(book)}>书籍信息</button>
                    <button type="button" className="toolbar-button" aria-label={'整理《' + book.title + '》'}
                      aria-haspopup="dialog" onClick={() => setEditing(book.id)}>整理</button>
                  </div>}
                  <button
                    className="delete-button"
                    disabled={restoring}
                    type="button"
                    onClick={() => void confirmDelete(book)}
                    aria-label={`删除《${book.title}》`}
                    title="从书架删除"
                  >
                    删除
                  </button>
                </article>
              )
            })}
          </div>
          {visible.length > limit && <button className="secondary-button shelf-more" onClick={() => setLimit(limit + 36)}>显示更多</button>}
          {data && current && <OrganizeDialog key={current.id} book={current} data={data} onChange={next => {
            setData(next)
            if (query.tags !== 'untagged' && query.tags.some(id => !next.tags.has(id))) {
              changeQuery({ ...query, tags: query.tags.filter(id => next.tags.has(id)) })
            }
          }} onClose={() => setEditing(null)} />}
        </section>
      )}
      {details && <MetadataDialog book={details} onClose={() => setDetails(null)} onSaved={title => {
        useAppStore.setState(state => ({
          books: state.books.map(book => book.id === details.id ? { ...book, title } : book),
        }))
        setDetails(null)
      }} />}
      <footer className="privacy-note">书籍与阅读记录只保存在这台设备上</footer>
    </main>
  )
}
