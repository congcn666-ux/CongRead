import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ReaderPage } from '../../src/renderer/pages/ReaderPage'
import type { ReaderViewHandle } from '../../src/renderer/features/pagination'
import { runCloseFlush } from '../../src/renderer/services/close-coordinator'
import { useAppStore, type ReaderLaunchTarget } from '../../src/renderer/stores/app-store'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import { createEpubLocator, createPdfLocator, createTxtLocator, type PdfLocator } from '../../src/shared/locator'
import { DEFAULT_READER_SETTINGS, type Book, type BookContent, type Result } from '../../src/shared/models'

const virtualizer = vi.hoisted(() => ({
  scrollToIndex: vi.fn(),
  measure: vi.fn(),
  measureElement: vi.fn(),
  getVirtualItemForOffset: () => ({ index: 0, start: 0, end: 1000, key: '0-32', size: 1000, lane: 0 }),
  getTotalSize: () => 2000,
  getVirtualItems: () => [{ index: 0, start: 0, end: 1000, key: '0-32', size: 1000, lane: 0 }],
}))

const epubHandleSpies = vi.hoisted(() => ({
  scrollToLocator: vi.fn(),
  scrollToSpine: vi.fn(),
  scrollToSearchHit: vi.fn(() => true),
  getVisiblePosition: vi.fn(() => null as null | { locator: ReturnType<typeof createEpubLocator>; spineIndex: number; percentage: number; quote: string | null }),
  getCurrentLocator: vi.fn(() => null as null | ReturnType<typeof createEpubLocator>),
}))

const pdfViewSpies = vi.hoisted(() => ({
  initialLocators: [] as Array<PdfLocator | undefined>,
  currentLocator: { schemaVersion: 1 as const, format: 'pdf' as const, pageIndex: 0 } as PdfLocator,
  goToLocator: vi.fn(() => true),
}))

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (options?: { count?: number }) => ({
    ...virtualizer,
    getVirtualItems: () => (options?.count === 0 ? [] : virtualizer.getVirtualItems()),
  }),
}))

vi.mock('../../src/renderer/features/epub/EpubReflowView', async () => {
  const React = await import('react')
  return {
    EpubReflowView: React.forwardRef(function MockEpubReflowView(_props: unknown, ref: React.ForwardedRef<unknown>) {
      React.useImperativeHandle(ref, () => ({
        scrollToLocator: epubHandleSpies.scrollToLocator,
        scrollToSpine: epubHandleSpies.scrollToSpine,
        scrollToSearchHit: epubHandleSpies.scrollToSearchHit,
        getVisiblePosition: epubHandleSpies.getVisiblePosition,
        getCurrentLocator: epubHandleSpies.getCurrentLocator,
      }))
      return React.createElement('div', { 'data-testid': 'mock-epub-view' }, 'EPUB')
    }),
  }
})

vi.mock('../../src/renderer/features/pdf/PdfBookView', async () => {
  const React = await import('react')
  return {
    PdfBookView: React.forwardRef(function MockPdfBookView(
      props: { initialLocator?: ReturnType<typeof createPdfLocator>; onLocatorChange?: (locator: ReturnType<typeof createPdfLocator>, percentage: number) => void },
      ref: React.ForwardedRef<unknown>,
    ) {
      pdfViewSpies.initialLocators.push(props.initialLocator)
      React.useImperativeHandle(ref, () => ({
        goToLocator: pdfViewSpies.goToLocator,
        getCurrentLocator: () => pdfViewSpies.currentLocator,
        getPageCount: () => 20,
        getVisiblePages: () => [pdfViewSpies.currentLocator.pageIndex],
        nextPage: () => false,
        previousPage: () => false,
      }))
      return React.createElement('div', { 'data-testid': 'mock-pdf-view' }, `PDF:${props.initialLocator?.pageIndex ?? 'none'}`)
    }),
  }
})

const TXT_TEXT = '第一章 雾中灯塔 Alpha 段落内容结尾。'
const BOOK_A: Book = {
  id: '11111111-1111-4111-8111-111111111111',
  format: 'txt',
  title: '契约样书甲',
  originalFileName: 'book-a.txt',
  originalPath: '',
  sourceEncoding: 'utf-8',
  contentHash: 'a'.repeat(64),
  contentLength: TXT_TEXT.length,
  importedAt: '2026-12-20T00:00:00.000Z',
  lastReadAt: null,
  progress: { anchorOffset: 3, percentage: 12.5, updatedAt: null },
}

