import { useLayoutEffect, useRef, useState } from 'react'
import { MAX_SEARCH_QUERY_LENGTH, type SearchHit, type SearchIndexState, type SearchPage } from '../../../shared/search/contracts'
import { lastSearchPageStart } from '../../../shared/search/navigation'
import { isSearchText } from '../../../shared/search/validation'
import { requestSearchIndexStatus } from '../../services/search-index-status'
import { searchQueryDispatcher, type SearchDispatchHandle } from '../../services/search-query-dispatcher'
import type { PublishSearchHighlights } from './search-highlight-ranges'

export const SEARCH_DEBOUNCE_MS = 200
export const SEARCH_PREVIEW_SIZE = 20
const REOPEN = '书籍正文已变化，请重新打开本书后搜索。'
const REFRESHED = '搜索结果已更新，请重新选择。'
const VERIFY_FAILED = '无法确认该匹配的位置，请重新搜索。'

export type CaptureSearchNavigation = () => ((
  hit: SearchHit, contentHash: string, keyword: string, isIntentCurrent: () => boolean
) => 'moved' | 'superseded' | 'mismatch') | null

export function searchInputError(value: string): string | null {
  if (!value.trim()) return '请输入搜索词，不能只包含空白。'
  if (value.length > MAX_SEARCH_QUERY_LENGTH) return '搜索词过长，请缩短后重试。'
  if (value.includes('\0') || !isSearchText(value)) return '搜索词包含无效字符，请修改后重试。'
  return null
}

type ReadyPage = SearchPage & { total: number; navigation: NonNullable<SearchPage['navigation']> }
type Results = { kind: 'page'; owner: symbol; page: ReadyPage; keyword: string; cursor: string | null; selected: number | null; message?: string; busy?: boolean }
type State = { kind: 'idle' | 'waiting' | 'composing' | 'loading' | 'cancelled' }
  | { kind: 'index'; status: SearchIndexState | 'checking' | 'unknown' }
  | { kind: 'invalid' | 'error' | 'reopen'; message: string } | Results

function readyPage(page: SearchPage): page is ReadyPage {
  return page.state === 'ready' && page.total !== null && !!page.navigation
}

function sameHit(old: SearchHit, fresh: SearchHit) {
  const a = old.locator, b = fresh.locator
  return old.id === fresh.id && old.bookId === fresh.bookId && old.field === fresh.field && old.sourceId === fresh.sourceId &&
    a.schemaVersion === b.schemaVersion &&
    ((a.format === 'txt' && b.format === 'txt' && a.offset === b.offset) ||
      (a.format === 'epub' && b.format === 'epub' && a.cfi === b.cfi && a.spineIndex === b.spineIndex && old.matchOffset === fresh.matchOffset)) &&
    a.quote?.exact === b.quote?.exact && a.quote?.prefix === b.quote?.prefix && a.quote?.suffix === b.quote?.suffix
}

function targetPageCursor(results: Results, start: number) {
  const { page } = results
  if (start === page.navigation.startIndex) return results.cursor
  if (start === 0) return null
  if (start === lastSearchPageStart(page.total, SEARCH_PREVIEW_SIZE)) return page.navigation.lastCursor
  return start < page.navigation.startIndex ? page.navigation.previousCursor : page.nextCursor
}

