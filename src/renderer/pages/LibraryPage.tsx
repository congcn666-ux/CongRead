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
import { OrganizeDialog } from '../features/library/OrganizeDialog'
import { useShelf } from '../features/library/useShelf'
import { useAppStore } from '../stores/app-store'
import { ErrorBanner } from '../components/ErrorBanner'
import { LanguageButton } from '../components/LanguageDialog'
import { ThemeButton } from '../components/ThemeDialog'
import { UpdateSettingsDialog } from '../features/updates/UpdateSettingsDialog'
import { getBookStatusLabels, localizeMessage, useLocale, useTr, type ResolvedLocale } from '../i18n'

function formatRecentTime(book: Book, locale: ResolvedLocale): string {
  const date = new Date(book.lastReadAt ?? book.importedAt)
  const today = new Date()
  const intlLocale = locale === 'en' ? 'en-US' : 'zh-CN'
  if (date.toDateString() === today.toDateString()) {
    const time = date.toLocaleTimeString(intlLocale, { hour: '2-digit', minute: '2-digit' })
    return locale === 'en' ? `Today ${time}` : `今天 ${time}`
  }
  return date.toLocaleDateString(intlLocale, { year: 'numeric', month: 'short', day: 'numeric' })
}

export function LibraryPage({ onOpenTheme, onOpenLanguage, active = true }: {
  onOpenTheme(): void
  onOpenLanguage?: () => void
  active?: boolean
}) {
  const locale = useLocale()
  const tr = useTr()
  const statusLabels = getBookStatusLabels(locale)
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
      else setError(locale === 'en' ? 'No local files received. Drop ebooks or folders to import.' : '未收到本地文件，请拖入电子书或文件夹。')
    })
  }, [active, showTrash, showStats, showSearch, editing, details, loading, importBook, setError, locale])
  useLayoutEffect(() => {
    if (!active || showTrash || showStats || showSearch || editing || details || !shelfFocusBookId) return
    const book = books.find(item => item.id === shelfFocusBookId)
    if (!book) return
    const target = window.document.querySelector<HTMLButtonElement>(`[data-open-book-id="${CSS.escape(book.id)}"]`)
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
    const prompt = locale === 'en'
      ? `Remove "${book.title}" from your library?\n\nYour original file will not be deleted.`
      : `从书架删除《${book.title}》？\n\n原始文件不会被删除。`
    if (window.confirm(prompt)) {
      const request = await deleteBook(book.id)
      if (request) setUndo({ title: book.title, request })
    }
  }

  const refreshShelf = async () => {
    const result = await window.congRead.listBooks().catch(() => null)
    if (!result?.ok) {
      throw new Error(locale === 'en'
        ? 'Book restored, but refreshing the library failed. Please reopen your library.'
        : '书籍已恢复，书架刷新失败，请重新打开书架。')
    }
    useAppStore.setState({ books: sortBooksByRecent(result.value), error: null })
  }
  const undoDelete = async () => {
    if (!undo || restoring) return
    setRestoring(true)
    const result = await window.congRead.library.restoreBook(undo.request).catch(() => null)
    if (result?.ok) await refreshShelf().catch((err: Error) => setError(err.message))
    else setError(result ? localizeMessage(result.error.message, locale) : tr('撤销失败，请从回收站恢复。', 'Undo failed. Restore the book from Trash.'))
    focusAfterUndo.current = document.activeElement === document.body || document.activeElement === undoButton.current
    setRestoring(false)
    setUndo(null)
  }

  const handleSelectSearchHit = async (hit: SearchHit): Promise<SearchHitSelectionResult> => {
    const result = await window.congRead.readBook(hit.bookId).catch(() => null)
    if (!result) {
      return { ok: false, message: tr('无法打开该书籍，请稍后重试。', 'Unable to open this book. Please try again later.') }
    }
    if (!result.ok) {
      if (result.error.code === 'BOOK_NOT_FOUND') {
        await refreshShelf().catch(() => undefined)
        return {
          ok: false,
          message: tr('该书籍已被移入回收站或删除，搜索结果已失效。', 'This book was moved to Trash or deleted. Search results are outdated.'),
          refresh: true,
        }
      }
      return { ok: false, message: localizeMessage(result.error.message, locale) }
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
      <Suspense fallback={<main className="library-page" aria-busy="true">{tr('正在加载…', 'Loading…')}</main>}>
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
      <Suspense fallback={<main className="library-page" aria-busy="true">{tr('正在加载…', 'Loading…')}</main>}>
        <TrashPage onRestored={refreshShelf} onBack={() => {
          setShowTrash(false)
          requestAnimationFrame(() => trashButton.current?.focus())
        }} />
      </Suspense>
    )
  }

  if (showStats) {
    return (
      <Suspense fallback={<main className="library-page" aria-busy="true">{tr('正在加载…', 'Loading…')}</main>}>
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
          <p className="subtitle">{tr('回到文字里，接着上次的地方读。', 'Pick up right where you left off.')}</p>
        </div>
        <div className="library-actions">
          <div className="library-action-group">
            <button type="button" ref={searchButton} className="secondary-button" disabled={loading || restoring}
              onClick={() => { setUndo(null); setShowSearch(true) }}>{tr('全库搜索', 'Search')}</button>
            <button type="button" ref={statsButton} className="secondary-button" onClick={() => setShowStats(true)}>
              {tr('阅读统计', 'Stats')}
            </button>
            <button type="button" ref={trashButton} className="secondary-button" disabled={loading || restoring}
              onClick={() => { setUndo(null); setShowTrash(true) }}>{tr('回收站', 'Trash')}</button>
          </div>
          <div className="library-action-group">
            <button className="secondary-button" type="button" onClick={() => void importBook('folder')} disabled={loading}>
              {tr('导入文件夹', 'Folder')}
            </button>
            <BackupDialog disabled={loading || restoring} onRestored={refreshShelf} />
            <ThemeButton className="secondary-button" disabled={loading} onOpen={onOpenTheme} />
            {onOpenLanguage && <LanguageButton className="secondary-button" disabled={loading} onOpen={onOpenLanguage} />}
            <UpdateSettingsDialog />
          </div>
          {books.length > 0 && <button className="primary-button" type="button" onClick={() => void importBook()} disabled={loading}>
            <span aria-hidden="true">＋</span>
            {loading ? tr('处理中…', 'Importing…') : tr('导入电子书', 'Import')}
          </button>}
        </div>
      </header>

      {batch && <BatchStatus key={batch.id} />}
      <ErrorBanner message={error} onDismiss={() => setError(null)} />
      {undo && <div className="trash-undo" role="status">
        <span>{locale === 'en' ? `"${undo.title}" moved to Trash` : `《${undo.title}》已移入回收站`}</span>
        <button className="secondary-button" ref={undoButton} type="button" disabled={restoring}
          onClick={() => void undoDelete()}>{restoring ? tr('恢复中…', 'Restoring…') : tr('撤销删除', 'Undo')}</button>
      </div>}

      {loading && books.length === 0 ? (
        <section className="empty-state" aria-busy="true">
          <div className="book-mark" aria-hidden="true">{tr('读', 'R')}</div>
          <h2>{tr('正在整理书架…', 'Loading library…')}</h2>
        </section>
      ) : books.length === 0 ? (
        <section className="empty-state">
          <div className="book-mark" aria-hidden="true">{tr('读', 'R')}</div>
          <h2>{tr('书架还是空的', 'Your library is empty')}</h2>
          <p>{tr('导入本地 TXT、EPUB 或 PDF，安静地开始阅读。', 'Import local TXT, EPUB, or PDF books for quiet offline reading.')}</p>
          <button className="primary-button" type="button" onClick={() => void importBook()}>
            {tr('选择电子书', 'Choose Ebooks')}
          </button>
          <button className="sample-book" type="button" onClick={() => void importBook('sample')}>
            {tr('添加离线示例《过桥的风》', 'Add offline sample book')}
          </button>
        </section>
      ) : (
        <section aria-label={tr('我的书架', 'My Library')}>
          <div className="section-heading">
            <h2>{tr('我的书架', 'My Library')}</h2>
            <span aria-live="polite">
              {visible.length === books.length ? '' : visible.length + ' / '}
              {locale === 'en' ? `${books.length} ${books.length === 1 ? 'book' : 'books'}` : `${books.length} 本`}
            </span>
            {!selecting && <button className="secondary-button shelf-select-toggle" type="button"
              onClick={() => setSelecting(true)}>{tr('选择', 'Select')}</button>}
          </div>
          {selecting && <div className="shelf-selection" role="group" aria-label={tr('批量选择', 'Batch selection')}>
            <span role="status" aria-label={tr('选择状态', 'Selection status')}>
              {locale === 'en' ? `${selectedIds.length} selected` : `已选 ${selectedIds.length} 本`}
            </span>
            <button className="secondary-button" type="button" onClick={() => setSelectedIds(visible.map(book => book.id))}>
              {tr('全选当前结果', 'Select visible')}
            </button>
            <button className="secondary-button" type="button" onClick={stopSelecting}>{tr('取消选择', 'Done')}</button>
          </div>}
          {failed && <div className="shelf-error" role="alert">
            {tr('未能读取书架分类。', 'Unable to load library filters.')}
            <button className="secondary-button" onClick={reload}>{tr('重试', 'Retry')}</button>
          </div>}
          {data && <ShelfFilters query={query} tags={data.tags} onChange={changeQuery} />}
          {!visible.length && <p className="shelf-empty" role="status">{tr('没有符合条件的书籍', 'No matching books')}</p>}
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
                    data-open-book-id={book.id}
                    aria-label={locale === 'en' ? `Open "${book.title}"` : `打开《${book.title}》`}
                    onClick={() => openBook(book.id)}
                  >
                    <BookCover key={record?.coverAssetId ?? 'default'} book={book} assetId={record?.coverAssetId} />
                    <div className="book-details">
                      <h3>{book.title}</h3>
                      {record?.author && <p>{record.author}</p>}
                      <p>{book.progress.percentage > 0
                        ? (locale === 'en' ? `${book.progress.percentage.toFixed(1)}% read` : `已读 ${book.progress.percentage.toFixed(1)}%`)
                        : record && record.status !== 'unread'
                          ? tr('阅读进度 0%', 'Progress 0%')
                          : tr('尚未开始', 'Not started')}</p>
                      <div className="progress-track" aria-label={locale === 'en'
                        ? `Reading progress ${book.progress.percentage.toFixed(1)}%`
                        : `阅读进度 ${book.progress.percentage.toFixed(1)}%`}>
                        <span style={{ width: `${book.progress.percentage}%` }} />
                      </div>
                      <time dateTime={book.lastReadAt ?? book.importedAt}>{formatRecentTime(book, locale)}</time>
                    </div>
                  </button>
                  {record && <div className="book-organization">
                    {selecting && <label className="book-select">
                      <input type="checkbox" checked={selectedIds.includes(book.id)}
                        aria-label={locale === 'en' ? `Select "${book.title}"` : `选择《${book.title}》`}
                        onChange={() => toggleSelected(book.id)} />
                    </label>}
                    <strong className="book-status-badge" data-status={record.status}>{statusLabels[record.status]}</strong>
                    <span title={names}>{names || tr('无标签', 'No tags')}</span>
                    <button type="button" className="toolbar-button"
                      aria-label={locale === 'en' ? `Book details for "${book.title}"` : '书籍信息《' + book.title + '》'}
                      aria-haspopup="dialog" onClick={() => setDetails(book)}>{tr('书籍信息', 'Details')}</button>
                    <button type="button" className="toolbar-button"
                      aria-label={locale === 'en' ? `Organize "${book.title}"` : '整理《' + book.title + '》'}
                      aria-haspopup="dialog" onClick={() => setEditing(book.id)}>{tr('整理', 'Organize')}</button>
                  </div>}
                  <button
                    className="delete-button"
                    disabled={restoring}
                    type="button"
                    onClick={() => void confirmDelete(book)}
                    aria-label={locale === 'en' ? `Delete "${book.title}"` : `删除《${book.title}》`}
                    title={tr('从书架删除', 'Remove from library')}
                  >
                    {tr('删除', 'Remove')}
                  </button>
                </article>
              )
            })}
          </div>
          {visible.length > limit && <button className="secondary-button shelf-more" onClick={() => setLimit(limit + 36)}>
            {tr('显示更多', 'Show more')}
          </button>}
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
      <footer className="privacy-note">
        {tr('书籍与阅读记录只保存在这台设备上', 'Your books and reading records stay strictly on this device')}
      </footer>
    </main>
  )
}