const BOOK_B: Book = {
  ...BOOK_A,
  id: '22222222-2222-4222-8222-222222222222',
  title: '契约样书乙',
  originalFileName: 'book-b.txt',
  contentHash: 'b'.repeat(64),
  progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
}

const EPUB_BOOK: Book = {
  ...BOOK_A,
  id: '33333333-3333-4333-8333-333333333333',
  format: 'epub',
  title: '契约 EPUB',
  originalFileName: 'book.epub',
  contentHash: 'c'.repeat(64),
  progress: {
    anchorOffset: 0,
    percentage: 35,
    updatedAt: null,
    locator: createEpubLocator('epubcfi(/6/4!/4/2)', 1),
  },
}

const EPUB_CONTENT: BookContent = {
  book: EPUB_BOOK,
  text: '',
  epub: {
    bookId: EPUB_BOOK.id,
    version: 3,
    language: 'zh-CN',
    chapters: [
      { spineIndex: 0, path: 'ch1.xhtml', lang: 'zh-CN', html: '<p>第一章正文</p>', css: '', visibleText: '第一章正文', textOffset: 0, rootCfi: 'epubcfi(/6/2!/4)', missingResources: [], blockedCount: 0 },
      { spineIndex: 1, path: 'ch2.xhtml', lang: 'zh-CN', html: '<p>第二章 Alpha 锚点</p>', css: '', visibleText: '第二章 Alpha 锚点', textOffset: 5, rootCfi: 'epubcfi(/6/4!/4)', missingResources: [], blockedCount: 0 },
    ],
    navigation: [],
    missingResources: [],
    blockedCount: 0,
  },
}

const PDF_BOOK: Book = {
  ...BOOK_A,
  id: '44444444-4444-4444-8444-444444444444',
  format: 'pdf',
  title: '契约 PDF',
  originalFileName: 'book.pdf',
  contentHash: 'd'.repeat(64),
  progress: {
    anchorOffset: 0,
    percentage: 40,
    updatedAt: null,
    locator: createPdfLocator(7, { y: 0.25 }),
  },
}

const PDF_CONTENT: BookContent = {
  book: PDF_BOOK,
  text: '',
  pdf: { bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]) },
}

let powerListeners: Set<(state: 'suspend' | 'resume') => void>
let visibilityState: DocumentVisibilityState

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function setupMockApi(overrides: Partial<CongReadApi> = {}) {
  powerListeners = new Set()
  visibilityState = 'visible'
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibilityState)
  const updateProgress = vi.fn<CongReadApi['updateProgress']>().mockImplementation(async (request) => ({
    ok: true,
    value: {
      ...(useAppStore.getState().books.find(b => b.id === request.bookId) ?? BOOK_A),
      progress: {
        anchorOffset: request.anchorOffset,
        percentage: request.percentage ?? 0,
        locator: request.locator,
        updatedAt: '2026-12-20T01:00:00.000Z',
      },
    },
  }))
  const api = {
    readBook: vi.fn<CongReadApi['readBook']>().mockResolvedValue({ ok: true, value: { book: BOOK_A, text: TXT_TEXT } }),
    updateProgress,
    listBooks: vi.fn<CongReadApi['listBooks']>().mockResolvedValue({ ok: true, value: [BOOK_A, BOOK_B] }),
    onFullscreenChanged: vi.fn(() => () => undefined),
    onPowerStateChanged: vi.fn((listener: (state: 'suspend' | 'resume') => void) => {
      powerListeners.add(listener)
      return () => { powerListeners.delete(listener) }
    }),
    stats: { activity: vi.fn().mockResolvedValue({ ok: true, value: true }) },
    annotations: { list: vi.fn().mockResolvedValue({ ok: true, value: { items: [], nextCursor: null } }) },
    ...overrides,
  } as unknown as CongReadApi
  window.congRead = api
  return api
}

function attachScrollGeometry(reader: HTMLElement) {
  Object.defineProperties(reader, {
    scrollHeight: { configurable: true, value: 1000 },
    clientHeight: { configurable: true, value: 200 },
    scrollTop: { configurable: true, writable: true, value: 0 },
  })
}

// Always exercise input after the initial positioning frame, while the
// virtualizer is still refining its measurements.
async function renderDuringTxtResume() {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
  render(<ReaderPage onOpenTheme={() => undefined} />)
  await screen.findByRole('heading', { name: BOOK_A.title })
  act(() => { vi.advanceTimersToNextFrame() })
  expect(virtualizer.scrollToIndex).toHaveBeenCalledWith(0, { align: 'start' })
  vi.useRealTimers()
}

