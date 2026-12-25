import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_READER_SETTINGS, type ReaderSettings } from '../../src/shared/models'
import { App } from '../../src/renderer/App'
import { useAppStore } from '../../src/renderer/stores/app-store'

function setupDialogPolyfill() {
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    })
  }
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal() { this.open = true }
  }
  if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function close() { this.open = false }
  }
}

function createApi(initialSettings: ReaderSettings = DEFAULT_READER_SETTINGS) {
  let current = { ...initialSettings }
  return {
    listBooks: vi.fn().mockResolvedValue({ ok: true, value: [] }),
    getSettings: vi.fn().mockImplementation(async () => ({ ok: true as const, value: current })),
    updateSettings: vi.fn().mockImplementation(async (patch: Partial<ReaderSettings>) => {
      current = { ...current, ...patch }
      return { ok: true as const, value: current }
    }),
    onBeforeClose: vi.fn().mockReturnValue(() => {}),
    confirmClose: vi.fn(),
    onFileDrop: vi.fn().mockReturnValue(() => {}),
    onBatchProgress: vi.fn().mockReturnValue(() => {}),
    tasks: {
      subscribe: vi.fn().mockReturnValue(() => {}),
      cancel: vi.fn().mockResolvedValue({ ok: true, value: { accepted: true } }),
    },
    updates: {
      subscribe: vi.fn().mockReturnValue(() => {}),
      prompt: vi.fn().mockResolvedValue({ ok: true, value: { revision: 1, release: null, consented: false, status: { phase: 'idle' } } }),
      settings: vi.fn().mockResolvedValue({ ok: true, value: { checkOnStartup: true } }),
      check: vi.fn().mockResolvedValue({ ok: true, value: { state: 'disabled' } }),
      decide: vi.fn(),
    },
    library: {
      shelfPage: vi.fn().mockResolvedValue({ ok: true, value: { items: [], nextCursor: null } }),
      tagPage: vi.fn().mockResolvedValue({ ok: true, value: { items: [], nextCursor: null } }),
    },
  }
}

describe('中英文语言自动判断与设置自由切换', () => {
  beforeEach(() => {
    setupDialogPolyfill()
    useAppStore.setState({
      page: 'library',
      books: [],
      selectedBookId: null,
      ...DEFAULT_READER_SETTINGS,
      savingTheme: false,
      savingReadingMode: false,
      savingLanguage: false,
      loading: false,
      error: null,
      batch: null,
    })
  })

  it('系统语言为 en-US 且未手动覆盖时自动显示英文界面', async () => {
    document.documentElement.dataset.systemLocale = 'en-US'
    const api = createApi()
    ;(window as unknown as { congRead: unknown }).congRead = api

    render(<App />)

    expect(await screen.findByRole('heading', { name: 'Your library is empty' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Choose Ebooks' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Language' })).toBeInTheDocument()
    expect(document.documentElement.lang).toBe('en')
  })

  it('在设置弹窗中可自由切换中英文，保存失败时支持重试，并可恢复跟随系统', async () => {
    document.documentElement.dataset.systemLocale = 'zh-CN'
    const api = createApi()
    ;(window as unknown as { congRead: unknown }).congRead = api

    render(<App />)

    expect(await screen.findByRole('heading', { name: '书架还是空的' })).toBeInTheDocument()
    expect(document.documentElement.lang).toBe('zh-CN')

    fireEvent.click(screen.getByRole('button', { name: '语言' }))
    const dialog = screen.getByRole('dialog', { name: '界面语言' })
    expect(within(dialog).getByText('当前系统：简体中文')).toBeInTheDocument()

    // 模拟一次保存失败并验证回滚与重试
    api.updateSettings.mockResolvedValueOnce({ ok: false, error: { code: 'STORAGE_FAILED', message: '阅读设置无效。' } })
    fireEvent.click(within(dialog).getByRole('radio', { name: /English/ }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('阅读设置无效。')
    expect(document.documentElement.lang).toBe('zh-CN')

    fireEvent.click(within(dialog).getByRole('button', { name: '重试' }))
    await waitFor(() => expect(document.documentElement.lang).toBe('en'))
    expect(screen.getByRole('heading', { name: 'Your library is empty' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Choose Ebooks' })).toBeInTheDocument()

    // 恢复跟随系统（zh-CN）
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reset' }))
    await waitFor(() => expect(document.documentElement.lang).toBe('zh-CN'))
    expect(screen.getByRole('heading', { name: '书架还是空的' })).toBeInTheDocument()
  })

  it('从阅读主题弹窗的快捷入口也可直达界面语言弹窗', async () => {
    document.documentElement.dataset.systemLocale = 'zh-CN'
    const api = createApi()
    ;(window as unknown as { congRead: unknown }).congRead = api

    render(<App />)
    await screen.findByRole('heading', { name: '书架还是空的' })

    fireEvent.click(screen.getByRole('button', { name: '主题' }))
    const themeDialog = screen.getByRole('dialog', { name: '阅读主题' })
    fireEvent.click(within(themeDialog).getByRole('button', { name: '界面语言' }))

    const langDialog = screen.getByRole('dialog', { name: '界面语言' })
    expect(langDialog).toHaveAttribute('open')
  })
})