/** The mounted session owns one visible page and one replaceable input/navigation intent. */
export function useBookSearch(bookId: string, contentHash: string, captureNavigation: CaptureSearchNavigation,
  publishHighlights?: PublishSearchHighlights) {
  const [value, setValue] = useState('')
  const [state, renderState] = useState<State>({ kind: 'idle' })
  const active = useRef(false)
  const panelOwner = useRef(Symbol())
  const publishedPage = useRef<symbol | null>(null)
  const clearHighlights = () => {
    if (publishedPage.current === null) return
    publishedPage.current = null
    publishHighlights?.(panelOwner.current, null)
  }
  const currentResults = useRef<Results | null>(null)
  const setState = (next: State) => {
    if (next.kind !== 'page') clearHighlights()
    currentResults.current = next.kind === 'page' ? next : null
    renderState(next)
  }
  const currentValue = useRef('')
  const composing = useRef(false)
  const generation = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const handle = useRef<SearchDispatchHandle | null>(null)
  const pending = useRef<'search' | number | null>(null)
  const clearTimer = () => { if (timer.current !== null) { clearTimeout(timer.current); timer.current = null } }
  const invalidate = () => {
    ++generation.current
    currentResults.current = null
    clearTimer()
    handle.current?.cancel()
    handle.current = null
    pending.current = null
  }
  const closeSession = () => {
    active.current = false
    invalidate()
    clearHighlights()
  }
  useLayoutEffect(() => {
    active.current = true
    return closeSession
  }, [])
  useLayoutEffect(() => {
    if (!publishHighlights || !active.current || state.kind !== 'page' || !state.page.total || !state.page.items.length ||
      currentResults.current?.owner !== state.owner || publishedPage.current === state.owner) return
    const { page, selected } = state
    const hit = selected === null ? undefined : page.items[selected - page.navigation.startIndex]
    publishedPage.current = state.owner
    publishHighlights(panelOwner.current, { page: state.owner, bookId, contentHash: page.navigation.contentHash,
      snapshotId: page.navigation.snapshotId, keyword: state.keyword,
      current: hit?.locator.format === 'txt' ? { offset: hit.locator.offset, length: hit.matchLength } : null })
  }, [bookId, publishHighlights, state])

  const requestPage = (keyword: string, cursor: string | null) => {
    const request = searchQueryDispatcher.submit({ schemaVersion: 1, scope: { kind: 'book', bookId }, keyword, cursor,
      pageSize: SEARCH_PREVIEW_SIZE, filters: { fields: ['body'] }, navigation: true })
    handle.current = request
    return request.result
  }

  const showPage = (page: SearchPage, keyword: string, cursor: string | null, message?: string) => {
    clearHighlights()
    if (page.state === 'unavailable') {
      const { failedBooks, unsupportedBooks, pendingBooks } = page.coverage
      if (failedBooks) setState({ kind: 'index', status: 'failed' })
      else if (unsupportedBooks) setState({ kind: 'index', status: 'unsupported' })
      else if (pendingBooks) {
        const token = generation.current
        const isCurrent = () => active.current && token === generation.current
        pending.current = 'search'
        setState({ kind: 'index', status: 'checking' })
        void requestSearchIndexStatus(bookId, isCurrent).then((status) => {
          if (!isCurrent()) return
          pending.current = null
          setState({ kind: 'index', status: status?.bookId === bookId && status.contentHash === contentHash ? status.state : 'unknown' })
        })
      } else setState({ kind: 'index', status: 'unknown' })
    } else if (!readyPage(page)) setState({ kind: 'error', message: VERIFY_FAILED })
    else if (page.navigation.contentHash !== contentHash) setState({ kind: 'reopen', message: REOPEN })
    else setState({ kind: 'page', owner: Symbol(), page, keyword, cursor, selected: null, message })
  }

  const submit = async () => {
    if (!active.current || composing.current) return
    clearTimer()
    const keyword = currentValue.current
    const message = searchInputError(keyword)
    if (message) { invalidate(); setState({ kind: 'invalid', message }); return }
    if (pending.current === 'search') return
    invalidate()
    const token = generation.current
    pending.current = 'search'
    setState({ kind: 'loading' })
    const result = await requestPage(keyword, null)
    if (token !== generation.current) return
    handle.current = null
    pending.current = null
    if (result.kind === 'page') showPage(result.page, keyword, null)
    else setState(result)
  }

  const navigate = async (target: 'previous' | 'next' | { index: number; hitId: string }) => {
    const displayed = currentResults.current
    if (!active.current || !displayed || state.kind !== 'page' || displayed.owner !== state.owner ||
      !displayed.page.total || composing.current) return
    const { page, selected, keyword } = displayed
    if (typeof target === 'object' && (!Number.isSafeInteger(target.index) || target.index < 0 || target.index >= page.total ||
      page.items[target.index - page.navigation.startIndex]?.id !== target.hitId)) return
    const index = typeof target === 'object' ? target.index : target === 'next'
      ? (selected === null || selected === page.total - 1 ? 0 : selected + 1)
      : (selected === null || selected === 0 ? page.total - 1 : selected - 1)
    if (pending.current === index) return
    invalidate()
    const commit = captureNavigation()
    if (!commit) { setState({ ...displayed, busy: false }); return }
    const token = generation.current
    const isCurrent = () => generation.current === token
    const start = Math.floor(index / SEARCH_PREVIEW_SIZE) * SEARCH_PREVIEW_SIZE
    const cursor = targetPageCursor(displayed, start)
    pending.current = index
    setState({ ...displayed, message: undefined, busy: true })
    let result = await requestPage(keyword, cursor)
    if (!isCurrent()) return
    const refresh = cursor !== null && result.kind === 'error' && result.reason === 'invalid-request'
    if (refresh) {
      result = await requestPage(keyword, null)
      if (!isCurrent()) return
    }
    pending.current = null
    handle.current = null
    if (result.kind !== 'page') {
      setState({ ...displayed, busy: false, message: result.kind === 'error' ? result.message : '定位已取消，可以重试。' })
      return
    }
    const fresh = result.page
    if (refresh || !readyPage(fresh) || fresh.navigation.contentHash !== contentHash ||
      fresh.navigation.snapshotId !== page.navigation.snapshotId || fresh.indexGeneration !== page.indexGeneration ||
      fresh.total !== page.total) {
      showPage(fresh, keyword, refresh ? null : cursor, REFRESHED)
      return
    }
    const ordinal = index - start
    const hit = fresh.items[ordinal]
    if (fresh.navigation.startIndex !== start || !hit || (start === page.navigation.startIndex && !sameHit(page.items[ordinal], hit))) {
      setState({ ...displayed, busy: false, message: VERIFY_FAILED })
      return
    }
    const outcome = commit(hit, fresh.navigation.contentHash, keyword, isCurrent)
    if (outcome === 'moved') setState({ kind: 'page', owner: Symbol(), page: fresh, keyword, cursor, selected: index })
    else setState({ ...displayed, busy: false, message: outcome === 'mismatch' ? VERIFY_FAILED : undefined })
  }

  const change = (next: string) => {
    if (!active.current) return
    currentValue.current = next
    setValue(next)
    invalidate()
    if (composing.current) { setState({ kind: 'composing' }); return }
    const message = searchInputError(next)
    if (message) { setState({ kind: 'invalid', message }); return }
    setState({ kind: 'waiting' })
    timer.current = setTimeout(() => void submit(), SEARCH_DEBOUNCE_MS)
  }
  return { value, state, change, submit, closeSession, navigate,
    startComposition: () => { if (active.current) { composing.current = true; invalidate(); setState({ kind: 'composing' }) } },
    endComposition: (next: string) => { composing.current = false; change(next) },
    isComposing: () => composing.current,
  }
}
