import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useReadingActivity } from '../../src/renderer/features/reading-stats/useReadingActivity'
import { ReaderPage } from '../../src/renderer/pages/ReaderPage'
import { runCloseFlush } from '../../src/renderer/services/close-coordinator'
import { useAppStore } from '../../src/renderer/stores/app-store'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import type { ReadingActivitySignal } from '../../src/shared/ipc'
import type { Book } from '../../src/shared/models'

const text = '甲 🚀 远处的灯塔'
const book: Book = {
  id: '11111111-1111-4111-8111-111111111111', title: '统计样书', originalFileName: 'book.txt', originalPath: '',
  sourceEncoding: 'utf-8', contentHash: 'a'.repeat(64), contentLength: text.length,
  importedAt: '2026-12-11T00:00:00.000Z', lastReadAt: null,
  progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
}
const bookmark = {
  id: 'bookmark', bookId: book.id, kind: 'bookmark', start: { schemaVersion: 1, format: 'txt', offset: 5 },
  end: null, note: null, quote: '远处的灯塔', chapterId: null, chapterTitle: null,
  createdAt: book.importedAt, updatedAt: book.importedAt,
}
const activity = vi.fn<CongReadApi['stats']['activity']>()
const signal = (signal: ReadingActivitySignal, offset: number, bookId = book.id) => ({ bookId, signal, offset })
const signals = () => activity.mock.calls.map(([request]) => request)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  activity.mockReset().mockResolvedValue({ ok: true, value: true })
  vi.stubGlobal('congRead', {
    stats: { activity },
    annotations: { list: vi.fn().mockResolvedValue({ ok: true, value: { items: [bookmark], nextCursor: null } }) },
    onFullscreenChanged: () => () => undefined,
    readBook: vi.fn().mockResolvedValue({ ok: true, value: { book, text } }),
    updateProgress: vi.fn().mockResolvedValue({ ok: true, value: book }),
    listBooks: vi.fn().mockResolvedValue({ ok: true, value: [book] }),
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('阅读活动上报', () => {
  it('仅在正文可见、有焦点且输入可信时启动或维持计时', () => {
    const anchor = { current: 5 }
    const { result, rerender } = renderHook(({ bookId }) => useReadingActivity(bookId, anchor), {
      initialProps: { bookId: null as string | null },
    })
    expect(activity).not.toHaveBeenCalled()
    rerender({ bookId: book.id })
    result.current.recordInteraction({ isTrusted: false })
    vi.mocked(document.hasFocus).mockReturnValue(false)
    result.current.recordInteraction({ isTrusted: true })
    expect(signals()).toEqual([signal('start', 5)])

    vi.mocked(document.hasFocus).mockReturnValue(true)
    result.current.recordInteraction({ isTrusted: true })
    result.current.recordInteraction({ isTrusted: true })
    vi.advanceTimersByTime(999)
    result.current.recordInteraction({ isTrusted: true })
    expect(signals()).toEqual([signal('start', 5), signal('interact', 5)])
    vi.advanceTimersByTime(1)
    result.current.recordInteraction({ isTrusted: true })
    expect(signals()).toEqual([signal('start', 5), signal('interact', 5), signal('interact', 5)])

    anchor.current = 8
    result.current.recordPosition()
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    fireEvent(document, new Event('visibilitychange'))
    result.current.recordInteraction({ isTrusted: true })
    vi.advanceTimersByTime(1_000)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    fireEvent(document, new Event('visibilitychange'))
    expect(signals().slice(3)).toEqual([signal('hide', 8), signal('show', 8)])
    result.current.recordInteraction({ isTrusted: true })
    expect(activity).toHaveBeenLastCalledWith(signal('interact', 8))
  })

  it('合并位置更新，并在失焦和结束时用最新位置结算', async () => {
    const anchor = { current: 0 }
    const { result, unmount } = renderHook(() => useReadingActivity(book.id, anchor))
    anchor.current = 5
    result.current.recordPosition()
    vi.advanceTimersByTime(600)
    anchor.current = 6
    result.current.recordPosition()
    expect(signals()).toEqual([signal('start', 0)])
    vi.advanceTimersByTime(400)
    expect(activity).toHaveBeenLastCalledWith(signal('position', 6))

    anchor.current = 7
    result.current.recordPosition()
    fireEvent.blur(window)
    expect(activity).toHaveBeenLastCalledWith(signal('position', 7))
    anchor.current = 9
    result.current.recordPosition()
    await result.current.endReadingActivity()
    unmount()
    vi.advanceTimersByTime(1_000)
    expect(signals()).toEqual([signal('start', 0), signal('position', 6), signal('position', 7), signal('end', 9)])
  })

  it('定位跳转用前一个锚点暂停，跳转后等待新的真实输入', () => {
    const anchor = { current: 0 }
    const { result } = renderHook(() => useReadingActivity(book.id, anchor))
    result.current.recordInteraction({ isTrusted: true })
    anchor.current = 5
    result.current.recordPosition()
    anchor.current = 9
    result.current.resetReadingPosition(5)
    expect(signals()).toEqual([signal('start', 0), signal('interact', 0), signal('hide', 5), signal('show', 9)])
    result.current.recordInteraction({ isTrusted: true })
    vi.advanceTimersByTime(1_000)
    expect(signals().slice(4)).toEqual([signal('interact', 9)])
  })
})

async function openReader() {
  useAppStore.setState({ page: 'reader', selectedBookId: book.id, error: null, books: [book] })
  await act(async () => { render(<ReaderPage onOpenTheme={() => undefined} />) })
  return screen.getByTestId('reader-scroll')
}

it('书签跳转和程序滚动只更新位置，窗口关闭只结算一次', async () => {
  const reader = await openReader()
  expect(signals()).toEqual([signal('start', 0)])
  fireEvent.keyDown(reader, { key: 'PageDown' })
  fireEvent.keyDown(reader, { key: 'End' })
  fireEvent.wheel(reader)
  fireEvent.pointerDown(reader)
  fireEvent.touchStart(reader)
  fireEvent.touchMove(reader)
  expect(signals()).toEqual([signal('start', 0)])

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '书签' })) })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '跳转到书签：远处的灯塔' })) })
  expect(signals()).toEqual([signal('start', 0), signal('hide', 0), signal('show', 5)])
  // Mock the scroll box's end boundary. JSDOM does not have layout or a native scrollbar.
  Object.defineProperties(reader, { scrollHeight: { value: 1_000 }, clientHeight: { value: 200 } })
  reader.scrollTop = 800
  fireEvent.scroll(reader)

  await act(runCloseFlush)
  fireEvent(window, new Event('beforeunload'))
  cleanup()
  expect(signals().slice(3)).toEqual([signal('end', text.length)])
})

it('切书时先以旧书锚点结束，再以新书进度初始化', async () => {
  await openReader()
  const nextBook = { ...book, id: '22222222-2222-4222-8222-222222222222', progress: { ...book.progress, anchorOffset: 3 } }
  vi.mocked(window.congRead.readBook).mockResolvedValue({ ok: true, value: { book: nextBook, text } })
  await act(async () => { useAppStore.setState({ selectedBookId: nextBook.id }) })
  expect(signals()).toEqual([signal('start', 0), signal('end', 0), signal('start', 3, nextBook.id)])

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /书架/ })) })
  expect(activity).toHaveBeenLastCalledWith(signal('end', 3, nextBook.id))
  expect(useAppStore.getState().page).toBe('library')
})
