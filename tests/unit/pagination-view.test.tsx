import { createRef } from 'react'
import { useReflowPagination, type ReaderViewHandle } from '../../src/renderer/features/pagination'
import { DEFAULT_READER_TYPOGRAPHY } from '../../src/shared/reader-typography'
import { act, fireEvent, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import { DEFAULT_READER_SETTINGS, type Book, type BookContent } from '../../src/shared/models'
import { ReaderPage } from '../../src/renderer/pages/ReaderPage'
import { useAppStore } from '../../src/renderer/stores/app-store'

const BOOK_ID = '88888888-8888-4888-8888-888888888888'

function createTxtContent(): BookContent {
  const text = Array.from({ length: 40 }, (_, i) => `第${i + 1}段 潮声在安静的海岸边一次次起伏。`).join('\n\n')
  const book: Book = {
    id: BOOK_ID,
    format: 'txt',
    title: '分页样书',
    originalFileName: 'paged.txt',
    originalPath: 'C:/books/paged.txt',
    sourceEncoding: 'utf-8',
    contentHash: 'b'.repeat(64),
    contentLength: text.length,
    importedAt: '2026-01-01T00:00:00.000Z',
    lastReadAt: null,
    progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
  }
  return { book, text }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useAppStore.setState({
    ...DEFAULT_READER_SETTINGS,
    page: 'library',
    selectedBookId: null,
    preloadedContent: null,
    launchTarget: null,
    books: [],
    loading: false,
    error: null,
  })
})

