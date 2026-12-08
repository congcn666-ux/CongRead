import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ReaderPage } from '../../src/renderer/pages/ReaderPage'
import { useAppStore } from '../../src/renderer/stores/app-store'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import type { Book } from '../../src/shared/models'
import { DEFAULT_READER_SETTINGS } from '../../src/shared/models'

afterEach(() => vi.restoreAllMocks())

it('调整字号后，已挂载的跨块命中仍按长段的实测高度连续排版', async () => {
  const text = '侧'.repeat(1498) + 'z🚀Q边界之后。\n尾章'
  const book: Book = {
    id: '11111111-1111-4111-8111-111111111111', title: '跨块排版', originalFileName: 'book.txt', originalPath: '',
    sourceEncoding: 'utf-8', contentHash: 'a'.repeat(64), contentLength: text.length,
    importedAt: '2026-10-11T00:00:00.000Z', lastReadAt: null,
    progress: { anchorOffset: 1498, percentage: 98, updatedAt: null },
  }
  // JSDOM does not lay out text. Provide box heights while using the real virtualizer,
  // including its cache, mounted rows, scroll range and recomputed transforms.
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains('reader-scroll')) return 292
    if (this.dataset.index === '0') return this.parentElement?.style.fontSize === '22px' ? 3500 : 2800
    return 42
  })
  useAppStore.setState({ selectedBookId: book.id, fontSize: 20, error: null, books: [book] })
  window.congRead = {
    readBook: vi.fn().mockResolvedValue({ ok: true, value: { book, text } }),
    updateProgress: vi.fn().mockResolvedValue({ ok: true, value: book }),
    updateSettings: vi.fn().mockResolvedValue({ ok: true, value: { ...DEFAULT_READER_SETTINGS, fontSize: 22 } }),
  } as unknown as CongReadApi
  render(<ReaderPage onOpenTheme={() => undefined} />)
  const continuation = await screen.findByText('🚀Q边界之后。')
  await waitFor(() => expect(continuation).toHaveStyle({ transform: 'translateY(2800px)' }))
  fireEvent.click(screen.getByRole('button', { name: '增大字号' }))
  await waitFor(() => expect(continuation).toHaveStyle({ transform: 'translateY(3500px)' }))
  expect(continuation).toBeInTheDocument()
  fireEvent.blur(window)
  expect(window.congRead.updateProgress).toHaveBeenLastCalledWith({ bookId: book.id, anchorOffset: 1498 })
})
