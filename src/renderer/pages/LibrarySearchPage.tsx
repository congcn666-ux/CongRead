import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { BookFormat } from '../../shared/domain'
import type { Book } from '../../shared/models'
import {
  MAX_SEARCH_QUERY_LENGTH,
  SEARCH_FIELDS,
  type SearchCoverage,
  type SearchField,
  type SearchHit,
  type SearchPage,
  type SearchQueryInput,
} from '../../shared/search'
import { searchQueryDispatcher, type SearchDispatchHandle } from '../services/search-query-dispatcher'
import '../styles/library-search.css'

export type SearchHitSelectionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string; readonly refresh?: boolean }

export interface LibrarySearchPageProps {
  readonly books: readonly Book[]
  readonly onBack: () => void
  readonly onSelectHit?: (hit: SearchHit) => void | SearchHitSelectionResult | Promise<SearchHitSelectionResult | void>
}

type GroupMode = 'book' | 'field' | 'flat'
type FormatFilter = 'all' | BookFormat

const PAGE_SIZE = 30
const DEBOUNCE_MS = 180

const DISPLAY_FIELDS: readonly SearchField[] = ['title', 'author', 'tag', 'chapter', 'body', 'bookmark', 'note']

const FIELD_LABELS: Record<SearchField, string> = {
  title: '书名',
  author: '作者',
  description: '简介',
  tag: '标签',
  chapter: '章节',
  body: '正文',
  bookmark: '书签',
  note: '笔记',
}

const FORMAT_OPTIONS: readonly { readonly value: FormatFilter; readonly label: string }[] = [
  { value: 'all', label: '全部格式' },
  { value: 'txt', label: 'TXT' },
  { value: 'epub', label: 'EPUB' },
  { value: 'pdf', label: 'PDF' },
]

function describeIncompleteCoverage(coverage: SearchCoverage): string {
  const parts: string[] = []
  if (coverage.pendingBooks > 0) parts.push(`${coverage.pendingBooks} 本尚未完成索引`)
  if (coverage.failedBooks > 0) parts.push(`${coverage.failedBooks} 本索引失败`)
  if (coverage.unsupportedBooks > 0) parts.push(`${coverage.unsupportedBooks} 本格式暂不支持`)
  return parts.join('、')
}

function renderSnippet(hit: SearchHit) {
  const { text, highlight } = hit.snippet
  return (
    <p className="library-search-snippet">
      {text.slice(0, highlight.start)}
      <mark>{text.slice(highlight.start, highlight.end)}</mark>
      {text.slice(highlight.end)}
    </p>
  )
}

