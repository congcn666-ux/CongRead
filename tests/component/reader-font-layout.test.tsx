import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ReaderPage } from '../../src/renderer/pages/ReaderPage'
import { useAppStore } from '../../src/renderer/stores/app-store'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import type { Book } from '../../src/shared/models'
import { DEFAULT_READER_SETTINGS } from '../../src/shared/models'

afterEach(() => vi.restoreAllMocks())

it('调整字号后，已挂载的跨块命中仍按长段的实测高度连续排版', async () => {
  const text = '侧'.repeat(1498) + 'z🚀Q边界之后。\n\n尾章'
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
    if (this.dataset.index === '0') return this.parentElement?.style.getPropertyValue('--reader-font-size') === '22px' ? 3500 : 2800
    return 42
  })
  useAppStore.setState({ ...DEFAULT_READER_SETTINGS, selectedBookId: book.id, error: null, books: [book] })
  window.congRead = {
    onFullscreenChanged: () => () => undefined,
    readBook: vi.fn().mockResolvedValue({ ok: true, value: { book, text } }),
    updateProgress: vi.fn().mockResolvedValue({ ok: true, value: book }),
    updateSettings: vi.fn().mockResolvedValue({ ok: true, value: { ...DEFAULT_READER_SETTINGS, fontSize: 22 } }),
  } as unknown as CongReadApi
  render(<ReaderPage onOpenTheme={() => undefined} />)
  const continuation = await screen.findByText('🚀Q边界之后。')
  await waitFor(() => expect(continuation).toHaveStyle({ transform: 'translateY(2800px)' }))
  const originalTextNode = continuation.firstChild
  const blocks = screen.getByTestId('reader-scroll').querySelectorAll('.text-block')
  expect(Array.from(blocks, (block) => block.hasAttribute('data-paragraph-end'))).toEqual([false, true, false, false])
  expect(Array.from(blocks, (block) => block.textContent).join('')).toBe(text)
  fireEvent.click(screen.getByRole('button', { name: '增大字号' }))
  await waitFor(() => expect(continuation).toHaveStyle({ transform: 'translateY(3500px)' }))
  expect(continuation).toBeInTheDocument()
  fireEvent.blur(window)
  expect(window.congRead.updateProgress).toHaveBeenLastCalledWith({ bookId: book.id, anchorOffset: 1498 })
  expect(continuation.firstChild).toBe(originalTextNode)
})

it('从仓储加载六个排版值、转义字体并且主题变更不重测正文', async () => {
  const text = '字'.repeat(1500) + '\n\n下一段'
  const book: Book = {
    id: '11111111-1111-4111-8111-111111111111', title: '排版映射', originalFileName: 'book.txt', originalPath: '',
    sourceEncoding: 'utf-8', contentHash: 'b'.repeat(64), contentLength: text.length,
    importedAt: '2026-10-11T00:00:00.000Z', lastReadAt: null,
    progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
  }
  const settings = {
    ...DEFAULT_READER_SETTINGS, fontFamily: '字体", Test\\Name\nNext', fontSize: 21,
    lineHeight: 2.2, paragraphSpacing: 0.75, contentWidth: 680, textAlign: 'justify',
  }
  const measure = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('reader-scroll') ? 300 : 44
  })
  window.congRead = {
    onFullscreenChanged: () => () => undefined,
    listBooks: vi.fn().mockResolvedValue({ ok: true, value: [book] }),
    getSettings: vi.fn().mockResolvedValue({ ok: true, value: settings }),
    readBook: vi.fn().mockResolvedValue({ ok: true, value: { book, text } }),
    updateProgress: vi.fn().mockResolvedValue({ ok: true, value: book }),
  } as unknown as CongReadApi
  await useAppStore.getState().initialize()
  useAppStore.getState().openBook(book.id)
  render(<ReaderPage onOpenTheme={() => undefined} />)

  const last = await screen.findByText('下一段')
  const content = last.parentElement!
  expect(content.style.getPropertyValue('--reader-font-family'))
    .toBe(String.raw`"字体\22 , Test\5c Name\a Next", var(--reader-default-font-family)`)
  expect(content.style.getPropertyValue('--reader-font-size')).toBe('21px')
  expect(content.style.getPropertyValue('--reader-line-height')).toBe('2.2')
  expect(content.style.getPropertyValue('--reader-paragraph-spacing')).toBe('0.75em')
  expect(content.style.getPropertyValue('--reader-content-width')).toBe('680px')
  expect(content.style.getPropertyValue('--reader-text-align')).toBe('justify')
  const rows = content.querySelectorAll('.text-block')
  expect(Array.from(rows, (row) => [row.hasAttribute('data-paragraph-end'), row.textContent])).toEqual([
    [false, '字'.repeat(1500)], [true, '\n'], [false, '\n'], [false, '下一段'],
  ])

  measure.mockClear()
  const initialStyle = content.getAttribute('style')
  act(() => useAppStore.setState({ themeMode: 'dark' }))
  expect(measure).not.toHaveBeenCalled()
  expect(content).toHaveAttribute('style', initialStyle)
})
