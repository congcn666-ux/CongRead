import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChapterItem, ChapterLocateResponse } from '../../src/shared/chapters/contracts'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import type { Book, Result } from '../../src/shared/models'
import { ReaderPage } from '../../src/renderer/pages/ReaderPage'
import { useAppStore } from '../../src/renderer/stores/app-store'

const scrollToIndex = vi.hoisted(() => vi.fn())
vi.mock('@tanstack/react-virtual', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tanstack/react-virtual')>(),
  useVirtualizer: (options: { count: number }) => ({ scrollToIndex, measure: vi.fn(), measureElement: vi.fn(),
    getTotalSize: () => 2000, getVirtualItems: () => Array.from({ length: Math.min(options.count, 5) }, (_, index) => ({ index, start: index * 100, end: (index + 1) * 100 })) }),
}))
const text = '前言🧭\n　　第一章 夜航\n正文\n'
const book: Book = { id: '11111111-1111-4111-8111-111111111111', title: '测试目录书', originalFileName: 'book.txt', originalPath: '',
  sourceEncoding: 'utf-8', contentHash: 'a'.repeat(64), contentLength: text.length, importedAt: '2026-10-11T00:00:00.000Z', lastReadAt: null,
  progress: { anchorOffset: 0, percentage: 0, updatedAt: null } }
const chapter: ChapterItem = { id: 'chapter-1', parentId: null, level: 0, order: 0, title: '第一章 夜航',
  start: { schemaVersion: 1, format: 'txt', offset: text.indexOf('第一章') }, end: { schemaVersion: 1, format: 'txt', offset: text.length } }
const located: ChapterLocateResponse = { ok: true, value: { schemaVersion: 1, bookId: book.id, revision: 'rev', chapter } }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done }); return { promise, resolve } }
let frames: Map<number, FrameRequestCallback>, frameId: number
let locate: ReturnType<typeof vi.fn>, save: ReturnType<typeof vi.fn>
beforeEach(() => {
  vi.clearAllMocks(); frames = new Map(); frameId = 0
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  useAppStore.setState({ selectedBookId: book.id, fontSize: 20, error: null, books: [book] })
  locate = vi.fn().mockResolvedValue(located)
  save = vi.fn().mockResolvedValue({ ok: true, value: book })
  window.congRead = { readBook: vi.fn().mockResolvedValue({ ok: true, value: { book, text } }), updateProgress: save,
    chapters: { status: vi.fn().mockResolvedValue({ ok: true, value: { schemaVersion: 1, bookId: book.id, task: null,
      facts: { state: 'ready', revision: 'rev', contentHash: book.contentHash, contentLength: text.length, visibleCount: 1 } } }),
    page: vi.fn().mockResolvedValue({ ok: true, value: { schemaVersion: 1, bookId: book.id, revision: 'rev', items: [chapter], nextCursor: null } }), locate } } as unknown as CongReadApi
})
afterEach(() => vi.unstubAllGlobals())
async function flush() { const callbacks = [...frames.values()]; frames.clear(); await act(async () => { for (const callback of callbacks) callback(0) }) }
async function open() {
  render(<ReaderPage />)
  await screen.findByRole('heading', { name: book.title })
  await flush(); scrollToIndex.mockClear()
  const reader = screen.getByTestId('reader-scroll')
  Object.defineProperties(reader, { scrollHeight: { configurable: true, value: 1000 }, clientHeight: { configurable: true, value: 200 },
    scrollTop: { configurable: true, writable: true, value: 0 } })
  fireEvent.click(screen.getByRole('button', { name: '目录' }))
  await screen.findByRole('button', { name: chapter.title })
  return reader
}

