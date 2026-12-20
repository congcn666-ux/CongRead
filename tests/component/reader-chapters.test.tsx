import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChapterItem, ChapterLocateResponse } from '../../src/shared/chapters/contracts'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import type { SearchPage } from '../../src/shared/search/contracts'
import type { AnnotationCreateResponse, SearchCancellableRequest, SearchCancellableResponse } from '../../src/shared/ipc/contracts'
import type { Book, Result } from '../../src/shared/models'
import { ReaderPage } from '../../src/renderer/pages/ReaderPage'
import { useAppStore } from '../../src/renderer/stores/app-store'

const scrollToIndex = vi.hoisted(() => vi.fn())
const renderedReaderWindow = vi.hoisted(() => ({ indices: null as number[] | null }))
vi.mock('@tanstack/react-virtual', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tanstack/react-virtual')>(),
  useVirtualizer: (options: { count: number }) => ({ scrollToIndex, measure: vi.fn(), measureElement: vi.fn(),
    getVirtualItemForOffset: (offset: number) => ({ index: Math.max(0, Math.min(options.count - 1, Math.floor(offset / 100))) }),
    getTotalSize: () => 2000, getVirtualItems: () => (options.count === 3 && renderedReaderWindow.indices
      ? renderedReaderWindow.indices : Array.from({ length: Math.min(options.count, 5) }, (_, index) => index))
      .map((index) => ({ index, start: index * 100, end: (index + 1) * 100 })) }),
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
  renderedReaderWindow.indices = null
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  useAppStore.setState({ selectedBookId: book.id, fontSize: 20, error: null, books: [book] })
  locate = vi.fn(async (request) => request.locator.offset < chapter.start.offset
    ? { ...located, value: { ...located.value, chapter: null } } : located)
  save = vi.fn().mockResolvedValue({ ok: true, value: book })
  window.congRead = { readBook: vi.fn().mockResolvedValue({ ok: true, value: { book, text } }), updateProgress: save,
    onFullscreenChanged: () => () => undefined,
    annotations: { create: vi.fn(), list: vi.fn(), deleteBookmark: vi.fn() },
    tasks: { subscribe: vi.fn(() => () => undefined), cancel: vi.fn() },
    chapters: { status: vi.fn().mockResolvedValue({ ok: true, value: { schemaVersion: 1, bookId: book.id, task: null,
      facts: { state: 'ready', revision: 'rev', contentHash: book.contentHash, contentLength: text.length, visibleCount: 1 } } }),
    page: vi.fn().mockResolvedValue({ ok: true, value: { schemaVersion: 1, bookId: book.id, revision: 'rev', items: [chapter], nextCursor: null } }), locate } } as unknown as CongReadApi
})
afterEach(() => vi.unstubAllGlobals())
async function flush() { const callbacks = [...frames.values()]; frames.clear(); await act(async () => { for (const callback of callbacks) callback(0) }) }
async function open() {
  render(<ReaderPage onOpenTheme={() => undefined} />)
  await screen.findByRole('heading', { name: book.title })
  await flush(); scrollToIndex.mockClear()
  const reader = screen.getByTestId('reader-scroll')
  Object.defineProperties(reader, { scrollHeight: { configurable: true, value: 1000 }, clientHeight: { configurable: true, value: 200 },
    scrollTop: { configurable: true, writable: true, value: 0 } })
  fireEvent.click(screen.getByRole('button', { name: '目录' }))
  await screen.findByRole('button', { name: chapter.title })
  return reader
}