function wheelTo(reader: HTMLElement, top: number) {
  fireEvent.wheel(reader, { deltaY: top - reader.scrollTop })
  reader.scrollTop = top
  fireEvent.scroll(reader)
}

beforeEach(() => {
  vi.clearAllMocks()
  pdfViewSpies.initialLocators.length = 0
  pdfViewSpies.currentLocator = createPdfLocator(7, { y: 0.25 })
  useAppStore.setState({
    ...DEFAULT_READER_SETTINGS,
    page: 'reader',
    selectedBookId: BOOK_A.id,
    preloadedContent: null,
    launchTarget: null,
    books: [BOOK_A, BOOK_B, EPUB_BOOK, PDF_BOOK],
    error: null,
  })
  setupMockApi()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Q09-02 三格式启动定位解析契约', () => {
  it('TXT 正文命中按 ASCII 大小写无关核对，匹配则跳转，失配则保留原进度并提示', async () => {
    const matchOffset = TXT_TEXT.indexOf('Alpha')
    const validTarget: ReaderLaunchTarget = {
      bookId: BOOK_A.id,
      field: 'body',
      sourceId: 'body:1',
      locator: createTxtLocator(matchOffset, TXT_TEXT.length),
      matchLength: 5,
      matchedText: 'alpha',
      snippetText: 'Alpha',
    }
    const handleRef = createRef<ReaderViewHandle>()
    useAppStore.getState().openBookWithTarget({ book: BOOK_A, text: TXT_TEXT }, validTarget)
    const view = render(<ReaderPage ref={handleRef} onOpenTheme={() => undefined} />)
    await screen.findByRole('heading', { name: BOOK_A.title })
    expect(handleRef.current?.getCurrentLocator()).toEqual(createTxtLocator(matchOffset, TXT_TEXT.length))
    expect(useAppStore.getState().error).toBeNull()
    view.unmount()

    const invalidTarget: ReaderLaunchTarget = {
      ...validTarget,
      matchedText: 'WRONG',
    }
    const handleRef2 = createRef<ReaderViewHandle>()
    useAppStore.getState().openBookWithTarget({ book: BOOK_A, text: TXT_TEXT }, invalidTarget)
    render(<ReaderPage ref={handleRef2} onOpenTheme={() => undefined} />)
    await screen.findByRole('heading', { name: BOOK_A.title })
    expect(handleRef2.current?.getCurrentLocator()).toEqual(createTxtLocator(BOOK_A.progress.anchorOffset, TXT_TEXT.length))
    expect(useAppStore.getState().error).toBe('该搜索结果对应的正文位置已失效，已为你打开书籍。')
  })

  it('TXT 章节越界、书签孤立与批注孤立均按约定打开面板、保留回退位置并提示', async () => {
    const chapterInvalid: ReaderLaunchTarget = {
      bookId: BOOK_A.id,
      field: 'chapter',
      sourceId: 'ch:1',
      locator: createTxtLocator(9999, 10000),
      matchLength: 3,
      matchedText: '第一章',
      snippetText: '第一章',
    }
    const ref1 = createRef<ReaderViewHandle>()
    useAppStore.getState().openBookWithTarget({ book: BOOK_A, text: TXT_TEXT }, chapterInvalid)
    const v1 = render(<ReaderPage ref={ref1} onOpenTheme={() => undefined} />)
    await screen.findByRole('heading', { name: BOOK_A.title })
    expect(ref1.current?.getCurrentLocator()).toEqual(createTxtLocator(BOOK_A.progress.anchorOffset, TXT_TEXT.length))
    expect(useAppStore.getState().error).toBe('该搜索结果对应的章节位置已失效，已为你打开书籍。')
    v1.unmount()

    const orphanBookmark: ReaderLaunchTarget = {
      bookId: BOOK_A.id,
      field: 'bookmark',
      sourceId: 'orphan:bm-1',
      locator: createTxtLocator(10, TXT_TEXT.length),
      matchLength: 2,
      matchedText: '灯塔',
      snippetText: '灯塔',
    }
    const ref2 = createRef<ReaderViewHandle>()
    useAppStore.getState().openBookWithTarget({ book: BOOK_A, text: TXT_TEXT }, orphanBookmark)
    const v2 = render(<ReaderPage ref={ref2} onOpenTheme={() => undefined} />)
    await screen.findByRole('heading', { name: BOOK_A.title })
    expect(ref2.current?.getCurrentLocator()).toEqual(createTxtLocator(BOOK_A.progress.anchorOffset, TXT_TEXT.length))
    expect(screen.getByRole('button', { name: '书签' })).toHaveAttribute('aria-expanded', 'true')
    expect(useAppStore.getState().error).toBe('该书签对应的原文位置已失效，已为你打开书签列表。')
    v2.unmount()

    const validNote: ReaderLaunchTarget = {
      bookId: BOOK_A.id,
      field: 'note',
      sourceId: 'note-1',
      locator: createTxtLocator(8, TXT_TEXT.length),
      matchLength: 2,
      matchedText: '灯塔',
      snippetText: '灯塔',
    }
    const ref3 = createRef<ReaderViewHandle>()
    useAppStore.getState().openBookWithTarget({ book: BOOK_A, text: TXT_TEXT }, validNote)
    render(<ReaderPage ref={ref3} onOpenTheme={() => undefined} />)
    await screen.findByRole('heading', { name: BOOK_A.title })
    expect(ref3.current?.getCurrentLocator()).toEqual(createTxtLocator(8, TXT_TEXT.length))
    expect(screen.getByRole('button', { name: '批注' })).toHaveAttribute('aria-expanded', 'true')
  })

  it('EPUB 命中触发检索跳转，越界书签与孤立批注回退已保存位置并展开对应面板', async () => {
    const bodyTarget: ReaderLaunchTarget = {
      bookId: EPUB_BOOK.id,
      field: 'body',
      sourceId: 'body:epub',
      locator: createEpubLocator('epubcfi(/6/4!/4/2/1:0)', 1),
      matchLength: 5,
      matchedText: 'Alpha',
      snippetText: 'Alpha',
    }
    const ref1 = createRef<ReaderViewHandle>()
    useAppStore.getState().openBookWithTarget(EPUB_CONTENT, bodyTarget)
    const v1 = render(<ReaderPage ref={ref1} onOpenTheme={() => undefined} />)
    await screen.findByRole('heading', { name: EPUB_BOOK.title })
    await waitFor(() => expect(epubHandleSpies.scrollToSearchHit).toHaveBeenCalledWith(1, 'Alpha'))
    expect(ref1.current?.getCurrentLocator()).toEqual(bodyTarget.locator)
    v1.unmount()

    const invalidBookmark: ReaderLaunchTarget = {
      bookId: EPUB_BOOK.id,
      field: 'bookmark',
      sourceId: 'bm-oob',
      locator: createEpubLocator('epubcfi(/6/99!/4)', 9),
      matchLength: 2,
      matchedText: '失效',
      snippetText: '失效',
    }
    const ref2 = createRef<ReaderViewHandle>()
    useAppStore.getState().openBookWithTarget(EPUB_CONTENT, invalidBookmark)
    render(<ReaderPage ref={ref2} onOpenTheme={() => undefined} />)
    await screen.findByRole('heading', { name: EPUB_BOOK.title })
    expect(ref2.current?.getCurrentLocator()).toEqual(EPUB_BOOK.progress.locator)
    expect(screen.getByRole('button', { name: '书签' })).toHaveAttribute('aria-expanded', 'true')
    expect(useAppStore.getState().error).toBe('该书签对应的原文位置已失效，已为你打开书签列表。')
  })

  it('PDF 启动优先使用 launchTarget 定位，否则恢复已保存 PdfLocator', async () => {
    const targetLocator = createPdfLocator(12, { y: 0.5 })
    const pdfTarget: ReaderLaunchTarget = {
      bookId: PDF_BOOK.id,
      field: 'body',
      sourceId: 'pdf:12',
      locator: targetLocator,
      matchLength: 2,
      matchedText: '正文',
      snippetText: '正文',
    }
    useAppStore.getState().openBookWithTarget(PDF_CONTENT, pdfTarget)
    const v1 = render(<ReaderPage onOpenTheme={() => undefined} />)
    await screen.findByTestId('mock-pdf-view')
    expect(pdfViewSpies.initialLocators.at(-1)).toEqual(targetLocator)
    v1.unmount()

    setupMockApi({ readBook: vi.fn().mockResolvedValue({ ok: true, value: PDF_CONTENT }) })
    useAppStore.getState().openBook(PDF_BOOK.id)
    render(<ReaderPage onOpenTheme={() => undefined} />)
    await screen.findByTestId('mock-pdf-view')
    expect(pdfViewSpies.initialLocators.at(-1)).toEqual(PDF_BOOK.progress.locator)
  })

  it('PDF 导航跳转直接把目标 locator 落盘，不被尚未提交的视图句柄旧页覆盖', async () => {
    const api = setupMockApi({ readBook: vi.fn().mockResolvedValue({ ok: true, value: PDF_CONTENT }) })
    pdfViewSpies.currentLocator = createPdfLocator(2, { y: 0.1 })
    const handleRef = createRef<ReaderViewHandle>()
    useAppStore.getState().openBook(PDF_BOOK.id)
    render(<ReaderPage ref={handleRef} onOpenTheme={() => undefined} />)
    await screen.findByTestId('mock-pdf-view')

    const nextTarget = createPdfLocator(15, { y: 0.4 })
    await act(async () => { await handleRef.current?.goTo(nextTarget) })
    expect(pdfViewSpies.goToLocator).toHaveBeenCalledWith(nextTarget)
    expect(api.updateProgress).toHaveBeenCalledWith({
      bookId: PDF_BOOK.id,
      anchorOffset: 0,
      locator: nextTarget,
      percentage: expect.any(Number),
    })
  })
})

