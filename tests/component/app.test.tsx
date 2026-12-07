import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { useAppStore } from '../../src/renderer/stores/app-store'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import type { Book } from '../../src/shared/models'
import { DEFAULT_FONT_SIZE, DEFAULT_THEME_MODE } from '../../src/shared/models'

const book: Book = {
  id: '11111111-1111-4111-8111-111111111111',
  title: '测试书',
  originalFileName: '测试书.txt',
  originalPath: 'C:\\测试书.txt',
  sourceEncoding: 'utf-8',
  contentHash: 'a'.repeat(64),
  contentLength: 12,
  importedAt: '2026-01-01T00:00:00.000Z',
  lastReadAt: null,
  progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
}

function mockApi(overrides: Partial<CongReadApi> = {}): CongReadApi {
  const unavailable = { ok: false as const, error: { code: 'INTERNAL_ERROR' as const, message: '未接入测试。' } }
  return {
    library: {
      list: vi.fn().mockResolvedValue(unavailable),
      importFiles: vi.fn().mockResolvedValue(unavailable),
    },
    reader: {
      open: vi.fn().mockResolvedValue(unavailable),
      updateProgress: vi.fn().mockResolvedValue(unavailable),
    },
    annotations: {
      list: vi.fn().mockResolvedValue(unavailable),
      create: vi.fn().mockResolvedValue(unavailable),
      deleteBookmark: vi.fn().mockResolvedValue(unavailable),
    },
    backup: {
      create: vi.fn().mockResolvedValue(unavailable),
      restore: vi.fn().mockResolvedValue(unavailable),
    },
    updates: {
      check: vi.fn().mockResolvedValue(unavailable),
    },
    tasks: {
      cancel: vi.fn().mockResolvedValue(unavailable),
      subscribe: vi.fn(() => () => undefined),
    },
    search: {
      query: vi.fn().mockResolvedValue(unavailable),
      status: vi.fn().mockResolvedValue(unavailable),
      queryCancellable: vi.fn().mockResolvedValue(unavailable),
      cancel: vi.fn().mockResolvedValue(unavailable),
    },
    chapters: {
      hide: vi.fn().mockResolvedValue(unavailable), hiddenStatus: vi.fn().mockResolvedValue(unavailable),
      hiddenPage: vi.fn().mockResolvedValue(unavailable), restore: vi.fn().mockResolvedValue(unavailable),
      status: vi.fn().mockResolvedValue(unavailable),
      page: vi.fn().mockResolvedValue(unavailable),
      locate: vi.fn().mockResolvedValue(unavailable),
    },
    listBooks: vi.fn().mockResolvedValue({ ok: true, value: [] }),
    chooseAndImportBook: vi.fn().mockResolvedValue({ ok: true, value: book }),
    readBook: vi.fn().mockResolvedValue({ ok: true, value: { book, text: '第一段\n\n第二段' } }),
    deleteBook: vi.fn().mockResolvedValue({ ok: true, value: true }),
    updateProgress: vi.fn().mockResolvedValue({ ok: true, value: book }),
    getSettings: vi.fn().mockResolvedValue({ ok: true, value: { fontSize: DEFAULT_FONT_SIZE, themeMode: DEFAULT_THEME_MODE } }),
    updateSettings: vi.fn<CongReadApi['updateSettings']>().mockImplementation(async (settings) => ({
      ok: true, value: { fontSize: DEFAULT_FONT_SIZE, themeMode: DEFAULT_THEME_MODE, ...settings },
    })),
    onBeforeClose: vi.fn(() => () => undefined),
    confirmClose: vi.fn(),
    ...overrides,
  }
}

