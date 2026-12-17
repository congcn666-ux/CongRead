import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import { ReaderPage } from '../../src/renderer/pages/ReaderPage'
import { useAppStore } from '../../src/renderer/stores/app-store'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import { applyReaderSettingsUpdate, DEFAULT_READER_SETTINGS, type Book } from '../../src/shared/models'

const text = '第一段阅读正文。\n下一段使用现有正文进行排版预览。'
const book: Book = {
  id: '11111111-1111-4111-8111-111111111111', title: '排版测试', originalFileName: 'book.txt', originalPath: '',
  sourceEncoding: 'utf-8', contentHash: 'a'.repeat(64), contentLength: text.length,
  importedAt: '2026-10-11T00:00:00.000Z', lastReadAt: null,
  progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
}
const updateSettings = vi.fn<CongReadApi['updateSettings']>()

beforeEach(() => {
  useAppStore.setState({ ...DEFAULT_READER_SETTINGS, themeMode: 'sepia', selectedBookId: book.id, error: null, books: [book] })
  updateSettings.mockReset()
  updateSettings.mockImplementation(async (update) => ({
    ok: true, value: applyReaderSettingsUpdate({ ...DEFAULT_READER_SETTINGS, themeMode: 'dark' }, update),
  }))
  window.congRead = {
    onFullscreenChanged: () => () => undefined,
    readBook: vi.fn().mockResolvedValue({ ok: true, value: { book, text } }),
    updateProgress: vi.fn().mockResolvedValue({ ok: true, value: book }),
    updateSettings,
  } as unknown as CongReadApi
})

it.each([
  ['missing', '缺少原始文件'], ['invalid', '无法读取原始副本'], ['mismatch', '与书库正文不匹配'],
] as const)('编码来源 %s 时说明原因，迟到的预览不覆盖结果或更改排版', async (state, hint) => {
  const { user, panel } = await openTypography()
  const dialog = document.querySelector<HTMLDialogElement>('.encoding-dialog')!
  dialog.showModal = () => { dialog.open = true }
  type Response = Awaited<ReturnType<CongReadApi['previewEncoding']>>
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  window.congRead.previewEncoding = vi.fn().mockReturnValueOnce(pending)
    .mockResolvedValue({ ok: true, value: { state } })
  const font = panel.getByRole('textbox', { name: '字体' })
  await user.type(font, '宋体')
  await user.click(panel.getByRole('button', { name: '编码 · UTF-8' }))
  await user.selectOptions(within(dialog).getByLabelText('候选编码'), 'big5')
  expect(await within(dialog).findByRole('status')).toHaveTextContent(hint)
  finish({ ok: true, value: { state: 'available', encoding: 'utf-8', text, truncated: false } })
  await pending
  expect(within(dialog).getByRole('status')).toHaveTextContent(hint)
  expect(font).toHaveValue('宋体')
  expect(updateSettings).not.toHaveBeenCalled()
})

async function openTypography() {
  const user = userEvent.setup()
  render(<ReaderPage onOpenTheme={() => undefined} />)
  const trigger = await screen.findByRole('button', { name: '排版' })
  trigger.focus()
  await user.keyboard('{Enter}')
  const panel = screen.getByRole('region', { name: '正文排版' })
  const article = screen.getByTestId('reader-scroll').querySelector('article')!
  return { user, panel: within(panel), trigger, article }
}

async function chooseBig5() {
  const { user, panel } = await openTypography()
  const dialog = document.querySelector<HTMLDialogElement>('.encoding-dialog')!
  dialog.showModal = () => { dialog.open = true }
  dialog.close = () => { dialog.open = false; fireEvent(dialog, new Event('close')) }
  window.congRead.previewEncoding = vi.fn().mockImplementation(async (_id, encoding) => ({
    ok: true, value: { state: 'available', encoding, text, truncated: false },
  }))
  await user.click(panel.getByRole('button', { name: '编码 · UTF-8' }))
  await user.selectOptions(within(dialog).getByLabelText('候选编码'), 'big5')
  const apply = await within(dialog).findByRole('button', { name: '切换到 BIG5' })
  return { dialog, user, apply }
}

it('低置信定位说明影响，切换候选后旧确认失效，失败仍可预览', async () => {
  const { user, dialog, apply } = await chooseBig5()
  const change = vi.fn().mockResolvedValueOnce({ ok: true, value: { state: 'confirmation', revision: 'a'.repeat(64),
    impact: { found: 1, lowConfidence: 1, missing: 1, ambiguous: 1, progress: 'reset' } } })
    .mockResolvedValueOnce({ ok: false, error: { code: 'STORAGE_FAILED', message: '重建失败' } })
  window.congRead.switchEncoding = change
  await user.click(apply)
  const warning = await within(dialog).findByRole('alert')
  expect(warning).toHaveTextContent('1 处把握较低')
  expect(warning).toHaveTextContent('将从书首开始')
  expect(warning).toHaveTextContent('暂时不能跳转')
  await user.selectOptions(within(dialog).getByLabelText('候选编码'), 'gb18030')
  await user.click(await within(dialog).findByRole('button', { name: '切换到 GB18030' }))
  expect(change).toHaveBeenLastCalledWith(book.id, 'gb18030', undefined)
  expect(within(dialog).getByRole('alert')).toHaveTextContent('重建失败')
  expect(within(dialog).getByRole('region')).toHaveTextContent('第一段阅读正文')
})