describe('Q09-02 进度持久化、生命周期落盘与竞态守卫契约', () => {
  it('防抖合并滚动保存，并在 blur/beforeunload/visibilitychange/suspend/closeFlush 时立即落盘且清零定时器', async () => {
    const api = setupMockApi()
    await renderDuringTxtResume()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const reader = screen.getByTestId('reader-scroll')
    attachScrollGeometry(reader)

    // 连续滚动只合并为一次 1500ms 防抖提交
    wheelTo(reader, 800)
    vi.advanceTimersByTime(1000)
    wheelTo(reader, 0)
    wheelTo(reader, 800)
    expect(api.updateProgress).not.toHaveBeenCalled()
    await act(async () => { vi.advanceTimersByTime(500) })
    expect(api.updateProgress).toHaveBeenCalledTimes(1)
    expect(api.updateProgress).toHaveBeenLastCalledWith({ bookId: BOOK_A.id, anchorOffset: TXT_TEXT.length })

    // 每次立即落盘路径都必须先清定时器，推进 1500ms 不重复提交
    const triggers: Array<() => Promise<void> | void> = [
      () => { fireEvent.blur(window) },
      () => { fireEvent(window, new Event('beforeunload')) },
      () => {
        visibilityState = 'hidden'
        fireEvent(document, new Event('visibilitychange'))
      },
      () => { for (const fn of powerListeners) fn('suspend') },
      async () => { await runCloseFlush() },
    ]
    let expectedCalls = 1
    for (const trigger of triggers) {
      wheelTo(reader, expectedCalls % 2 === 0 ? 800 : 0)
      await act(async () => { await trigger() })
      expectedCalls += 1
      expect(api.updateProgress).toHaveBeenCalledTimes(expectedCalls)
      await act(async () => { vi.advanceTimersByTime(2000) })
      expect(api.updateProgress).toHaveBeenCalledTimes(expectedCalls)
    }

    // visible 与 resume 不应误触发保存
    visibilityState = 'visible'
    fireEvent(document, new Event('visibilitychange'))
    for (const fn of powerListeners) fn('resume')
    expect(api.updateProgress).toHaveBeenCalledTimes(expectedCalls)
  })

  it('书籍未加载完成时触发 blur/suspend/closeFlush 绝不覆写为 anchorOffset=0，卸载后清理全部监听与定时器', async () => {
    const pendingRead = createDeferred<Result<BookContent>>()
    const api = setupMockApi({
      readBook: vi.fn().mockReturnValue(pendingRead.promise),
    })
    const view = render(<ReaderPage onOpenTheme={() => undefined} />)
    expect(screen.getByText('正在打开书籍…')).toBeInTheDocument()

    fireEvent.blur(window)
    for (const fn of powerListeners) fn('suspend')
    await act(async () => { await runCloseFlush() })
    expect(api.updateProgress).not.toHaveBeenCalled()

    await act(async () => {
      pendingRead.resolve({ ok: true, value: { book: BOOK_A, text: TXT_TEXT } })
      await pendingRead.promise
    })
    const reader = await screen.findByTestId('reader-scroll')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    attachScrollGeometry(reader)
    wheelTo(reader, 800)
    view.unmount()

    expect(powerListeners.size).toBe(0)
    fireEvent.blur(window)
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(api.updateProgress).not.toHaveBeenCalled()
  })

  it('切书与同书乱序保存回包被丢弃，不污染新书状态或错误栏', async () => {
    const firstSave = createDeferred<Result<Book>>()
    const secondSave = createDeferred<Result<Book>>()
    const updateProgress = vi.fn<CongReadApi['updateProgress']>()
      .mockReturnValueOnce(firstSave.promise)
      .mockReturnValueOnce(secondSave.promise)
    const readBook = vi.fn<CongReadApi['readBook']>()
      .mockResolvedValueOnce({ ok: true, value: { book: BOOK_A, text: TXT_TEXT } })
      .mockResolvedValueOnce({ ok: true, value: { book: BOOK_B, text: '乙书正文内容' } })
    setupMockApi({ readBook, updateProgress })

    render(<ReaderPage onOpenTheme={() => undefined} />)
    await screen.findByRole('heading', { name: BOOK_A.title })
    const reader = screen.getByTestId('reader-scroll')
    attachScrollGeometry(reader)

    // 同一本书发起先后两次保存：第二次先成功，第一次后失败也不得报错
    wheelTo(reader, 800)
    fireEvent.blur(window)
    wheelTo(reader, 0)
    fireEvent.blur(window)
    expect(updateProgress).toHaveBeenCalledTimes(2)

    await act(async () => {
      secondSave.resolve({ ok: true, value: { ...BOOK_A, progress: { anchorOffset: 0, percentage: 0, updatedAt: '2026-12-20T01:00:00.000Z' } } })
      await secondSave.promise
    })
    await act(async () => {
      firstSave.resolve({ ok: false, error: { code: 'STORAGE_FAILED', message: '旧保存失败' } })
      await firstSave.promise
    })
    expect(useAppStore.getState().error).toBeNull()

    // 书 A 发起第三次保存，未返回前切到书 B；书 A 迟到报错不得污染书 B
    const staleBookASave = createDeferred<Result<Book>>()
    updateProgress.mockReturnValueOnce(staleBookASave.promise)
    fireEvent.blur(window)
    act(() => { useAppStore.setState({ selectedBookId: BOOK_B.id }) })
    await screen.findByRole('heading', { name: BOOK_B.title })

    await act(async () => {
      staleBookASave.resolve({ ok: false, error: { code: 'STORAGE_FAILED', message: '旧书迟到失败' } })
      await staleBookASave.promise
    })
    expect(useAppStore.getState().error).toBeNull()
  })

  it('离开阅读页并发等待进度落盘与阅读统计结束，若等待期间已切书则取消回架', async () => {
    const saveDeferred = createDeferred<Result<Book>>()
    const endDeferred = createDeferred<Result<boolean>>()
    const returnToLibrary = vi.fn().mockResolvedValue(undefined)
    useAppStore.setState({ returnToLibrary })
    const activity = vi.fn().mockImplementation((req: { signal: string }) => {
      if (req.signal === 'end') return endDeferred.promise
      return Promise.resolve({ ok: true, value: true })
    })
    const readBook = vi.fn<CongReadApi['readBook']>()
      .mockResolvedValueOnce({ ok: true, value: { book: BOOK_A, text: TXT_TEXT } })
      .mockResolvedValueOnce({ ok: true, value: { book: BOOK_B, text: '乙书正文' } })
    setupMockApi({
      readBook,
      updateProgress: vi.fn().mockReturnValue(saveDeferred.promise),
      stats: { activity } as unknown as CongReadApi['stats'],
    })

    render(<ReaderPage onOpenTheme={() => undefined} />)
    await screen.findByRole('heading', { name: BOOK_A.title })
    fireEvent.click(screen.getByRole('button', { name: '书架' }))
    expect(returnToLibrary).not.toHaveBeenCalled()

    await act(async () => {
      saveDeferred.resolve({ ok: true, value: BOOK_A })
      await saveDeferred.promise
    })
    expect(returnToLibrary).not.toHaveBeenCalled()

    // 切到书 B 后，即使旧书的 endReadingActivity 完成也不得把新书退回书架
    act(() => { useAppStore.setState({ selectedBookId: BOOK_B.id }) })
    await screen.findByRole('heading', { name: BOOK_B.title })
    await act(async () => {
      endDeferred.resolve({ ok: true, value: true })
      await endDeferred.promise
    })
    expect(returnToLibrary).not.toHaveBeenCalled()
  })

  it('编码切换先刷未保存偏移并在切换中屏蔽落盘，取消后恢复正常落盘', async () => {
    const switchDeferred = createDeferred<Result<Awaited<ReturnType<CongReadApi['switchEncoding']>> extends Result<infer V> ? V : never>>()
    const api = setupMockApi({
      previewEncoding: vi.fn().mockResolvedValue({ ok: true, value: { state: 'available', encoding: 'big5', text: TXT_TEXT, truncated: false } }),
      switchEncoding: vi.fn().mockReturnValue(switchDeferred.promise),
      cancelEncoding: vi.fn().mockResolvedValue({ ok: true, value: true }),
    })

    await renderDuringTxtResume()
    const reader = screen.getByTestId('reader-scroll')
    attachScrollGeometry(reader)

    // 先滚动到书尾（与 BOOK_A.progress.anchorOffset=3 不同）
    wheelTo(reader, 800)
    fireEvent.click(screen.getByRole('button', { name: '排版' }))
    const dialog = document.querySelector<HTMLDialogElement>('.encoding-dialog')!
    dialog.showModal = () => { dialog.open = true }
    dialog.close = () => { dialog.open = false; fireEvent(dialog, new Event('close')) }
    fireEvent.click(screen.getByRole('button', { name: '编码 · UTF-8' }))
    fireEvent.change(within(dialog).getByLabelText('候选编码'), { target: { value: 'big5' } })
    const apply = await within(dialog).findByRole('button', { name: '切换到 BIG5' })
    fireEvent.click(apply)

    await waitFor(() => expect(api.switchEncoding).toHaveBeenCalledWith(BOOK_A.id, 'big5', undefined))
    // 切换前已补刷未保存偏移一次
    expect(api.updateProgress).toHaveBeenCalledTimes(1)
    expect(api.updateProgress).toHaveBeenLastCalledWith({ bookId: BOOK_A.id, anchorOffset: TXT_TEXT.length })

    // 切换进行中，blur/suspend 全部被屏蔽
    fireEvent.blur(window)
    for (const fn of powerListeners) fn('suspend')
    expect(api.updateProgress).toHaveBeenCalledTimes(1)

    // 取消后解除屏蔽，blur 恢复正常保存
    await act(async () => {
      switchDeferred.resolve({ ok: false, error: { code: 'CANCELLED', message: '已取消' } })
      await switchDeferred.promise
    })
    fireEvent.blur(window)
    expect(api.updateProgress).toHaveBeenCalledTimes(2)
  })

  it('Q22-04 续读位置失配时显示恢复提示、保留原记录不覆盖，用户确认后恢复正常保存', async () => {
    const mismatchedBook: Book = {
      ...BOOK_A,
      progress: {
        anchorOffset: 4,
        percentage: 16.7,
        updatedAt: '2026-12-20T00:10:00.000Z',
        locator: createTxtLocator(4, TXT_TEXT.length, { exact: '已失效的旧段落' }),
      },
    }
    const returnToLibrary = vi.fn().mockResolvedValue(undefined)
    useAppStore.setState({
      selectedBookId: mismatchedBook.id,
      books: [mismatchedBook],
      returnToLibrary,
    })
    const api = setupMockApi({
      readBook: vi.fn().mockResolvedValue({ ok: true, value: { book: mismatchedBook, text: TXT_TEXT } }),
      chapters: {
        list: vi.fn().mockResolvedValue({
          ok: true,
          value: {
            items: [{
              id: 'ch-1',
              bookId: mismatchedBook.id,
              title: '第一章 雾中灯塔',
              orderIndex: 0,
              start: createTxtLocator(0, TXT_TEXT.length),
              end: createTxtLocator(TXT_TEXT.length, TXT_TEXT.length),
              hidden: false,
            }],
            revision: 'r1',
            hiddenCount: 0,
          },
        }),
        status: vi.fn().mockResolvedValue({ ok: true, value: { facts: { state: 'ready', totalCount: 1, visibleCount: 1, hiddenCount: 0 } } }),
        locate: vi.fn().mockResolvedValue({ ok: true, value: { chapter: null } }),
        hidden: vi.fn().mockResolvedValue({ ok: true, value: { items: [], revision: 'r1' } }),
      } as unknown as CongReadApi['chapters'],
      search: {
        status: vi.fn().mockResolvedValue({ ok: true, value: { state: 'ready' } }),
      } as unknown as CongReadApi['search'],
      tasks: {
        subscribe: vi.fn(() => () => undefined),
        list: vi.fn().mockResolvedValue({ ok: true, value: [] }),
      } as unknown as CongReadApi['tasks'],
    })

    render(<ReaderPage onOpenTheme={() => undefined} />)
    await screen.findByRole('heading', { name: mismatchedBook.title })

    const notice = screen.getByTestId('resume-mismatch-banner')
    expect(notice).toHaveAttribute('role', 'alert')
    expect(notice).toHaveTextContent('已保留原记录')
    expect(notice).toHaveTextContent('已失效的旧段落')

    // 滚动、失焦、休眠、关窗刷新和点击返回书架均不得覆盖原记录
    const reader = screen.getByTestId('reader-scroll')
    attachScrollGeometry(reader)
    wheelTo(reader, 800)
    fireEvent.blur(window)
    for (const fn of powerListeners) fn('suspend')
    await act(async () => { await runCloseFlush() })
    expect(api.updateProgress).not.toHaveBeenCalled()

    // 点击“打开目录”与“搜索正文”可直接进入恢复入口
    fireEvent.click(within(notice).getByRole('button', { name: '打开目录' }))
    expect(screen.getByRole('button', { name: '目录' })).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(within(notice).getByRole('button', { name: '搜索正文' }))
    expect(screen.getByRole('button', { name: '搜索' })).toHaveAttribute('aria-expanded', 'true')

    // 点击“暂不覆盖”收起提示后，返回书架仍保留原记录不被覆盖
    fireEvent.click(within(notice).getByRole('button', { name: '暂不覆盖' }))
    expect(screen.queryByTestId('resume-mismatch-banner')).not.toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '书架' })) })
    expect(returnToLibrary).toHaveBeenCalledTimes(1)
    expect(api.updateProgress).not.toHaveBeenCalled()
  })

  it('Q22-04 用户点击“从当前位置继续”后解除保护并持久化当前位置', async () => {
    const mismatchedBook: Book = {
      ...BOOK_A,
      progress: {
        anchorOffset: 4,
        percentage: 16.7,
        updatedAt: '2026-12-20T00:10:00.000Z',
        locator: createTxtLocator(4, TXT_TEXT.length, { exact: '已失效的旧段落' }),
      },
    }
    useAppStore.setState({ selectedBookId: mismatchedBook.id, books: [mismatchedBook] })
    const api = setupMockApi({
      readBook: vi.fn().mockResolvedValue({ ok: true, value: { book: mismatchedBook, text: TXT_TEXT } }),
    })

    render(<ReaderPage onOpenTheme={() => undefined} />)
    await screen.findByRole('heading', { name: mismatchedBook.title })
    const notice = screen.getByTestId('resume-mismatch-banner')
    await act(async () => {
      fireEvent.click(within(notice).getByRole('button', { name: '从当前位置继续' }))
    })
    expect(screen.queryByTestId('resume-mismatch-banner')).not.toBeInTheDocument()
    expect(api.updateProgress).toHaveBeenCalledTimes(1)
    expect(api.updateProgress).toHaveBeenLastCalledWith({ bookId: mismatchedBook.id, anchorOffset: 0 })
  })

  it('TXT 段首非零锚点续读在虚拟列表测量导致的被动滚动期间保留原锚点', async () => {
    const multiParagraphText = '第一段海风轻拂。\n\n第二段远处的灯塔在暮色中亮起。'
    const secondParagraphOffset = multiParagraphText.indexOf('第二段')
    const resumedBook: Book = {
      ...BOOK_A,
      contentLength: multiParagraphText.length,
      progress: {
        anchorOffset: secondParagraphOffset,
        percentage: 50,
        updatedAt: '2026-12-20T00:10:00.000Z',
      },
    }
    const rafQueue: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined)
    try {
      useAppStore.setState({ selectedBookId: resumedBook.id, books: [resumedBook] })
      const api = setupMockApi({
        readBook: vi.fn().mockResolvedValue({ ok: true, value: { book: resumedBook, text: multiParagraphText } }),
      })

      render(<ReaderPage onOpenTheme={() => undefined} />)
      await screen.findByRole('heading', { name: resumedBook.title })
      const reader = screen.getByTestId('reader-scroll')
      attachScrollGeometry(reader)

      // 执行初始定位 rAF，使非零段首进入多帧精定位阶段
      await act(async () => {
        const first = rafQueue.shift()
        first?.(16)
      })
      expect(virtualizer.scrollToIndex).toHaveBeenCalledWith(2, { align: 'start' })

      // 模拟虚拟列表测量完成引起的被动滚动漂移，尚未发生真实用户输入
      reader.scrollTop = 240
      fireEvent.scroll(reader)

      await act(async () => { await runCloseFlush() })
      expect(api.updateProgress).toHaveBeenCalledWith({
        bookId: resumedBook.id,
        anchorOffset: secondParagraphOffset,
      })
    } finally {
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  })
})