describe('应用关键组件流程', () => {
  let systemTheme: EventTarget & { matches: boolean }

  beforeEach(() => {
    systemTheme = Object.assign(new EventTarget(), { matches: false })
    vi.stubGlobal('matchMedia', vi.fn(() => systemTheme))
    useAppStore.setState({
      page: 'library',
      books: [],
      selectedBookId: null,
      fontSize: DEFAULT_FONT_SIZE,
      themeMode: DEFAULT_THEME_MODE,
      loading: true,
      error: null,
    })
    vi.stubGlobal('confirm', vi.fn(() => true))
  })

  afterEach(() => vi.unstubAllGlobals())

  it('StrictMode 下跟随系统主题变化，显式主题和卸载移除系统监听', async () => {
    window.congRead = mockApi()
    systemTheme.matches = true
    const add = vi.spyOn(systemTheme, 'addEventListener')
    const remove = vi.spyOn(systemTheme, 'removeEventListener')
    const root = document.documentElement
    const { unmount } = render(<StrictMode><App /></StrictMode>)
    await screen.findByText('书架还是空的')
    expect(window.matchMedia).toHaveBeenCalledWith('(prefers-color-scheme: dark)')
    expect(root).toHaveAttribute('data-theme', 'dark')
    expect(add).toHaveBeenCalledTimes(2)
    expect(remove).toHaveBeenCalledExactlyOnceWith('change', add.mock.calls[0]![1])

    systemTheme.matches = false
    systemTheme.dispatchEvent(new Event('change'))
    expect(root).toHaveAttribute('data-theme', 'light')

    act(() => useAppStore.setState({ themeMode: 'sepia' }))
    expect(remove).toHaveBeenNthCalledWith(2, 'change', add.mock.calls[1]![1])
    systemTheme.matches = true
    systemTheme.dispatchEvent(new Event('change'))
    expect(root).toHaveAttribute('data-theme', 'sepia')

    act(() => useAppStore.setState({ themeMode: 'system' }))
    expect(root).toHaveAttribute('data-theme', 'dark')
    expect(add).toHaveBeenCalledTimes(3)
    unmount()
    expect(remove).toHaveBeenNthCalledWith(3, 'change', add.mock.calls[2]![1])
    systemTheme.dispatchEvent(new Event('change'))
    expect(root).not.toHaveAttribute('data-theme')
  })

  it('展示空书架并导入书籍', async () => {
    const api = mockApi()
    window.congRead = api
    const user = userEvent.setup()
    render(<App />)

    expect(await screen.findByText('书架还是空的')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '选择 TXT 文件' }))
    expect(await screen.findByRole('heading', { name: '测试书' })).toBeInTheDocument()
    expect(api.chooseAndImportBook).toHaveBeenCalledOnce()
  })

  it('读取已保存的主题，打开阅读器并独立保存字号', async () => {
    const api = mockApi({
      listBooks: vi.fn().mockResolvedValue({ ok: true, value: [book] }),
      getSettings: vi.fn().mockResolvedValue({ ok: true, value: { fontSize: DEFAULT_FONT_SIZE, themeMode: 'sepia' } }),
      updateSettings: vi.fn().mockResolvedValue({ ok: true, value: { fontSize: 22, themeMode: 'sepia' } }),
    })
    window.congRead = api
    const user = userEvent.setup()
    render(<App />)

    await user.click(await screen.findByRole('button', { name: '打开《测试书》' }))
    expect(await screen.findByRole('heading', { name: '测试书' })).toBeInTheDocument()
    expect(useAppStore.getState().themeMode).toBe('sepia')
    expect(document.documentElement).toHaveAttribute('data-theme', 'sepia')
    await user.click(screen.getByRole('button', { name: '增大字号' }))
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ fontSize: 22 }))
    expect(screen.getByText('22')).toBeInTheDocument()
    expect(useAppStore.getState().themeMode).toBe('sepia')
  })

  it('滚动时更新顶部进度，并在底部正好显示 100%', async () => {
    window.congRead = mockApi({ listBooks: vi.fn().mockResolvedValue({ ok: true, value: [book] }) })
    const user = userEvent.setup()
    render(<App />)

    await user.click(await screen.findByRole('button', { name: '打开《测试书》' }))
    const progress = await screen.findByRole('progressbar', { name: '阅读进度' })
    const reader = screen.getByTestId('reader-scroll')
    Object.defineProperties(reader, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 200 },
      scrollTop: { configurable: true, writable: true, value: 400 },
    })

    fireEvent.scroll(reader)
    await waitFor(() => expect(progress).toHaveAttribute('aria-valuenow', '50'))
    expect(screen.getByText('50%')).toBeInTheDocument()

    reader.scrollTop = 800
    fireEvent.scroll(reader)
    await waitFor(() => expect(progress).toHaveAttribute('aria-valuenow', '100'))
    expect(screen.getByText('100%')).toBeInTheDocument()
  })

  it('确认删除后刷新书架且不再显示该书', async () => {
    const api = mockApi({ listBooks: vi.fn().mockResolvedValue({ ok: true, value: [book] }) })
    window.congRead = api
    const user = userEvent.setup()
    render(<App />)

    await screen.findByRole('heading', { name: '测试书' })
    await user.click(screen.getByRole('button', { name: '删除《测试书》' }))
    await waitFor(() => expect(api.deleteBook).toHaveBeenCalledWith(book.id))
    expect(screen.queryByRole('heading', { name: '测试书' })).not.toBeInTheDocument()
  })

  it('以用户可理解的方式显示导入错误', async () => {
    window.congRead = mockApi({
      chooseAndImportBook: vi.fn().mockResolvedValue({
        ok: false,
        error: { code: 'DUPLICATE_BOOK', message: '这本书已经在书架中了。' },
      }),
    })
    const user = userEvent.setup()
    render(<App />)

    await user.click(await screen.findByRole('button', { name: '选择 TXT 文件' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('这本书已经在书架中了。')
  })
})
