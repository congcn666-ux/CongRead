import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { useAppStore } from '../../src/renderer/stores/app-store'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import type { Book } from '../../src/shared/models'
import { DEFAULT_FONT_SIZE, DEFAULT_READER_SETTINGS } from '../../src/shared/models'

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
    stats: { activity: vi.fn().mockResolvedValue({ ok: true, value: true }),
      summary: vi.fn().mockResolvedValue(unavailable), clear: vi.fn().mockResolvedValue(unavailable) },
    library: {
      shelfPage: vi.fn().mockResolvedValue({ ok: true, value: { items: [], nextCursor: null } }),
      trashPage: vi.fn().mockResolvedValue({ ok: true, value: { items: [], nextCursor: null } }),
      restoreBook: vi.fn().mockImplementation(async (request) => ({ ok: true, value: request })),
      purgeBook: vi.fn().mockImplementation(async ({ bookId, deletedAt }) => ({ ok: true, value: { bookId, deletedAt } })),
      emptyTrash: vi.fn().mockResolvedValue(unavailable),
      emptyTrashStatus: vi.fn().mockResolvedValue(unavailable),
      tagPage: vi.fn().mockResolvedValue({ ok: true, value: { items: [], nextCursor: null } }),
      organize: vi.fn().mockResolvedValue(unavailable),
      saveTag: vi.fn().mockResolvedValue(unavailable),
      deleteTag: vi.fn().mockResolvedValue(unavailable),
      metadata: vi.fn().mockResolvedValue(unavailable),
      cover: vi.fn().mockResolvedValue(unavailable),
      list: vi.fn().mockResolvedValue(unavailable),
      importFiles: vi.fn().mockResolvedValue(unavailable),
    },
    reader: {
      open: vi.fn().mockResolvedValue(unavailable),
      updateProgress: vi.fn().mockResolvedValue(unavailable),
    },
    annotations: {
      exportBook: vi.fn().mockResolvedValue(unavailable),
      list: vi.fn().mockResolvedValue(unavailable),
      create: vi.fn().mockResolvedValue(unavailable),
      deleteBookmark: vi.fn().mockResolvedValue(unavailable),
      listMarks: vi.fn().mockResolvedValue(unavailable),
      update: vi.fn().mockResolvedValue(unavailable),
      deleteMark: vi.fn().mockResolvedValue(unavailable),
    },
    backup: {
      create: vi.fn().mockResolvedValue(unavailable),
      restore: vi.fn().mockResolvedValue(unavailable),
    },
    getBookPreferences: vi.fn().mockResolvedValue({ ok: true, value: null }),
    updateBookPreferences: vi.fn().mockResolvedValue({ ok: true, value: null }),
    updates: {
      check: vi.fn().mockResolvedValue(unavailable),
      prompt: vi.fn().mockResolvedValue({ ok: true, value: {
        revision: 0, consented: false, release: null,
        status: { phase: 'idle', receivedBytes: 0, totalBytes: null, error: null },
      } }),
      decide: vi.fn().mockResolvedValue(unavailable),
      settings: vi.fn().mockResolvedValue({ ok: true, value: { checkOnStartup: true } }),
      subscribe: vi.fn(() => () => undefined),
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
    onFileDrop: vi.fn(() => vi.fn()),
    onBatchProgress: vi.fn(() => vi.fn()),
    batchReport: vi.fn().mockResolvedValue({ ok: true, value: true }),
    cancelBatch: vi.fn().mockResolvedValue({ ok: true, value: true }),
    chooseAndImportBook: vi.fn().mockResolvedValue({ ok: true, value: book }),
    readBook: vi.fn().mockResolvedValue({ ok: true, value: { book, text: '第一段\n\n第二段' } }),
    previewEncoding: vi.fn(),
    switchEncoding: vi.fn(),
    cancelEncoding: vi.fn(),
    deleteBook: vi.fn().mockResolvedValue({ ok: true, value: true }),
    updateProgress: vi.fn().mockResolvedValue({ ok: true, value: book }),
    getSettings: vi.fn().mockResolvedValue({ ok: true, value: DEFAULT_READER_SETTINGS }),
    updateSettings: vi.fn<CongReadApi['updateSettings']>().mockImplementation(async (settings) => ({
      ok: true, value: { ...DEFAULT_READER_SETTINGS, ...settings },
    })),
    toggleFullscreen: vi.fn(),
    exitFullscreen: vi.fn(),
    onFullscreenChanged: vi.fn(() => () => undefined),
    onBeforeClose: vi.fn(() => () => undefined),
    onPowerStateChanged: vi.fn(() => () => undefined),
    confirmClose: vi.fn(),
    ...overrides,
  }
}