describe('目录与阅读位置会话', () => {
  it('键盘打开/Escape关闭恢复触发器焦点，重开后可按Enter跳转', async () => {
    render(<ReaderPage />)
    const trigger = await screen.findByRole('button', { name: '目录' })
    const user = userEvent.setup()
    trigger.focus(); await user.keyboard('{Enter}')
    await screen.findByRole('button', { name: chapter.title })
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('navigation', { name: '书籍目录' })).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    await user.keyboard('{Enter}')
    await screen.findByRole('button', { name: chapter.title })
    await user.tab(); await user.keyboard('{Enter}')
    await waitFor(() => expect(save).toHaveBeenCalledWith({ bookId: book.id, anchorOffset: chapter.start.offset }))
  })

  it('缩进标题的UTF-16起点在程序scroll和后续flush后仍精确保存', async () => {
    const reader = await open()
    fireEvent.click(screen.getByRole('button', { name: chapter.title }))
    await waitFor(() => expect(save).toHaveBeenCalledOnce())
    expect(locate).toHaveBeenCalledWith({ schemaVersion: 1, bookId: book.id, revision: 'rev', contentHash: book.contentHash, locator: chapter.start })
    fireEvent.scroll(reader)
    fireEvent.blur(window)
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save.mock.calls.every(([request]) => request.anchorOffset === chapter.start.offset)).toBe(true)
    expect(chapter.start.offset).toBeGreaterThan(text.indexOf('　　'))
    await flush()
    expect(scrollToIndex).toHaveBeenCalledWith(1, { align: 'start' })
  })

  it.each(['scroll', 'wheel', 'close', 'book'] as const)('迟到跳转被较新的 %s 隔离', async (action) => {
    const pending = deferred<ChapterLocateResponse>()
    locate.mockReturnValue(pending.promise)
    const reader = await open()
    fireEvent.click(screen.getByRole('button', { name: chapter.title }))
    if (action === 'scroll') { reader.scrollTop = 400; fireEvent.scroll(reader) }
    if (action === 'wheel') fireEvent.wheel(reader)
    if (action === 'close') fireEvent.click(screen.getByRole('button', { name: '关闭目录' }))
    if (action === 'book') {
      const second = { ...book, id: '22222222-2222-4222-8222-222222222222', title: '第二本书' }
      vi.mocked(window.congRead.readBook).mockResolvedValue({ ok: true, value: { book: second, text: '另一本正文' } })
      act(() => useAppStore.setState({ selectedBookId: second.id }))
      await screen.findByRole('heading', { name: second.title })
    }
    await act(async () => pending.resolve(located))
    expect(save).not.toHaveBeenCalled()
    expect(scrollToIndex).not.toHaveBeenCalledWith(1, { align: 'start' })
  })

  it('过期revision先刷新目录而不跳转、不保存', async () => {
    locate.mockResolvedValue({ ok: false, error: { code: 'CONFLICT', message: '目录已更新' } })
    await open()
    fireEvent.click(screen.getByRole('button', { name: chapter.title }))
    await waitFor(() => expect(window.congRead.chapters.status).toHaveBeenCalledTimes(2))
    expect(save).not.toHaveBeenCalled()
    expect(scrollToIndex).not.toHaveBeenCalled()
  })

  it('定位后辅助设备直接scroll也恢复正常进度保存，不永久锁住旧章节', async () => {
    const reader = await open()
    fireEvent.click(screen.getByRole('button', { name: chapter.title }))
    await waitFor(() => expect(save).toHaveBeenCalledOnce())
    reader.scrollTop = 200; fireEvent.scroll(reader); fireEvent.blur(window)
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save.mock.calls[1][0].anchorOffset).not.toBe(chapter.start.offset)
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '25')
  })

  it('A→B→A重开后忽略旧会话保存错误，且旧锚点不写进新书', async () => {
    const pending = deferred<Result<Book>>()
    save.mockReturnValueOnce(pending.promise)
    const reader = await open()
    reader.scrollTop = 200; fireEvent.scroll(reader); fireEvent.blur(window)
    expect(save).toHaveBeenCalledOnce()
    const second = { ...book, id: '22222222-2222-4222-8222-222222222222', title: '第二本书' }
    vi.mocked(window.congRead.readBook).mockResolvedValueOnce({ ok: true, value: { book: second, text: '另一本正文' } })
    act(() => useAppStore.setState({ selectedBookId: second.id }))
    await screen.findByRole('heading', { name: second.title })
    act(() => useAppStore.setState({ selectedBookId: book.id }))
    await screen.findByRole('heading', { name: book.title })
    await act(async () => pending.resolve({ ok: false, error: { code: 'STORAGE_FAILED', message: '旧会话保存失败' } }))
    expect(useAppStore.getState().error).toBeNull()
    expect(save).toHaveBeenCalledOnce()
    await flush()
    fireEvent.blur(window)
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save.mock.calls[1][0]).toEqual({ bookId: book.id, anchorOffset: 0 })
  })

  it('同会话乱序保存响应不回退最新书架进度', async () => {
    const older = deferred<Result<Book>>()
    save.mockReturnValueOnce(older.promise).mockResolvedValueOnce({ ok: true, value: { ...book,
      progress: { ...book.progress, anchorOffset: text.length, percentage: 100 } } })
    const reader = await open()
    reader.scrollTop = 200; fireEvent.scroll(reader); fireEvent.blur(window)
    reader.scrollTop = 800; fireEvent.scroll(reader); fireEvent.blur(window)
    await waitFor(() => expect(useAppStore.getState().books[0].progress.percentage).toBe(100))
    await act(async () => older.resolve({ ok: true, value: book }))
    expect(useAppStore.getState().books[0].progress.percentage).toBe(100)
  })

  it('切书时尚未打开的新书不接受blur保存，旧初始恢复帧不再执行', async () => {
    const reader = await open()
    const pending = deferred<Result<{ book: Book; text: string }>>()
    vi.mocked(window.congRead.readBook).mockReturnValueOnce(pending.promise)
    act(() => useAppStore.setState({ selectedBookId: '22222222-2222-4222-8222-222222222222' }))
    fireEvent.blur(window)
    await flush()
    expect(save).not.toHaveBeenCalled()
    expect(reader).not.toBeInTheDocument()
    expect(screen.getByText('正在打开书籍…')).toBeInTheDocument()
  })
})