it('重建中取消会等待主进程停止，期间不写旧阅读进度', async () => {
  const { user, dialog, apply } = await chooseBig5()
  let finish!: () => void
  window.congRead.switchEncoding = vi.fn(() => new Promise(resolve => {
    finish = () => resolve({ ok: false, error: { code: 'CANCELLED', message: '已取消' } })
  })) as CongReadApi['switchEncoding']
  window.congRead.cancelEncoding = vi.fn().mockResolvedValue({ ok: true })
  await user.click(apply)
  expect(within(dialog).getByLabelText('候选编码')).toBeDisabled()
  fireEvent(window, new Event('blur'))
  expect(window.congRead.updateProgress).not.toHaveBeenCalled()
  await user.click(within(dialog).getByRole('button', { name: '取消切换' }))
  expect(window.congRead.cancelEncoding).toHaveBeenCalledWith(book.id)
  expect(dialog.open).toBe(true)
  finish()
  await waitFor(() => expect(dialog.open).toBe(false))
  expect(window.congRead.readBook).toHaveBeenCalledTimes(1)
})

it('键盘打开并编辑全部六项，确认前预览正文，Escape 丢弃草稿并恢复焦点', async () => {
  const { user, panel, trigger, article } = await openTypography()
  const font = panel.getByRole('textbox', { name: '字体' })
  expect(font).toHaveFocus()
  await user.type(font, '思源宋体')
  await user.tab()
  const fontSize = panel.getByRole('spinbutton', { name: '字号' })
  expect(fontSize).toHaveFocus()
  await user.keyboard('{ArrowUp}')
  for (const [name, value] of [['字号', '24'], ['行高', '2.15'], ['段距', '0.75'], ['正文宽度', '680']]) {
    fireEvent.change(panel.getByRole('spinbutton', { name }), { target: { value } })
  }
  await user.selectOptions(panel.getByRole('combobox', { name: '对齐方式' }), 'justify')
  expect(updateSettings).not.toHaveBeenCalled()
  expect(article.style.getPropertyValue('--reader-font-family')).toMatch(/^"思源宋体",/)
  for (const [name, value] of [
    ['font-size', '24px'], ['line-height', '2.15'], ['paragraph-spacing', '0.75em'],
    ['content-width', '680px'], ['text-align', 'justify'],
  ]) {
    expect(article.style.getPropertyValue('--reader-' + name)).toBe(value)
  }
  await user.keyboard('{Escape}')
  expect(trigger).toHaveFocus()
  expect(screen.queryByRole('region', { name: '正文排版' })).not.toBeInTheDocument()
  expect(article.style.getPropertyValue('--reader-font-size')).toBe('20px')
  expect(article.style.getPropertyValue('--reader-font-family')).toBe('')
})

it('越界、空白和不合法的小数阻止提交，输入和其他字段的预览保留', async () => {
  const { user, panel, article } = await openTypography()
  const size = panel.getByRole('spinbutton', { name: '字号' })
  const spacing = panel.getByRole('spinbutton', { name: '段距' })
  fireEvent.change(spacing, { target: { value: '0' } })
  size.focus()
  for (const value of ['35', '20.5', '']) {
    fireEvent.change(size, { target: { value } })
    expect(size).toHaveAttribute('aria-invalid', 'true')
    expect(size).toHaveAccessibleDescription('请输入 14–34 px 整数')
    await user.keyboard('{Enter}')
    expect(size).toHaveFocus()
  }
  expect(updateSettings).not.toHaveBeenCalled()
  expect(article.style.getPropertyValue('--reader-font-size')).toBe('20px')
  expect(article.style.getPropertyValue('--reader-paragraph-spacing')).toBe('0em')
  fireEvent.change(size, { target: { value: '34' } })
  expect(size).not.toHaveAttribute('aria-invalid')
  expect(article.style.getPropertyValue('--reader-font-size')).toBe('34px')
})

it('保存失败后还原正文并保留待重试输入，恢复默认只保存排版字段', async () => {
  updateSettings.mockResolvedValueOnce({ ok: false, error: { code: 'STORAGE_FAILED', message: '阅读设置保存失败。' } })
  const { user, panel, trigger, article } = await openTypography()
  const lineHeight = panel.getByRole('spinbutton', { name: '行高' })
  fireEvent.change(lineHeight, { target: { value: '2.2' } })
  lineHeight.focus()
  await user.keyboard('{Enter}')
  expect(await panel.findByRole('alert')).toHaveTextContent('阅读设置保存失败。')
  expect(panel.getByRole('button', { name: '重试保存' })).toHaveFocus()
  expect(lineHeight).toHaveValue(2.2)
  expect(article.style.getPropertyValue('--reader-line-height')).toBe('1.8')
  await user.keyboard('{Enter}')
  await waitFor(() => expect(trigger).toHaveFocus())
  expect(article.style.getPropertyValue('--reader-line-height')).toBe('2.2')
  expect(useAppStore.getState().themeMode).toBe('sepia')

  await user.keyboard('{Enter}')
  const reopened = within(screen.getByRole('region', { name: '正文排版' }))
  await user.click(reopened.getByRole('button', { name: '恢复默认' }))
  expect(article.style.getPropertyValue('--reader-line-height')).toBe('1.8')
  expect(updateSettings).toHaveBeenCalledTimes(2)
  await user.click(reopened.getByRole('button', { name: '保存' }))
  await waitFor(() => expect(trigger).toHaveFocus())
  expect(updateSettings.mock.calls).toEqual([[{ lineHeight: 2.2 }], [{ lineHeight: 2.2 }], [{ lineHeight: 1.8 }]])
  expect(useAppStore.getState().themeMode).toBe('sepia')
})