describe('分页视图与零页码持久化约束', () => {
  it('保留小数像素裁切边界，避免显示下一页的开头', () => {
    const frames: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(fn => frames.push(fn))
    const el = document.createElement('div')
    Object.defineProperties(el, { clientHeight: { value: 200 }, scrollHeight: { value: 400 } })
    const scrollRef = { current: el }
    const image = document.createElement('img')
    el.append(image)
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 181.25, 40, 40))
    const { result } = renderHook(() => useReflowPagination({
      enabled: true, bookKey: BOOK_ID, isEpub: true, scrollRef,
      typography: DEFAULT_READER_TYPOGRAPHY, contentVersion: 1,
    }))
    act(() => frames.shift()!(0))
    expect(result.current.bottomClipPx).toBe(18.75)
  })
  it('F20-06 重排中忽略旧滚动事件和过期帧，只发布最新尺寸的页表', () => {
    const frames: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(fn => frames.push(fn))
    const el = document.createElement('div')
    const scrollRef = { current: el }
    const onReflow = vi.fn()
    let height = 200
    Object.defineProperties(el, {
      clientHeight: { get: () => height },
      scrollHeight: { value: 1000 },
    })
    const { result, rerender } = renderHook((fontSize: number) => useReflowPagination({
      enabled: true, bookKey: BOOK_ID, isEpub: false, scrollRef, contentVersion: 1,
      typography: { ...DEFAULT_READER_TYPOGRAPHY, fontSize }, onReflow,
    }), { initialProps: 20 })
    act(() => frames.shift()!(0))
    expect(result.current.snapshot?.totalPages).toBe(5)
    rerender(24)
    height = 400
    rerender(28)
    expect(result.current.syncToScrollTop(200)).toBeNull()
    expect(result.current.turn(1)).toBe(false)
    act(() => frames.shift()!(10))
    expect(result.current.snapshot?.calculating).toBe(true)
    act(() => frames.shift()!(20))
    expect(onReflow).toHaveBeenCalledTimes(2)
    expect(result.current.snapshot).toMatchObject({
      generation: onReflow.mock.calls[1]![0], calculating: false, totalPages: 3,
    })
  })

  function setup() {
    const content = createTxtContent()
    const updateProgress = vi.fn(async (input: unknown) => ({
      ok: true as const,
      value: content.book,
      received: input,
    }))
    window.congRead = {
      readBook: vi.fn().mockResolvedValue({ ok: true, value: content }),
      listBooks: vi.fn().mockResolvedValue({ ok: true, value: [content.book] }),
      updateProgress,
      onFullscreenChanged: vi.fn().mockReturnValue(() => undefined),
      annotations: {
        list: vi.fn().mockResolvedValue({ ok: true, value: { items: [], nextCursor: null } }),
        listMarks: vi.fn().mockResolvedValue({ ok: true, value: { items: [], nextCursor: null } }),
      },
      stats: {
        activity: vi.fn().mockResolvedValue({ ok: true, value: true }),
      },
    } as unknown as CongReadApi

    useAppStore.setState({
      ...DEFAULT_READER_SETTINGS,
      readingMode: 'paged',
      page: 'reader',
      selectedBookId: BOOK_ID,
      books: [content.book],
      loading: false,
      error: null,
    })

    const ref = createRef<ReaderViewHandle>()
    render(<ReaderPage ref={ref} onOpenTheme={vi.fn()} />)
    return { ref, updateProgress }
  }

  it('F20-03 短末页补白、连续翻页和首尾边界通过同一个 Locator 句柄操作', async () => {
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(200)
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(450)
    const { ref } = setup()
    const next = await screen.findByRole('button', { name: '下一页' }) as HTMLButtonElement
    const prev = screen.getByRole('button', { name: '上一页' }) as HTMLButtonElement
    await waitFor(() => expect(next.disabled).toBe(false))
    const el = screen.getByTestId('reader-scroll')
    expect(prev.disabled).toBe(true)
    expect(ref.current!.previous()).toBe(false)
    fireEvent.click(next)
    expect(el.scrollTop).toBe(200)
    act(() => { expect(ref.current!.next()).toBe(true) })
    expect(el.scrollTop).toBe(400)
    expect(el.querySelector<HTMLElement>('[data-page-spacer]')?.style.height).toBe('150px')
    expect(next.disabled).toBe(true)
    expect(ref.current!.next()).toBe(false)
    expect(ref.current!.getCurrentLocator()).toMatchObject({ format: 'txt', offset: createTxtContent().text.length })
    fireEvent.click(prev)
    expect(el.scrollTop).toBe(200)
    act(() => { ref.current!.previous() })
    expect(el.scrollTop).toBe(0)
    expect(ref.current!.getCurrentLocator()).toMatchObject({ format: 'txt', offset: 0 })
  })

  it('F20-04 方向键、翻页键、空格、两侧点击和滚轮共用分页，保留焦点与选区', async () => {
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(200)
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(850)
    setup()
    const el = await screen.findByTestId('reader-scroll')
    await waitFor(() => expect((screen.getByRole('button', { name: '下一页' }) as HTMLButtonElement).disabled).toBe(false))
    for (const key of ['ArrowRight', 'ArrowDown', 'PageDown', ' ']) fireEvent.keyDown(el, { key })
    expect(el.scrollTop).toBe(800)
    for (const key of ['ArrowLeft', 'ArrowUp', 'PageUp', ' ']) fireEvent.keyDown(el, { key, shiftKey: key === ' ' })
    expect(el.scrollTop).toBe(0)
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 600, 200))
    fireEvent.click(el, { clientX: 650 })
    expect(el.scrollTop).toBe(200)
    fireEvent.click(el, { clientX: 400 })
    fireEvent.keyDown(el, { key: 'ArrowDown', isComposing: true })
    const input = document.createElement('input')
    el.append(input)
    fireEvent.keyDown(input, { key: 'PageDown' })
    fireEvent.click(input, { clientX: 650 })
    fireEvent.wheel(input, { deltaY: 100 })
    fireEvent.wheel(el, { deltaY: 100, ctrlKey: true })
    fireEvent.wheel(el, { deltaX: 100, deltaY: 1 })
    const selection = window.getSelection()!
    selection.selectAllChildren(screen.getByTestId('reader-page-footer'))
    fireEvent.click(el, { clientX: 650 })
    selection.removeAllRanges()
    expect(el.scrollTop).toBe(200)
    fireEvent.click(el, { clientX: 150 })
    expect(el.scrollTop).toBe(0)
    fireEvent.wheel(el, { deltaY: 100 })
    fireEvent.wheel(el, { deltaY: 10 })
    expect(el.scrollTop).toBe(200)
    fireEvent.wheel(el, { deltaY: -100 })
    expect(el.scrollTop).toBe(0)
  })

  it('分页模式展示动态页码且进度持久化不包含任何临时页码字段', async () => {
    const { updateProgress } = setup()
    const footer = await screen.findByTestId('reader-page-footer')
    expect(footer.textContent).toMatch(/第 \d+ \/ \d+ 页/)
    const scroll = screen.getByTestId('reader-scroll')
    expect(scroll.getAttribute('data-paged')).toBe('true')

    // 触发返回书架并保存进度，核对持久化载荷绝无 page / currentPage / totalPages 字段
    screen.getByRole('button', { name: /书架/ }).click()
    await waitFor(() => expect(updateProgress).toHaveBeenCalled())
    const payload = updateProgress.mock.calls[0]![0] as Record<string, unknown>
    expect(payload).not.toHaveProperty('page')
    expect(payload).not.toHaveProperty('currentPage')
    expect(payload).not.toHaveProperty('totalPages')
    expect(payload).toHaveProperty('bookId', BOOK_ID)
    expect(payload).toHaveProperty('anchorOffset', 0)
  })
})