function mockModal(container: HTMLElement) {
  const dialog = container.querySelector<HTMLDialogElement>('#reader-theme-settings')!
  // JSDOM has no native dialog methods. The Electron test covers Escape and focus restoration.
  dialog.showModal = () => { dialog.open = true }
  dialog.close = () => { dialog.open = false }
}

describe('应用关键组件流程', () => {
  let systemTheme: EventTarget & { matches: boolean }

  beforeEach(() => {
    systemTheme = Object.assign(new EventTarget(), { matches: false })
    vi.stubGlobal('matchMedia', vi.fn(() => systemTheme))
    useAppStore.setState({
      ...DEFAULT_READER_SETTINGS,
      page: 'library',
      books: [],
      batch: null,
      selectedBookId: null,
      readerReturn: 'library',
      shelfFocusBookId: null,
      savingTheme: false,
      loading: true,
      error: null,
    })
    vi.stubGlobal('confirm', vi.fn(() => true))
  })

  it('先查询整个书架再分批显示，清除条件恢复最近阅读排序', async () => {
    const books = Array.from({ length: 40 }, (_, i) => ({ ...book, id: String(i), title: '卷' + (i + 1) }))
    const api = mockApi({ listBooks: vi.fn().mockResolvedValue({ ok: true, value: books }) })
    const rows = books.map((item, i) => ({
      ...item, author: null, percentage: i, status: i === 39 ? 'finished' as const : 'reading' as const,
      tagIds: [], lastReadAt: null,
    }))
    vi.mocked(api.library.shelfPage).mockResolvedValueOnce({ ok: true, value: { items: rows.slice(0, 20), nextCursor: 'next' } })
      .mockResolvedValue({ ok: true, value: { items: rows.slice(20), nextCursor: null } })
    window.congRead = api
    render(<App />)
    const sort = await screen.findByLabelText('排序依据')
    expect(screen.getAllByRole('article')).toHaveLength(36)
    fireEvent.click(screen.getByText('显示更多'))
    expect(screen.getAllByRole('article')).toHaveLength(40)
    fireEvent.change(sort, { target: { value: 'percentage' } })
    expect(screen.getAllByRole('article')[0]).toHaveTextContent('卷40')
    fireEvent.click(screen.getByText('降序'))
    expect(screen.getAllByRole('article')[0]).toHaveTextContent('卷1')
    fireEvent.click(screen.getByRole('button', { name: '已读' }))
    expect(screen.getAllByRole('article')).toHaveLength(1)
    expect(screen.getByRole('article')).toHaveTextContent('卷40')
    fireEvent.click(screen.getByText('清除条件'))
    expect(sort).toHaveValue('lastReadAt')
    expect(screen.getAllByRole('article')).toHaveLength(36)
  })

  it('批量选择在筛选切换后只保留当前结果', async () => {
    const books = [
      { ...book, id: 'finished', title: '已读样书' },
      { ...book, id: 'unread-a', title: '未读甲' },
      { ...book, id: 'unread-b', title: '未读乙' },
    ]
    const api = mockApi({ listBooks: vi.fn().mockResolvedValue({ ok: true, value: books }) })
    vi.mocked(api.library.shelfPage).mockResolvedValue({ ok: true, value: { items: [
      { ...books[0]!, author: null, percentage: 100, status: 'finished', tagIds: [], lastReadAt: null },
      { ...books[1]!, author: null, percentage: 0, status: 'unread', tagIds: [], lastReadAt: null },
      { ...books[2]!, author: null, percentage: 0, status: 'unread', tagIds: [], lastReadAt: null },
    ], nextCursor: null } })
    window.congRead = api
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '选择' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '选择《已读样书》' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '选择《未读甲》' }))
    expect(screen.getByRole('status', { name: '选择状态' })).toHaveTextContent('已选 2 本')
    fireEvent.click(screen.getByRole('button', { name: '已读' }))
    expect(screen.getByRole('status', { name: '选择状态' })).toHaveTextContent('已选 1 本')
    expect(screen.getByRole('checkbox', { name: '选择《已读样书》' })).toBeChecked()
    fireEvent.click(screen.getByText('清除条件'))
    expect(screen.getByRole('checkbox', { name: '选择《未读甲》' })).not.toBeChecked()
    expect(screen.getByRole('status', { name: '选择状态' })).toHaveTextContent('已选 1 本')
  })

  it('依次保存快捷字号，迟到结果只更新自己的字段且连续失败恢复已保存字号', async () => {
    type SaveResult = Awaited<ReturnType<CongReadApi['updateSettings']>>
    let resolveFirst!: (result: SaveResult) => void
    const updateSettings = vi.fn<CongReadApi['updateSettings']>()
      .mockReturnValueOnce(new Promise<SaveResult>((resolve) => { resolveFirst = resolve }))
      .mockResolvedValueOnce({ ok: false, error: { code: 'STORAGE_FAILED', message: '字号存储失败。' } })
    window.congRead = mockApi({ updateSettings })

    const first = useAppStore.getState().setFontSize(22)
    const second = useAppStore.getState().setFontSize(24)
    expect(useAppStore.getState().fontSize).toBe(24)
    await waitFor(() => expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ fontSize: 22 }))

    useAppStore.setState({ themeMode: 'sepia', fontFamily: '思源宋体', lineHeight: 2.1 })
    resolveFirst({ ok: false, error: { code: 'STORAGE_FAILED', message: '第一次写入失败。' } })
    await Promise.all([first, second])
    expect(updateSettings.mock.calls).toEqual([[{ fontSize: 22 }], [{ fontSize: 24 }]])
    expect(useAppStore.getState()).toMatchObject({
      fontSize: DEFAULT_FONT_SIZE, themeMode: 'sepia', fontFamily: '思源宋体', lineHeight: 2.1, error: '字号存储失败。',
    })
  })

  it('立即预览主题，只保存主题字段并协调并发，恢复默认后继续跟随系统', async () => {
    type SaveResult = Awaited<ReturnType<CongReadApi['updateSettings']>>
    let resolveSave!: (result: SaveResult) => void
    const pendingSave = new Promise<SaveResult>((resolve) => { resolveSave = resolve })
    const updateSettings = vi.fn<CongReadApi['updateSettings']>().mockReturnValueOnce(pendingSave)
      .mockResolvedValueOnce({ ok: true, value: { ...DEFAULT_READER_SETTINGS, fontSize: 32 } })
    window.congRead = mockApi({ updateSettings })
    const user = userEvent.setup()
    mockModal(render(<App />).container)
    await screen.findByText('书架还是空的')
    await user.click(screen.getByRole('button', { name: '主题' }))
    const guard = screen.getByRole('group', { name: '主题模式' })
    const system = screen.getByRole('radio', { name: '跟随系统' })
    const sepia = screen.getByRole('radio', { name: '护眼' })
    const dark = screen.getByRole('radio', { name: '深色' })
    const reset = screen.getByRole('button', { name: '恢复默认' })
    expect(system).toHaveFocus()
    expect(reset).toBeDisabled()

    await user.click(sepia)
    expect(sepia).toBeChecked()
    expect(document.documentElement).toHaveAttribute('data-theme', 'sepia')
    expect(guard).toHaveAttribute('aria-disabled', 'true')
    expect(reset).toBeDisabled()
    await user.click(dark)
    expect(sepia).toBeChecked()
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ themeMode: 'sepia' })

    systemTheme.matches = true
    systemTheme.dispatchEvent(new Event('change'))
    expect(document.documentElement).toHaveAttribute('data-theme', 'sepia')
    await act(async () => resolveSave({ ok: true, value: { ...DEFAULT_READER_SETTINGS, fontSize: 32, themeMode: 'sepia' } }))
    expect(useAppStore.getState().fontSize).toBe(DEFAULT_FONT_SIZE)
    expect(reset).toBeEnabled()

    await user.click(reset)
    expect(system).toBeChecked()
    expect(updateSettings).toHaveBeenNthCalledWith(2, { themeMode: 'system' })
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark')
    systemTheme.matches = false
    systemTheme.dispatchEvent(new Event('change'))
    expect(document.documentElement).toHaveAttribute('data-theme', 'light')
    expect(useAppStore.getState().fontSize).toBe(DEFAULT_FONT_SIZE)
  })

  it('保存失败时还原原主题，并在弹窗内重试直到保存成功', async () => {
    const updateSettings = vi.fn<CongReadApi['updateSettings']>()
      .mockResolvedValueOnce({ ok: false, error: { code: 'STORAGE_FAILED', message: '阅读设置保存失败。' } })
      .mockRejectedValueOnce(new Error('IPC disconnected'))
      .mockResolvedValueOnce({ ok: true, value: { ...DEFAULT_READER_SETTINGS, themeMode: 'dark' } })
    window.congRead = mockApi({ updateSettings })
    const user = userEvent.setup()
    mockModal(render(<App />).container)
    await screen.findByText('书架还是空的')
    await user.click(screen.getByRole('button', { name: '主题' }))
    await user.click(screen.getByRole('radio', { name: '深色' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('阅读设置保存失败。')
    expect(screen.getByRole('radio', { name: '跟随系统' })).toBeChecked()
    expect(document.documentElement).toHaveAttribute('data-theme', 'light')
    systemTheme.matches = true
    systemTheme.dispatchEvent(new Event('change'))
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark')

    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('主题保存失败，请重试。')
    expect(screen.getByRole('radio', { name: '跟随系统' })).toBeChecked()

    await user.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(screen.getByRole('radio', { name: '深色' })).toBeChecked()
    expect(updateSettings.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ themeMode: 'dark' }]))
    await user.click(screen.getByRole('button', { name: '关闭' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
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
    await user.click(screen.getByRole('button', { name: '选择电子书' }))
    expect(await screen.findByRole('heading', { name: '测试书' })).toBeInTheDocument()
    expect(api.chooseAndImportBook).toHaveBeenCalledOnce()
  })

  it('书架拖入提示跨子元素保持稳定，离开、放下和无效类型分别处理', async () => {
    window.congRead = mockApi()
    render(<App />)
    const button = await screen.findByRole('button', { name: '选择电子书' })
    const shelf = screen.getByRole('main')
    const dataTransfer = { types: ['Files'], dropEffect: '' }
    fireEvent.dragEnter(shelf, { dataTransfer })
    fireEvent.dragEnter(button, { dataTransfer })
    fireEvent.dragLeave(shelf)
    expect(screen.getByText('松开以导入电子书或文件夹')).toBeVisible()
    expect(dataTransfer.dropEffect).toBe('copy')
    fireEvent.dragLeave(button)
    expect(screen.queryByText('松开以导入电子书或文件夹')).toBeNull()
    dataTransfer.types = ['text/uri-list']
    expect(fireEvent.dragOver(shelf, { dataTransfer })).toBe(false)
    expect(dataTransfer.dropEffect).toBe('none')
    expect(screen.getByText('请拖入本地文件或文件夹')).toBeVisible()
    expect(fireEvent.drop(shelf, { dataTransfer })).toBe(false)
    expect(screen.queryByText('请拖入本地文件或文件夹')).toBeNull()
    expect(window.congRead.chooseAndImportBook).not.toHaveBeenCalled()
  })

  it('空放下提示本地文件，连续放下在任务结束前只发起一次请求', async () => {
    let drop!: (count: number) => void
    let finish!: () => void
    const choose = vi.fn<CongReadApi['chooseAndImportBook']>(() => new Promise(resolve => {
      finish = () => resolve({ ok: true, value: null })
    }))
    window.congRead = mockApi({
      onFileDrop: listener => { drop = listener; return vi.fn() },
      chooseAndImportBook: choose,
    })
    render(<App />)
    await screen.findByText('书架还是空的')
    act(() => drop(0))
    expect(screen.getByRole('alert')).toHaveTextContent('未收到本地文件')
    expect(choose).not.toHaveBeenCalled()
    act(() => { drop(1); drop(1) })
    expect(choose).toHaveBeenCalledTimes(1)
    expect(choose).toHaveBeenCalledWith('drop')
    await act(async () => finish())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('扫描期间可取消，结算后移除监听并保留逐项结果', async () => {
    let notify!: Parameters<CongReadApi['onBatchProgress']>[0]
    let finish!: () => void
    const off = vi.fn()
    const api = mockApi({
      onBatchProgress: listener => { notify = listener; return off },
      chooseAndImportBook: () => new Promise(resolve => { finish = () => resolve({ ok: true, value: [{ batchId: 'batch', name: '甲.txt', ok: false, error: { code: 'CANCELLED', message: '已取消' } }] }) }),
    })
    window.congRead = api
    render(<App />)
    await screen.findByText('书架还是空的')
    fireEvent.click(screen.getByRole('button', { name: '导入文件夹' }))
    act(() => notify({ id: 'batch', total: null }))
    expect(screen.getByRole('progressbar')).not.toHaveAttribute('value')
    fireEvent.click(screen.getByRole('button', { name: '取消导入' }))
    expect(api.cancelBatch).toHaveBeenCalledWith('batch')
    expect(screen.getByRole('button', { name: '正在取消…' })).toBeDisabled()
    expect(screen.getByText('正在取消导入…')).toHaveAttribute('role', 'status')
    act(() => notify({ id: 'batch', total: 1, item: { index: 0, name: '甲.txt', code: 'CANCELLED' } }))
    expect(screen.getByRole('progressbar')).toHaveAttribute('value', '1')
    await act(async () => finish())
    expect(off).toHaveBeenCalledOnce()
    expect(screen.getByText('已取消')).toBeVisible()
    expect(screen.getByText('已取消导入 · 1 / 1')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '复制错误码' }))
    expect(await screen.findByText('已复制错误码')).toBeVisible()
    expect(api.batchReport).toHaveBeenCalledWith('batch', 'copy')
    fireEvent.click(screen.getByRole('button', { name: '关闭结果' }))
    expect(screen.queryByRole('region', { name: '批量导入' })).toBeNull()
  })

  it('多选保留所有成功项目，重复和失败不产生额外书卡', async () => {
    const second = { ...book, id: '22222222-2222-4222-8222-222222222222', title: '第二册' }
    let notify!: Parameters<CongReadApi['onBatchProgress']>[0]
    window.congRead = mockApi({ onBatchProgress: listener => { notify = listener; return vi.fn() },
      chooseAndImportBook: async () => {
        ;[null, 'DUPLICATE_BOOK', 'EMPTY_FILE'].forEach((code, index) =>
          notify({ id: 'batch', total: 4, item: { index, code, name: index + '.txt' } }))
        return { ok: true, value: [
          { batchId: 'batch', name: '0.txt', ok: true, value: book },
          { batchId: 'batch', name: '1.txt', ok: false, error: { code: 'DUPLICATE_BOOK', message: '重复' } },
          { batchId: 'batch', name: '2.txt', ok: false, error: { code: 'EMPTY_FILE', message: '空文件' } },
          { batchId: 'batch', name: '末项.txt', ok: true, value: second },
        ] }
      },
    })
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '选择电子书' }))
    expect(await screen.findByText('已导入 2 本，重复 1 本，失败 1 本，取消 0 本。')).toBeVisible()
    expect(screen.getAllByRole('article')).toHaveLength(2)
    expect(screen.getByText('末项.txt')).toBeVisible()
    expect(screen.getByText('文件为空，请选择有正文的文件')).toBeVisible()
    expect(screen.getByText('第二册')).toBeVisible()
  })

  it('读取已保存的主题，打开阅读器并独立保存字号', async () => {
    const api = mockApi({
      listBooks: vi.fn().mockResolvedValue({ ok: true, value: [book] }),
      getSettings: vi.fn().mockResolvedValue({ ok: true, value: { ...DEFAULT_READER_SETTINGS, themeMode: 'sepia' } }),
      updateSettings: vi.fn().mockResolvedValue({ ok: true, value: { ...DEFAULT_READER_SETTINGS, fontSize: 22, themeMode: 'sepia' } }),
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
    expect(screen.queryByRole('button', { name: '撤销删除' })).not.toBeInTheDocument()
  })

  it('撤销使用删除事务返回的时间戳并刷新书架', async () => {
    const request = { bookId: book.id, deletedAt: '2026-12-18T00:00:00.000Z' }
    const api = mockApi({ listBooks: vi.fn().mockResolvedValue({ ok: true, value: [book] }),
      deleteBook: vi.fn().mockResolvedValue({ ok: true, value: request }) })
    window.congRead = api
    const user = userEvent.setup()
    render(<App />)
    await user.click(await screen.findByRole('button', { name: '删除《测试书》' }))
    expect(await screen.findByRole('button', { name: '撤销删除' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(api.library.restoreBook).toHaveBeenCalledExactlyOnceWith(request)
    expect(await screen.findByRole('heading', { name: book.title })).toBeVisible()
    expect(api.library.trashPage).not.toHaveBeenCalled()
  })

  it('撤销过期后不会自动恢复，仍可打开回收站', async () => {
    const api = mockApi({ listBooks: vi.fn().mockResolvedValue({ ok: true, value: [book] }),
      deleteBook: vi.fn().mockResolvedValue({ ok: true, value: { bookId: book.id, deletedAt: book.importedAt } }) })
    window.congRead = api
    render(<App />)
    const remove = await screen.findByRole('button', { name: '删除《测试书》' })
    vi.useFakeTimers()
    try {
      await act(async () => { fireEvent.click(remove) })
      expect(screen.getByRole('button', { name: '撤销删除' })).toBeVisible()
      act(() => vi.advanceTimersByTime(10_000))
      expect(screen.queryByRole('button', { name: '撤销删除' })).not.toBeInTheDocument()
      expect(api.library.restoreBook).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: '回收站' })).toHaveFocus()
    } finally { vi.useRealTimers() }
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

    await user.click(await screen.findByRole('button', { name: '选择电子书' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('这本书已经在书架中了。')
  })

  it('导入后焦点落到新书，打开阅读后焦点在正文，返回书架后回到该书', async () => {
    const api = mockApi()
    window.congRead = api
    const user = userEvent.setup()
    render(<App />)

    await user.click(await screen.findByRole('button', { name: '选择电子书' }))
    const open = await screen.findByRole('button', { name: '打开《测试书》' })
    await waitFor(() => expect(open).toHaveFocus())
    vi.mocked(api.listBooks).mockResolvedValue({ ok: true, value: [book] })

    await user.keyboard('{Enter}')
    const reader = await screen.findByTestId('reader-scroll')
    await waitFor(() => expect(reader).toHaveFocus())

    await user.click(screen.getByRole('button', { name: /书架/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: '打开《测试书》' })).toHaveFocus())
    expect(document.querySelector('.library-shell')).not.toHaveAttribute('hidden')
  })

  it('书架保活容器铺满内容区，避免窄窗被后台任务栏挡住开书', () => {
    const css = readFileSync(path.resolve('src/renderer/styles/app.css'), 'utf8')
    expect(css).toMatch(/\.library-shell\s*\{[^}]*height:\s*100%/)
    expect(css).toMatch(/\.library-page\s*\{[^}]*height:\s*100%/)
    expect(css).toMatch(/@media \(max-width:\s*820px\)[\s\S]*\.task-status-list\s*\{\s*grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(180px,\s*1fr\)\)/)
    expect(css).toMatch(/\.book-card\s*\{[^}]*scroll-margin-block:\s*var\(--space-8\)/)
  })

  it('键盘焦点进入书籍卡片时把整张卡片滚进书架视口', async () => {
    const scroll = vi.fn()
    HTMLElement.prototype.scrollIntoView = scroll
    window.congRead = mockApi({ listBooks: vi.fn().mockResolvedValue({ ok: true, value: [book] }) })
    render(<App />)
    const open = await screen.findByRole('button', { name: '打开《测试书》' })
    open.focus()
    expect(open).toHaveFocus()
    expect(scroll).toHaveBeenCalled()
    expect(scroll.mock.instances.at(-1)).toBe(open.closest('.book-card'))
  })

  it('书架删除控件标明删除，避免被看成更多菜单', async () => {
    window.congRead = mockApi({ listBooks: vi.fn().mockResolvedValue({ ok: true, value: [book] }) })
    render(<App />)
    const remove = await screen.findByRole('button', { name: '删除《测试书》' })
    expect(remove).toHaveTextContent('删除')
    expect(remove).not.toHaveTextContent('⋯')
  })
})
