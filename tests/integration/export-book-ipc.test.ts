// @vitest-environment node
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'
import { exportBookHandler } from '../../src/main/ipc/export-book'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'

const show = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: () => 'owner' }, dialog: { showSaveDialog: show } }))
afterEach(() => show.mockReset())
const request = { bookId: '11111111-1111-4111-8111-111111111111', format: 'md' }
const destination = path.resolve('private', '摘录.MD')
function setup() {
  const frame = { url: 'http://localhost:1234/reader' }
  const event = { senderFrame: frame, sender: { mainFrame: frame } } as unknown as IpcMainInvokeEvent
  const revoke = trustIpcWebContents(event.sender, { mainBundleDirectory: path.resolve('.vite/build'),
    rendererName: 'main_window', devServerUrl: frame.url })
  const read = vi.fn(() => ({ title: '../测试:书名?*', author: null, entries: [] }))
  const write = vi.fn(async (_path: string, _text: string, check: () => void) => check())
  const handler = exportBookHandler(read, write, () => false)
  return { invoke: (input: unknown = request) => handler(event, input), revoke, write, read }
}

it.each(['md', 'txt'])('只使用 Main 选定的 %s 文件，UI 不接收路径和书籍内容', async format => {
  const { invoke, write } = setup()
  const filePath = format === 'md' ? destination : destination.replace('.MD', '.txt')
  show.mockResolvedValue({ canceled: false, filePath })
  expect(await invoke({ ...request, format })).toEqual({ ok: true, value: { state: 'saved' } })
  expect(show).toHaveBeenCalledWith('owner', expect.objectContaining({
    filters: [{ name: expect.any(String), extensions: [format] }],
  }))
  expect(show.mock.calls[0][1].defaultPath).not.toMatch(/[\\/:*?]/)
  expect(write).toHaveBeenCalledWith(filePath, expect.stringMatching(format === 'md' ? /^# / : /^书名/), expect.any(Function))
})

it('取消、相对路径、流名称、格式错配以及伪造目标均不写入', async () => {
  const { invoke, write, read } = setup()
  expect(await invoke({ ...request, path: destination })).toMatchObject({ ok: false })
  expect(read).not.toHaveBeenCalled()
  expect(show).not.toHaveBeenCalled()
  show.mockResolvedValueOnce({ canceled: true, filePath: destination })
  expect(await invoke()).toEqual({ ok: true, value: { state: 'cancelled' } })
  for (const filePath of ['relative.md', destination + ':other.md', destination + '.txt', destination + '.exe']) {
    show.mockResolvedValueOnce({ canceled: false, filePath })
    expect(await invoke()).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
  }
  expect(write).not.toHaveBeenCalled()
})

it('不并发打开对话框，窗口失去信任后取消写入，原生错误不泄露路径', async () => {
  const { invoke, write, revoke } = setup()
  show.mockRejectedValueOnce(new Error(destination))
  const failed = await invoke()
  expect(failed).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
  expect(JSON.stringify(failed)).not.toContain('private')
  show.mockResolvedValue({ canceled: false, filePath: destination })
  const pending = invoke()
  expect(await invoke()).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
  expect(await pending).toEqual({ ok: true, value: { state: 'saved' } })
  const revoked = invoke()
  revoke()
  expect(await revoked).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
  expect(await invoke()).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
  expect(write).toHaveBeenCalledTimes(1)
})