describe('Reader 添加书签', () => {
  it('保存当前的精确 TXT 定位，忙时不重复提交，失败后保留焦点供重试', async () => {
    const pending = deferred<AnnotationCreateResponse>()
    const create = vi.mocked(window.congRead.annotations.create).mockImplementation(async (request) => {
      const savedAt = '2026-10-11T00:00:00.000Z'
      return { ok: true, value: { ...request, id: 'bookmark-1', createdAt: savedAt, updatedAt: savedAt } }
    }).mockReturnValueOnce(pending.promise)
    await open()
    fireEvent.click(screen.getByRole('button', { name: chapter.title }))
    await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({ bookId: book.id, anchorOffset: chapter.start.offset }))

    const button = screen.getByRole('button', { name: '添加书签' })
    const status = screen.getByRole('status', { name: '书签状态' })
    const user = userEvent.setup()
    button.focus()
    await user.keyboard('{Enter}')
    expect(status).toHaveTextContent('正在添加')
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toHaveFocus()
    await user.keyboard(' ')
    const request = { bookId: book.id, contentHash: book.contentHash, kind: 'bookmark',
      start: chapter.start, end: null, quote: null, note: null }
    expect(create).toHaveBeenCalledExactlyOnceWith(request)

    await act(async () => pending.resolve({ ok: false, error: { code: 'STORAGE_FAILED', message: '保存失败' } }))
    expect(status).toHaveTextContent('添加失败，请重试')
    expect(button).toHaveFocus()
    await user.keyboard(' ')
    expect(create).toHaveBeenCalledTimes(2)
    expect(create).toHaveBeenLastCalledWith(request)
    expect(status).toHaveTextContent('已添加书签')
    expect(button).toHaveFocus()
  })

  it('切书后旧请求的反馈不会出现在新书工具栏', async () => {
    const pending = deferred<AnnotationCreateResponse>()
    vi.mocked(window.congRead.annotations.create).mockReturnValue(pending.promise)
    await open()
    fireEvent.click(screen.getByRole('button', { name: '添加书签' }))
    expect(screen.getByRole('status', { name: '书签状态' })).toHaveTextContent('正在添加')

    const second = { ...book, id: '22222222-2222-4222-8222-222222222222', title: '第二本书' }
    vi.mocked(window.congRead.readBook).mockResolvedValueOnce({ ok: true, value: { book: second, text } })
    act(() => useAppStore.setState({ selectedBookId: second.id }))
    await screen.findByRole('heading', { name: second.title })
    await act(async () => pending.resolve({ ok: false, error: { code: 'STORAGE_FAILED', message: '旧请求失败' } }))
    expect(screen.getByRole('status', { name: '书签状态' })).toBeEmptyDOMElement()
    expect(screen.getByRole('button', { name: '添加书签' })).not.toHaveAttribute('aria-disabled')
  })
})