export function LibrarySearchPage({ books, onBack, onSelectHit }: LibrarySearchPageProps) {
  const [keyword, setKeyword] = useState('')
  const [selectedFields, setSelectedFields] = useState<readonly SearchField[]>([])
  const [selectedBookId, setSelectedBookId] = useState<string>('all')
  const [selectedFormat, setSelectedFormat] = useState<FormatFilter>('all')
  const [groupMode, setGroupMode] = useState<GroupMode>('book')

  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [page, setPage] = useState<SearchPage | null>(null)
  const [items, setItems] = useState<readonly SearchHit[]>([])
  const [error, setError] = useState<{ message: string; expired?: boolean } | null>(null)
  const [navigationError, setNavigationError] = useState<string | null>(null)
  const [navigatingHitId, setNavigatingHitId] = useState<string | null>(null)
  const [submittedKeyword, setSubmittedKeyword] = useState('')

  const inputRef = useRef<HTMLInputElement>(null)
  const debounceTimer = useRef<number | undefined>(undefined)
  const handleRef = useRef<SearchDispatchHandle | null>(null)
  const mountedRef = useRef(true)

  const booksById = useMemo(() => new Map(books.map(book => [book.id, book])), [books])

  useEffect(() => {
    mountedRef.current = true
    inputRef.current?.focus()
    return () => {
      mountedRef.current = false
      handleRef.current?.cancel()
      handleRef.current = null
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) {
        event.preventDefault()
        onBack()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onBack])

  const buildQuery = useCallback((rawKeyword: string, cursor: string | null): SearchQueryInput => {
    const fields = selectedFields.length > 0 ? selectedFields : [...SEARCH_FIELDS]
    const formats: readonly BookFormat[] = selectedFormat === 'all' ? ['txt', 'epub', 'pdf'] : [selectedFormat]
    const bookIds = selectedBookId === 'all' ? undefined : [selectedBookId]
    return {
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: rawKeyword,
      pageSize: PAGE_SIZE,
      cursor,
      filters: {
        fields,
        formats,
        ...(bookIds ? { bookIds } : {}),
        includeDeleted: false,
      },
    }
  }, [selectedFields, selectedFormat, selectedBookId])

  const executeSearch = useCallback(async (rawKeyword: string, cursor: string | null) => {
    handleRef.current?.cancel()
    handleRef.current = null
    if (!rawKeyword.trim()) {
      setLoading(false)
      setLoadingMore(false)
      setPage(null)
      setItems([])
      setError(null)
      setSubmittedKeyword('')
      return
    }
    const appending = cursor !== null
    if (appending) setLoadingMore(true)
    else {
      setLoading(true)
      setError(null)
      setSubmittedKeyword(rawKeyword)
    }
    const handle = searchQueryDispatcher.submit(buildQuery(rawKeyword, cursor))
    handleRef.current = handle
    const outcome = await handle.result
    if (!mountedRef.current || handleRef.current !== handle) return
    handleRef.current = null
    setLoading(false)
    setLoadingMore(false)

    if (outcome.kind === 'cancelled') return
    if (outcome.kind === 'error') {
      if (outcome.reason === 'invalid-request' && appending) {
        setError({ message: '书库索引已更新，当前分页已失效，请重新搜索。', expired: true })
      } else {
        setError({ message: outcome.message })
      }
      if (!appending) {
        setPage(null)
        setItems([])
      }
      return
    }
    setError(null)
    setPage(outcome.page)
    setItems(previous => (appending ? [...previous, ...outcome.page.items] : outcome.page.items))
  }, [buildQuery])

  useEffect(() => {
    if (!keyword.trim()) {
      handleRef.current?.cancel()
      handleRef.current = null
      setLoading(false)
      setLoadingMore(false)
      setPage(null)
      setItems([])
      setError(null)
      setSubmittedKeyword('')
      return
    }
    debounceTimer.current = window.setTimeout(() => {
      debounceTimer.current = undefined
      void executeSearch(keyword, null)
    }, DEBOUNCE_MS)
    return () => window.clearTimeout(debounceTimer.current)
  }, [keyword, executeSearch])

  const toggleField = (field: SearchField) => {
    setSelectedFields(previous => {
      if (previous.length === 0) return [field]
      if (previous.includes(field)) {
        const next = previous.filter(item => item !== field)
        return next.length === 0 ? [] : next
      }
      const next = [...previous, field]
      return next.length === DISPLAY_FIELDS.length ? [] : next
    })
  }

  const fieldCountMap = useMemo(() => {
    const counts = new Map<SearchField, number>()
    for (const entry of page?.groups?.byField ?? []) counts.set(entry.field, entry.count)
    return counts
  }, [page])

  const bookCountMap = useMemo(() => {
    const counts = new Map<string, number>()
    for (const entry of page?.groups?.byBook ?? []) counts.set(entry.bookId, entry.count)
    return counts
  }, [page])

  const groupedByBook = useMemo(() => {
    const map = new Map<string, SearchHit[]>()
    for (const hit of items) {
      const list = map.get(hit.bookId)
      if (list) list.push(hit)
      else map.set(hit.bookId, [hit])
    }
    return [...map.entries()].map(([bookId, hits]) => ({
      bookId,
      title: booksById.get(bookId)?.title ?? '未知书籍',
      totalCount: bookCountMap.get(bookId) ?? hits.length,
      hits,
    }))
  }, [items, booksById, bookCountMap])

  const groupedByField = useMemo(() => {
    const map = new Map<SearchField, SearchHit[]>()
    for (const hit of items) {
      const list = map.get(hit.field)
      if (list) list.push(hit)
      else map.set(hit.field, [hit])
    }
    return SEARCH_FIELDS
      .filter(field => map.has(field))
      .map(field => ({
        field,
        label: FIELD_LABELS[field],
        totalCount: fieldCountMap.get(field) ?? map.get(field)!.length,
        hits: map.get(field)!,
      }))
  }, [items, fieldCountMap])

  const incompleteSummary = page ? describeIncompleteCoverage(page.coverage) : ''
  const hasIncomplete = page !== null &&
    (page.coverage.pendingBooks + page.coverage.failedBooks + page.coverage.unsupportedBooks > 0)

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    window.clearTimeout(debounceTimer.current)
    debounceTimer.current = undefined
    setNavigationError(null)
    void executeSearch(keyword, null)
  }

  const handleSelectHit = async (hit: SearchHit) => {
    if (!onSelectHit || navigatingHitId !== null) return
    setNavigatingHitId(hit.id)
    setNavigationError(null)
    try {
      const outcome = await onSelectHit(hit)
      if (!mountedRef.current) return
      if (outcome && !outcome.ok) {
        setNavigationError(outcome.message)
        if (outcome.refresh) {
          void executeSearch(submittedKeyword || keyword, null)
        }
      }
    } catch {
      if (mountedRef.current) setNavigationError('无法打开该搜索结果，请刷新后重试。')
    } finally {
      if (mountedRef.current) setNavigatingHitId(null)
    }
  }

  return (
    <main className="library-search-page">
      <div className="library-search-content">
        <button className="ghost-button library-search-back" type="button" onClick={onBack}>← 返回书架</button>
        <header className="library-search-header">
          <h1>全书库搜索</h1>
          <p className="library-search-scope-note">统一检索书名、作者、标签、章节、正文、书签和笔记（默认排除回收站）</p>
        </header>

        <form className="library-search-form" role="search" onSubmit={handleSubmit}>
          <input
            ref={inputRef}
            className="library-search-input"
            type="search"
            aria-label="全书库搜索关键词"
            placeholder="输入关键词，搜索书名、作者、标签、章节、正文、书签或笔记…"
            maxLength={MAX_SEARCH_QUERY_LENGTH}
            value={keyword}
            onChange={event => {
              setNavigationError(null)
              setKeyword(event.target.value)
            }}
          />
          {keyword && (
            <button
              className="secondary-button"
              type="button"
              onClick={() => {
                setNavigationError(null)
                setKeyword('')
                inputRef.current?.focus()
              }}
            >
              清空
            </button>
          )}
          <button className="primary-button" type="submit" disabled={!keyword.trim() || loading}>
            {loading ? '搜索中…' : '搜索'}
          </button>
        </form>

        <section className="library-search-filters" aria-label="搜索筛选与分组">
          <div className="library-search-field-bar" role="group" aria-label="按内容类型筛选">
            <button
              type="button"
              className="library-search-chip"
              aria-pressed={selectedFields.length === 0}
              onClick={() => setSelectedFields([])}
            >
              全部类型
            </button>
            {DISPLAY_FIELDS.map(field => {
              const count = fieldCountMap.get(field)
              return (
                <button
                  key={field}
                  type="button"
                  className="library-search-chip"
                  aria-pressed={selectedFields.includes(field)}
                  onClick={() => toggleField(field)}
                >
                  {FIELD_LABELS[field]}{count ? ` (${count})` : ''}
                </button>
              )
            })}
          </div>

          <div className="library-search-select-row">
            <div className="library-search-selects">
              <label className="library-search-select-label">
                <span>书籍</span>
                <select
                  aria-label="按书籍筛选"
                  value={selectedBookId}
                  onChange={event => setSelectedBookId(event.target.value)}
                >
                  <option value="all">全部书籍（{books.length}）</option>
                  {books.map(book => (
                    <option key={book.id} value={book.id}>{book.title}</option>
                  ))}
                </select>
              </label>

              <label className="library-search-select-label">
                <span>格式</span>
                <select
                  aria-label="按格式筛选"
                  value={selectedFormat}
                  onChange={event => setSelectedFormat(event.target.value as FormatFilter)}
                >
                  {FORMAT_OPTIONS.map(option => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </select>
              </label>
            </div>

            <div className="library-search-view-tabs" role="group" aria-label="结果分组方式">
              <button
                type="button"
                aria-pressed={groupMode === 'book'}
                onClick={() => setGroupMode('book')}
              >
                按书籍分组
              </button>
              <button
                type="button"
                aria-pressed={groupMode === 'field'}
                onClick={() => setGroupMode('field')}
              >
                按类型分组
              </button>
              <button
                type="button"
                aria-pressed={groupMode === 'flat'}
                onClick={() => setGroupMode('flat')}
              >
                顺序列表
              </button>
            </div>
          </div>
        </section>

        {navigationError && (
          <div className="library-search-banner library-search-banner-error" role="alert">
            <span>{navigationError}</span>
            <button
              className="secondary-button"
              type="button"
              onClick={() => setNavigationError(null)}
            >
              知道了
            </button>
          </div>
        )}

        {error && (
          <div className="library-search-banner library-search-banner-error" role="alert">
            <span>{error.message}</span>
            <button
              className="secondary-button"
              type="button"
              onClick={() => void executeSearch(keyword, null)}
            >
              {error.expired ? '重新搜索' : '重试'}
            </button>
          </div>
        )}

        {loading && (
          <section className="library-search-empty" aria-busy="true" role="status">
            <h2>正在全书库搜索…</h2>
            <p>查询在独立只读线程中运行，不会影响阅读与书架操作。</p>
          </section>
        )}

        {!loading && !error && !page && (
          <section className="library-search-empty">
            <h2>{books.length === 0 ? '书架还是空的' : '输入关键词开始全书库搜索'}</h2>
            <p>
              {books.length === 0
                ? '导入书籍后即可在这里统一检索书名、作者、标签、章节、正文、书签和笔记。'
                : '支持按内容类型、指定书籍与格式筛选，默认不包含回收站中的书籍。'}
            </p>
          </section>
        )}

        {!loading && page && page.state === 'unavailable' && (
          <section className="library-search-empty" role="status">
            <h2>索引尚未就绪，暂无法确认搜索结果</h2>
            <p>当前筛选范围内有 {incompleteSummary}。未完成索引不代表没有匹配内容，请稍后重新检查。</p>
            <button
              className="secondary-button"
              type="button"
              onClick={() => void executeSearch(keyword, null)}
            >
              重新检查
            </button>
          </section>
        )}

        {!loading && page && page.state !== 'unavailable' && (
          <>
            {hasIncomplete && (
              <div className="library-search-banner" role="status">
                <span>
                  当前已搜索 {page.coverage.indexedBooks} 本书籍；另有 {incompleteSummary}，结果可能尚不完整。
                </span>
                <button
                  className="secondary-button"
                  type="button"
                  onClick={() => void executeSearch(keyword, null)}
                >
                  刷新结果
                </button>
              </div>
            )}

            {page.total === 0 ? (
              <section className="library-search-empty" role="status">
                {page.state === 'partial' ? (
                  <>
                    <h2>已索引书籍中暂未找到匹配内容</h2>
                    <p>
                      已在 {page.coverage.indexedBooks} 本就绪书籍中搜索“{submittedKeyword}”，但仍有 {incompleteSummary}，请待索引完成后刷新确认。
                    </p>
                  </>
                ) : page.coverage.indexedBooks === 0 ? (
                  <>
                    <h2>当前筛选范围内没有可搜索的书籍</h2>
                    <p>请调整书籍或格式筛选条件后再试。</p>
                  </>
                ) : (
                  <>
                    <h2>未找到匹配结果</h2>
                    <p>在已索引的 {page.coverage.indexedBooks} 本书籍中未找到与“{submittedKeyword}”相关的内容（默认已排除回收站）。</p>
                  </>
                )}
              </section>
            ) : (
              <>
                <p className="library-search-summary" aria-live="polite">
                  共找到 {page.total} 条结果
                  {page.groups ? `，分布在 ${page.groups.byBook.length}${page.groups.truncatedBooks ? '+' : ''} 本书籍` : ''}
                  （已显示 {items.length} 条）
                </p>

                {groupMode === 'book' && groupedByBook.map(group => (
                  <section className="library-search-group" key={group.bookId} aria-label={group.title}>
                    <header className="library-search-group-header">
                      <h2>{group.title}</h2>
                      <span className="library-search-group-count">{group.totalCount} 条命中</span>
                    </header>
                    <ul className="library-search-hit-list">
                      {group.hits.map(hit => (
                        <li key={hit.id}>
                          <button
                            type="button"
                            className="library-search-hit"
                            disabled={navigatingHitId !== null}
                            onClick={() => void handleSelectHit(hit)}
                          >
                            <span className="library-search-hit-meta">
                              <span className="library-search-badge">{FIELD_LABELS[hit.field]}</span>
                            </span>
                            {renderSnippet(hit)}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </section>
                ))}

                {groupMode === 'field' && groupedByField.map(group => (
                  <section className="library-search-group" key={group.field} aria-label={group.label}>
                    <header className="library-search-group-header">
                      <h2>{group.label}</h2>
                      <span className="library-search-group-count">{group.totalCount} 条命中</span>
                    </header>
                    <ul className="library-search-hit-list">
                      {group.hits.map(hit => (
                        <li key={hit.id}>
                          <button
                            type="button"
                            className="library-search-hit"
                            disabled={navigatingHitId !== null}
                            onClick={() => void handleSelectHit(hit)}
                          >
                            <span className="library-search-hit-meta">
                              <span>{booksById.get(hit.bookId)?.title ?? '未知书籍'}</span>
                            </span>
                            {renderSnippet(hit)}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </section>
                ))}

                {groupMode === 'flat' && (
                  <section className="library-search-group" aria-label="全部搜索结果">
                    <ul className="library-search-hit-list">
                      {items.map(hit => (
                        <li key={hit.id}>
                          <button
                            type="button"
                            className="library-search-hit"
                            disabled={navigatingHitId !== null}
                            onClick={() => void handleSelectHit(hit)}
                          >
                            <span className="library-search-hit-meta">
                              <span className="library-search-badge">{FIELD_LABELS[hit.field]}</span>
                              <span>{booksById.get(hit.bookId)?.title ?? '未知书籍'}</span>
                            </span>
                            {renderSnippet(hit)}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {page.nextCursor !== null && (
                  <button
                    className="secondary-button library-search-more"
                    type="button"
                    disabled={loadingMore}
                    onClick={() => void executeSearch(submittedKeyword || keyword, page.nextCursor)}
                  >
                    {loadingMore ? '正在加载更多…' : `加载更多（已显示 ${items.length} / ${page.total} 条）`}
                  </button>
                )}
              </>
            )}
          </>
        )}
      </div>
    </main>
  )
}
