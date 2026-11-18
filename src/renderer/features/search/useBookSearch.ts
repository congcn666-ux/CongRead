import { useLayoutEffect, useRef, useState } from 'react'
import { MAX_SEARCH_QUERY_LENGTH, type SearchPage } from '../../../shared/search/contracts'
import { isSearchText } from '../../../shared/search/validation'
import { searchQueryDispatcher, type SearchDispatchHandle } from '../../services/search-query-dispatcher'

export const SEARCH_DEBOUNCE_MS = 200
export const SEARCH_PREVIEW_SIZE = 20
export function searchInputError(value: string): string | null {
  if (!value.trim()) return '请输入搜索词，不能只包含空白。'
  if (value.length > MAX_SEARCH_QUERY_LENGTH) return '搜索词过长，请缩短后重试。'
  if (value.includes('\0') || !isSearchText(value)) return '搜索词包含无效字符，请修改后重试。'
  return null
}
type State = { kind: 'idle' | 'waiting' | 'composing' | 'loading' | 'cancelled' }
  | { kind: 'invalid' | 'error'; message: string }
  | { kind: 'page'; page: SearchPage }

/** A mounted session owns display state; the shared dispatcher owns transport lifetime. */
export function useBookSearch(bookId: string) {
  const [value, setValue] = useState('')
  const [state, setState] = useState<State>({ kind: 'idle' })
  const currentValue = useRef('')
  const composing = useRef(false)
  const generation = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const handle = useRef<SearchDispatchHandle | null>(null)
  const submitted = useRef<string | null>(null)
  const clearTimer = () => { if (timer.current !== null) { clearTimeout(timer.current); timer.current = null } }
  const invalidate = () => {
    ++generation.current
    clearTimer()
    handle.current?.cancel()
    handle.current = null
    submitted.current = null
  }
  useLayoutEffect(() => () => { invalidate() }, [])

  const submit = () => {
    if (composing.current) return
    clearTimer()
    const keyword = currentValue.current
    const message = searchInputError(keyword)
    if (message) { invalidate(); setState({ kind: 'invalid', message }); return }
    if (submitted.current === keyword && handle.current) return
    invalidate()
    const token = generation.current
    submitted.current = keyword
    setState({ kind: 'loading' })
    const request = searchQueryDispatcher.submit({ schemaVersion: 1, scope: { kind: 'book', bookId }, keyword,
      pageSize: SEARCH_PREVIEW_SIZE, filters: { fields: ['body'] } })
    handle.current = request
    void request.result.then((result) => {
      if (token !== generation.current) return
      handle.current = null
      if (result.kind !== 'page') submitted.current = null
      setState(result)
    })
  }
  const change = (next: string) => {
    currentValue.current = next
    setValue(next)
    invalidate()
    if (composing.current) { setState({ kind: 'composing' }); return }
    const message = searchInputError(next)
    if (message) { setState({ kind: 'invalid', message }); return }
    setState({ kind: 'waiting' })
    timer.current = setTimeout(submit, SEARCH_DEBOUNCE_MS)
  }
  return { value, state, change, submit,
    startComposition: () => { composing.current = true; invalidate(); setState({ kind: 'composing' }) },
    endComposition: (next: string) => { composing.current = false; change(next) },
    isComposing: () => composing.current,
    retry: () => { submitted.current = null; submit() },
  }
}
