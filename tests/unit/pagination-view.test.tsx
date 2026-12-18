import { cleanup, render, screen, waitFor } from '@testing-library/react'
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

describe('F20-02 分页视图与零页码持久化约束', () => {
  it('分页模式展示动态页码且进度持久化不包含任何临时页码字段', async () => {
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

    render(<ReaderPage onOpenTheme={vi.fn()} />)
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