describe('目录与阅读位置会话', () => {
  it('搜索可键盘打开、Escape与关闭恢复焦点，和目录互斥且不保存或改变正文', async () => {
    const reader = await open()
    const user = userEvent.setup()
    const trigger = screen.getByRole('button', { name: '搜索' })
    trigger.focus(); await user.keyboard('{Enter}')
    expect(screen.getByRole('textbox', { name: '搜索正文' })).toHaveFocus()
    expect(screen.queryByRole('navigation', { name: '书籍目录' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '目录' })).toHaveAttribute('aria-expanded', 'false')
    expect(reader.scrollTop).toBe(0); expect(save).not.toHaveBeenCalled()
    const paragraph = reader.querySelector('.text-block')!
    expect(paragraph.childNodes).toHaveLength(1); expect(paragraph.firstChild?.nodeType).toBe(Node.TEXT_NODE)
    await user.keyboard('{Escape}'); expect(reader).toHaveFocus()
    expect(screen.queryByRole('region', { name: '书内搜索' })).not.toBeInTheDocument()
    fireEvent.click(trigger); fireEvent.click(screen.getByRole('button', { name: '关闭搜索' }))
    expect(reader).toHaveFocus()
    fireEvent.click(trigger); fireEvent.click(screen.getByRole('button', { name: '目录' }))
    await screen.findByRole('button', { name: chapter.title })
    expect(screen.queryByRole('region', { name: '书内搜索' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '关闭目录' })).toHaveFocus()
    expect(save).not.toHaveBeenCalled(); expect(reader.scrollTop).toBe(0)
  })

  it('搜索开关后保留缩进章节精确UTF16锚点、正文单Text及后续flush', async () => {
    const reader = await open()
    fireEvent.click(screen.getByRole('button', { name: chapter.title }))
    await waitFor(() => expect(save).toHaveBeenCalledOnce()); await flush(); save.mockClear()
    const percentage = screen.getByRole('progressbar').getAttribute('aria-valuenow')
    fireEvent.click(screen.getByRole('button', { name: '搜索' })); await flush()
    fireEvent.click(screen.getByRole('button', { name: '关闭搜索' })); await flush()
    expect(save).not.toHaveBeenCalled()
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', percentage)
    for (const paragraph of reader.querySelectorAll('.text-block')) {
      expect(paragraph.childNodes).toHaveLength(1); expect(paragraph.firstChild?.nodeType).toBe(Node.TEXT_NODE)
    }
    fireEvent.scroll(reader); fireEvent.blur(window)
    await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({ bookId: book.id, anchorOffset: chapter.start.offset }))
  })

  it('切书在新书读取完成前同步卸载搜索面板', async () => {
    await open(); fireEvent.click(screen.getByRole('button', { name: '搜索' }))
    const pending = deferred<Result<{ book: Book; text: string }>>()
    vi.mocked(window.congRead.readBook).mockReturnValueOnce(pending.promise)
    act(() => useAppStore.setState({ selectedBookId: '22222222-2222-4222-8222-222222222222' }))
    expect(screen.queryByRole('region', { name: '书内搜索' })).not.toBeInTheDocument()
    expect(screen.getByText('正在打开书籍…')).toBeInTheDocument()
    expect(save).not.toHaveBeenCalled()
  })

  it('隐藏当前章和撤销只刷新目录跟随，不移动正文、不保存或改变阅读进度', async () => {
    let hidden = false, generation = 0
    const api = window.congRead.chapters
    vi.mocked(api.status).mockImplementation(async () => ({ ok: true, value: { schemaVersion: 1, bookId: book.id, task: null,
      facts: { state: 'ready', revision: hidden ? 'empty' : 'rev', contentHash: book.contentHash,
        contentLength: text.length, visibleCount: hidden ? 0 : 1 } } }))
    vi.mocked(api.page).mockImplementation(async () => ({ ok: true, value: { schemaVersion: 1, bookId: book.id,
      revision: hidden ? 'empty' : 'rev', items: hidden ? [] : [chapter], nextCursor: null } }))
    api.hiddenStatus = vi.fn<CongReadApi['chapters']['hiddenStatus']>(async () => ({ ok: true, value: { schemaVersion: 1, bookId: book.id,
      contentHash: book.contentHash, contentLength: text.length, revision: `hidden-${generation}`, count: hidden ? 1 : 0 } }))
    api.hide = vi.fn<CongReadApi['chapters']['hide']>(async () => { hidden = true; ++generation; return { ok: true, value: { schemaVersion: 1, bookId: book.id, accepted: true } } })
    api.restore = vi.fn<CongReadApi['chapters']['restore']>(async () => { hidden = false; ++generation; return { ok: true, value: { schemaVersion: 1, bookId: book.id, accepted: true } } })
    const reader = await open()
    fireEvent.click(screen.getByRole('button', { name: chapter.title }))
    await waitFor(() => expect(save).toHaveBeenCalledOnce()); await flush()
    const percentage = screen.getByRole('progressbar', { name: '阅读进度' }).getAttribute('aria-valuenow')
    const top = reader.scrollTop
    save.mockClear(); scrollToIndex.mockClear()
    fireEvent.click(screen.getByRole('button', { name: `隐藏 ${chapter.title}` }))
    await screen.findByRole('button', { name: '撤销隐藏' })
    await waitFor(() => expect(screen.getByRole('status', { name: '当前章节' })).toHaveTextContent('没有可用章节'))
    expect(save).not.toHaveBeenCalled(); expect(reader.scrollTop).toBe(top)
    expect(screen.getByRole('progressbar', { name: '阅读进度' })).toHaveAttribute('aria-valuenow', percentage)
    fireEvent.click(screen.getByRole('button', { name: '撤销隐藏' }))
    await waitFor(() => expect(screen.getByRole('status', { name: '当前章节' })).toHaveTextContent(chapter.title))
    expect(save).not.toHaveBeenCalled(); expect(reader.scrollTop).toBe(top)
    expect(scrollToIndex).not.toHaveBeenCalled()
    fireEvent.blur(window)
    await waitFor(() => expect(save).toHaveBeenCalledWith({ bookId: book.id, anchorOffset: chapter.start.offset }))
  })

  it('旧末尾虚拟窗口下原生滚动回顶部时，当前章与持久进度统一恢复前言0', async () => {
    const reader = await open()
    reader.scrollTop = 800; fireEvent.scroll(reader)
    await waitFor(() => expect(screen.getByRole('status', { name: '当前章节' })).toHaveTextContent(chapter.title))
    renderedReaderWindow.indices = [2]
    // The native scroll fires while getVirtualItems() still contains only the old tail.
    reader.scrollTop = 0; fireEvent.scroll(reader); fireEvent.blur(window)
    await waitFor(() => expect(screen.getByRole('status', { name: '当前章节' })).toHaveTextContent('前言或章节之外'))
    expect(save).toHaveBeenLastCalledWith({ bookId: book.id, anchorOffset: 0 })
    expect(screen.getByRole('progressbar', { name: '阅读进度' })).toHaveAttribute('aria-valuenow', '0')
    expect(scrollToIndex).not.toHaveBeenCalled()
    expect(reader.scrollTop).toBe(0)
  })

  it.each([['tail-to-middle', [2], 110, text.indexOf('　　')],
    ['head-to-middle', [0], 250, text.indexOf('正文')]] as const)('大跨度%s按实际offset查完整布局，旧可见窗口不改变保存锚点', async (_, oldWindow, scrollTop, expected) => {
    const reader = await open()
    renderedReaderWindow.indices = [...oldWindow]
    reader.scrollTop = scrollTop; fireEvent.scroll(reader); fireEvent.blur(window)
    await waitFor(() => expect(save).toHaveBeenCalledWith({ bookId: book.id, anchorOffset: expected }))
    expect(scrollToIndex).not.toHaveBeenCalled()
  })

  it('自然滚动和EOF发布真实UTF-16锚点并更新当前章，不自动跳转或立即写进度', async () => {
    const reader = await open()
    expect(screen.getByRole('status', { name: '当前章节' })).toHaveTextContent('前言或章节之外')
    const first = screen.getByRole('button', { name: chapter.title })
    first.focus(); scrollToIndex.mockClear()
    reader.scrollTop = 250; fireEvent.scroll(reader)
    await waitFor(() => expect(screen.getByRole('status', { name: '当前章节' })).toHaveTextContent(chapter.title))
    expect(first).toHaveAttribute('aria-current', 'location')
    expect(first).toHaveFocus()
    expect(scrollToIndex).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(locate).toHaveBeenLastCalledWith(expect.objectContaining({ locator: { schemaVersion: 1, format: 'txt', offset: text.indexOf('正文') } }))
    reader.scrollTop = 800; fireEvent.scroll(reader)
    await waitFor(() => expect(locate).toHaveBeenLastCalledWith(expect.objectContaining({ locator: { schemaVersion: 1, format: 'txt', offset: text.length } })))
    expect(screen.getByRole('status', { name: '当前章节' })).toHaveTextContent(chapter.title)
    expect(save).not.toHaveBeenCalled()
  })

  it('恢复的精确锚点用于当前章查询，随后手动输入同步撤销在途跟随结果', async () => {
    vi.mocked(window.congRead.readBook).mockResolvedValueOnce({ ok: true, value: {
      book: { ...book, progress: { ...book.progress, anchorOffset: chapter.start.offset } }, text } })
    const pending = deferred<ChapterLocateResponse>()
    locate.mockReturnValueOnce(pending.promise)
    const reader = await open()
    expect(locate).toHaveBeenCalledWith(expect.objectContaining({ locator: chapter.start }))
    fireEvent.wheel(reader)
    await act(async () => pending.resolve(located))
    expect(screen.getByRole('status', { name: '当前章节' })).not.toHaveTextContent(chapter.title)
    await waitFor(() => expect(screen.getByRole('status', { name: '当前章节' })).toHaveTextContent(chapter.title))
    expect(save).not.toHaveBeenCalled()
  })

  it('键盘打开/Escape关闭恢复触发器焦点，重开后可按Enter跳转', async () => {
    render(<ReaderPage onOpenTheme={() => undefined} />)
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

const mixedText = '前言🧭\n　　AbC\nABC\nabc\n'
const offsets = [mixedText.indexOf('AbC'), mixedText.indexOf('ABC'), mixedText.indexOf('abc')]
function readerSearchPage(): SearchPage {
  return { schemaVersion: 1, state: 'ready', total: 3, indexGeneration: 'v1', nextCursor: null,
    coverage: { indexedBooks: 1, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 },
    navigation: { startIndex: 0, previousCursor: null, lastCursor: null, snapshotId: 'b'.repeat(64), contentHash: book.contentHash },
    items: offsets.map((offset, index) => ({ id: 'hit-' + index, bookId: book.id, sourceId: book.id + ':body',
      field: 'body', matchOffset: offset, matchLength: 3, locator: { schemaVersion: 1, format: 'txt', offset },
      snippet: { text: mixedText.slice(offset, offset + 3), highlight: { start: 0, end: 3 } } })) }
}
function resultFor(request: SearchCancellableRequest, page: SearchPage): SearchCancellableResponse {
  return { ok: true, value: { schemaVersion: 1, clientId: request.clientId, requestId: request.requestId, page } }
}

async function openReaderSearch(page = readerSearchPage(), keyword = 'aBc') {
  const readerBook = { ...book, contentLength: mixedText.length }
  vi.mocked(window.congRead.readBook).mockResolvedValueOnce({ ok: true, value: { book: readerBook, text: mixedText } })
  const query = vi.fn<CongReadApi['search']['queryCancellable']>(async (request) => resultFor(request, page))
  window.congRead = { ...window.congRead, search: { ...window.congRead.search, queryCancellable: query, cancel: vi.fn() } }
  const reader = await open()
  fireEvent.click(screen.getByRole('button', { name: '搜索' }))
  const input = screen.getByRole('textbox', { name: '搜索正文' })
  fireEvent.change(input, { target: { value: keyword } })
  fireEvent.keyDown(input, { key: 'Enter' }); await screen.findByRole('button', { name: '下一项' })
  return { reader, query, input, page }
}

describe('书内搜索同步提交阅读位置', () => {
  it.each(['wheel', 'pointer', 'key', 'search', 'chapter', 'ABA'] as const)('点击候选后 %s 先于响应，原结果不滚动不保存', async (operation) => {
    const { reader, query, page } = await openReaderSearch()
    const delayed = deferred<SearchCancellableResponse>()
    query.mockReturnValueOnce(delayed.promise)
    fireEvent.click(screen.getByRole('button', { name: '下一项' }))
    scrollToIndex.mockClear()
    if (operation === 'wheel') fireEvent.wheel(reader, { deltaY: 20 })
    if (operation === 'pointer') fireEvent.pointerDown(reader)
    if (operation === 'key') fireEvent.keyDown(reader, { key: 'PageDown' })
    if (operation === 'search') fireEvent.click(screen.getByRole('button', { name: '搜索' }))
    if (operation === 'chapter') fireEvent.click(screen.getByRole('button', { name: '目录' }))
    if (operation === 'ABA') {
      act(() => useAppStore.setState({ selectedBookId: '22222222-2222-4222-8222-222222222222' }))
      act(() => useAppStore.setState({ selectedBookId: book.id }))
    }
    await act(async () => { delayed.resolve(resultFor(query.mock.calls[1][0], page)) })
    expect(scrollToIndex).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled()
    expect(document.querySelector('.book-search-hit[aria-current]')).toBeNull()
  })

  it.each(['original', 'unicode', 'length', 'end', 'negative', 'field', 'book', 'format'] as const)('复核 %s 不匹配时不会保存或移动', async (mismatch) => {
    const first = readerSearchPage(), original = first.items[0]
    const offset = mismatch === 'original' ? 0 : mismatch === 'end' ? mixedText.length - 1 : mismatch === 'negative' ? -1 : offsets[0]
    const changed = { ...original, bookId: mismatch === 'book' ? 'other' : book.id,
      matchLength: mismatch === 'length' ? 2 : 3,
      field: mismatch === 'field' ? 'title' as const : 'body' as const,
      locator: mismatch === 'format' ? { schemaVersion: 1 as const, format: 'pdf' as const, pageIndex: 0 }
        : { schemaVersion: 1 as const, format: 'txt' as const, offset } }
    await openReaderSearch({ ...first, items: [changed, ...first.items.slice(1)] }, mismatch === 'unicode' ? 'ＡbC' : 'aBc')
    scrollToIndex.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '下一项' }))
    await waitFor(() => expect(screen.getByRole('status', { name: '搜索状态' })).toHaveTextContent('无法确认'))
    expect(document.querySelector('.book-search-hit[aria-current]')).toBeNull()
    expect(save).not.toHaveBeenCalled(); expect(scrollToIndex).not.toHaveBeenCalled()
  })

  it('保存尚未完成就确认当前序号，键盘切换后旧保存返回不能改写新选择', async () => {
    await openReaderSearch(); const user = userEvent.setup()
    const firstSave = deferred<Result<Book>>(), secondSave = deferred<Result<Book>>()
    save.mockReturnValueOnce(firstSave.promise).mockReturnValueOnce(secondSave.promise)
    const next = screen.getByRole('button', { name: '下一项' })
    next.focus(); await user.keyboard('{Enter}')
    expect(screen.getByRole('button', { name: /^第1处匹配/ })).toHaveAttribute('aria-current', 'location')
    expect(save).toHaveBeenNthCalledWith(1, { bookId: book.id, anchorOffset: offsets[0] })
    expect(next).toHaveFocus()
    await user.keyboard(' ')
    const second = screen.getByRole('button', { name: /^第2处匹配/ })
    expect(second).toHaveAttribute('aria-current', 'location')
    expect(save).toHaveBeenNthCalledWith(2, { bookId: book.id, anchorOffset: offsets[1] })
    await act(async () => { secondSave.resolve({ ok: true, value: book }); firstSave.resolve({ ok: false, error: { code: 'STORAGE_FAILED', message: '旧失败' } }) })
    expect(second).toHaveAttribute('aria-current', 'location')
    expect(screen.queryByText('旧失败')).toBeNull(); expect(next).toHaveFocus()
    const last = screen.getByRole('button', { name: /^第3处匹配/ }); last.focus(); await user.keyboard('{Enter}')
    expect(last).toHaveAttribute('aria-current', 'location'); expect(last).toHaveFocus()
    expect(save).toHaveBeenNthCalledWith(3, { bookId: book.id, anchorOffset: offsets[2] })
  })

  it('搜索跳转后可返回搜索前位置，关闭搜索后空格翻页不会重新打开搜索', async () => {
    const { reader } = await openReaderSearch()
    const user = userEvent.setup()
    fireEvent.click(screen.getByRole('button', { name: '下一项' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith({ bookId: book.id, anchorOffset: offsets[0] }))
    await user.click(screen.getByRole('button', { name: '返回原位置' }))
    await waitFor(() => expect(save).toHaveBeenLastCalledWith({ bookId: book.id, anchorOffset: 0 }))
    fireEvent.keyDown(screen.getByRole('textbox', { name: '搜索正文' }), { key: 'Escape' })
    expect(reader).toHaveFocus()
    fireEvent.keyDown(reader, { key: ' ' })
    expect(screen.queryByRole('region', { name: '书内搜索' })).not.toBeInTheDocument()
  })
})
