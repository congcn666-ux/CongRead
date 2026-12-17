// @vitest-environment node
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerIpcHandlers } from '../../src/main/ipc/register-ipc'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import type { BookImportService } from '../../src/main/services/book-import-service'
import { AppError } from '../../src/main/services/errors'
import type { EncodingPreview } from '../../src/shared/encoding'
import { IPC_CHANNELS, type CongReadApi } from '../../src/shared/ipc-contract'

const transport = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  expose: vi.fn(),
  invoke: vi.fn(),
  previewEncoding: vi.fn<BookImportService['previewEncoding']>(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) =>
      transport.handlers.set(channel, handler),
    removeHandler: (channel: string) => transport.handlers.delete(channel),
  },
  dialog: {},
  contextBridge: { exposeInMainWorld: transport.expose },
  ipcRenderer: { invoke: transport.invoke, on: vi.fn(), removeListener: vi.fn(), send: vi.fn() },
}))

vi.mock('../../src/main/services/book-import-service', () => ({
  BookImportService: class { previewEncoding = transport.previewEncoding },
}))

await import('../../src/preload/index')
const api = transport.expose.mock.calls[0]![1] as CongReadApi
const channel = IPC_CHANNELS.previewEncoding
const bookId = 'bb086832-ae4e-4a37-a454-ff9882fb057d'
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose()
  expect(transport.handlers.has(channel)).toBe(false)
  transport.invoke.mockReset()
  transport.previewEncoding.mockReset()
})

function setup() {
  const frame = { url: 'http://localhost:15231/reader' }
  const sender = { mainFrame: frame }
  const event = { sender, senderFrame: frame }
  const revoke = trustIpcWebContents(sender as never, {
    mainBundleDirectory: path.resolve('.vite/build'), rendererName: 'main_window', devServerUrl: frame.url,
  })
  cleanups.push(revoke, registerIpcHandlers('unused', { library: {} as never, settings: {} as never, close: vi.fn() }))
  transport.invoke.mockImplementation(async (name: string, ...args: unknown[]) => transport.handlers.get(name)!(event, ...args))
  return { handler: transport.handlers.get(channel)!, event, frame }
}

describe('编码预览 IPC', () => {
  it('透过 preload 返回候选编码预览和来源不可用状态', async () => {
    setup()
    const preview: EncodingPreview = { state: 'available', encoding: 'big5', text: '繁體字', truncated: true }
    transport.previewEncoding.mockResolvedValueOnce(preview).mockResolvedValueOnce({ state: 'missing' })

    await expect(api.previewEncoding(bookId, 'big5', 3)).resolves.toEqual({ ok: true, value: preview })
    await expect(api.previewEncoding(bookId, 'utf-8')).resolves.toEqual({ ok: true, value: { state: 'missing' } })
    expect(transport.previewEncoding.mock.calls).toEqual([[bookId, 'big5', 3], [bookId, 'utf-8', undefined]])
  })

  it('拒绝非受信窗口、子 frame 和外部页面的请求', () => {
    const { handler, event, frame } = setup()
    const otherWindow = { sender: { mainFrame: frame }, senderFrame: frame }
    const childFrame = { ...event, senderFrame: { ...frame } }
    for (const invalid of [otherWindow, childFrame]) {
      expect(() => handler(invalid, bookId, 'utf-8')).toThrow('Rejected untrusted IPC sender')
    }
    frame.url = 'https://example.invalid/'
    expect(() => handler(event, bookId, 'utf-8')).toThrow('Rejected untrusted IPC sender')
    expect(transport.previewEncoding).not.toHaveBeenCalled()
  })

  it('在调用服务前拒绝无效书籍 ID，并由服务校验编码和长度', async () => {
    const { handler, event } = setup()
    await expect(handler(event, '../private', 'utf-8')).resolves.toEqual({
      ok: false, error: { code: 'STORAGE_FAILED', message: '无法预览书籍编码，请稍后重试。' },
    })
    expect(transport.previewEncoding).not.toHaveBeenCalled()

    transport.previewEncoding.mockRejectedValueOnce(new AppError('INVALID_REQUEST', '编码预览参数无效。'))
    await expect(handler(event, bookId, 'unknown', 4097)).resolves.toEqual({
      ok: false, error: { code: 'INVALID_REQUEST', message: '编码预览参数无效。' },
    })
    expect(transport.previewEncoding).toHaveBeenCalledExactlyOnceWith(bookId, 'unknown', 4097)
  })
})
