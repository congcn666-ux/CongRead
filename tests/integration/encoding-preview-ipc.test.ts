// @vitest-environment node
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RunEncodingSwitch } from '../../src/main/ipc/encoding-switch-handlers'
import { registerIpcHandlers } from '../../src/main/ipc/register-ipc'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import type { BookImportService } from '../../src/main/services/book-import-service'
import { AppError } from '../../src/main/services/errors'
import { ImportError } from '../../src/main/services/import/errors'
import type { EncodingPreview, EncodingSwitchResult } from '../../src/shared/encoding'
import { IPC_CHANNELS, type CongReadApi } from '../../src/shared/ipc-contract'

const transport = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  expose: vi.fn(),
  invoke: vi.fn(),
  previewEncoding: vi.fn<BookImportService['previewEncoding']>(),
  deleteBook: vi.fn<BookImportService['delete']>(),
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
  BookImportService: class {
    previewEncoding = transport.previewEncoding
    delete = transport.deleteBook
  },
}))

await import('../../src/preload/index')
const api = transport.expose.mock.calls[0]![1] as CongReadApi
const channel = IPC_CHANNELS.previewEncoding
const bookId = 'bb086832-ae4e-4a37-a454-ff9882fb057d'
const otherBookId = '6841ba42-98d2-451a-8cd4-ca3d10fc691e'
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  for (const channel of [IPC_CHANNELS.previewEncoding, IPC_CHANNELS.switchEncoding, IPC_CHANNELS.cancelEncoding]) {
    expect(transport.handlers.has(channel)).toBe(false)
  }
  transport.invoke.mockReset()
  transport.previewEncoding.mockReset()
  transport.deleteBook.mockReset()
})

function setup(runEncodingSwitch?: RunEncodingSwitch) {
  const frame = { url: 'http://localhost:15231/reader' }
  const sender = Object.assign(new EventEmitter(), { mainFrame: frame })
  const event = { sender, senderFrame: frame }
  const revoke = trustIpcWebContents(sender as never, {
    mainBundleDirectory: path.resolve('.vite/build'), rendererName: 'main_window', devServerUrl: frame.url,
  })
  const close = vi.fn()
  const updateProgress = vi.fn()
  const dispose = registerIpcHandlers('unused', { library: { updateProgress } as never, settings: {} as never, close },
    undefined, runEncodingSwitch)
  cleanups.push(revoke, dispose)
  transport.invoke.mockImplementation(async (name: string, ...args: unknown[]) => transport.handlers.get(name)!(event, ...args))
  return { handler: transport.handlers.get(channel)!, event, frame, sender, close, dispose, updateProgress }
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

describe('编码切换 IPC', () => {
  const revision = 'a1'.repeat(32)
  const confirmation: EncodingSwitchResult = {
    state: 'confirmation', revision, impact: { found: 0, ambiguous: 1, missing: 0, lowConfidence: 0, progress: 'reset' },
  }

  it('通过 preload 传递确认凭据并原样返回确认影响', async () => {
    const run = vi.fn<RunEncodingSwitch>().mockResolvedValue(confirmation)
    setup(run)

    await expect(api.switchEncoding(bookId, 'big5')).resolves.toEqual({ ok: true, value: confirmation })
    await expect(api.switchEncoding(bookId, 'big5', revision)).resolves.toEqual({ ok: true, value: confirmation })
    expect(run.mock.calls).toEqual([
      [bookId, 'big5', expect.any(AbortSignal), undefined],
      [bookId, 'big5', expect.any(AbortSignal), revision],
    ])
  })

  it('校验书籍 ID、候选编码、确认凭据和发送窗口', async () => {
    const run = vi.fn<RunEncodingSwitch>()
    const { event, frame } = setup(run)
    const switchHandler = transport.handlers.get(IPC_CHANNELS.switchEncoding)!
    const cancelHandler = transport.handlers.get(IPC_CHANNELS.cancelEncoding)!
    for (const args of [
      ['../private', 'utf-8'], ['-'.repeat(36), 'utf-8'], [bookId, 'unknown'],
      [bookId, 'utf-8', revision.toUpperCase()], [bookId, 'utf-8', revision + '\n'],
      [bookId, 'utf-8', revision.slice(1)], [bookId, 'utf-8', null],
    ]) {
      await expect(switchHandler(event, ...args)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    }
    await expect(cancelHandler(event, {})).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    for (const untrusted of [{ sender: { mainFrame: frame }, senderFrame: frame }, { ...event, senderFrame: { ...frame } }]) {
      expect(() => switchHandler(untrusted, bookId, 'utf-8')).toThrow('Rejected untrusted IPC sender')
      expect(() => cancelHandler(untrusted, bookId)).toThrow('Rejected untrusted IPC sender')
    }
    frame.url = 'https://example.invalid/'
    expect(() => switchHandler(event, bookId, 'utf-8')).toThrow('Rejected untrusted IPC sender')
    expect(() => cancelHandler(event, bookId)).toThrow('Rejected untrusted IPC sender')
    expect(run).not.toHaveBeenCalled()
  })

  it('拒绝同书并行切换与旧正文进度，取消后等候原任务结束才可重试', async () => {
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    const run = vi.fn<RunEncodingSwitch>().mockImplementationOnce(async (_id, _encoding, signal) => {
      await pending
      expect(signal.aborted).toBe(true)
      throw new ImportError('CANCELLED')
    }).mockResolvedValue(confirmation)
    const { updateProgress } = setup(run)
    updateProgress.mockResolvedValue({ id: otherBookId })
    const progress = { bookId, anchorOffset: 100 }
    const ongoing = api.switchEncoding(bookId, 'gb18030')
    try {
      await expect(api.updateProgress(progress)).resolves.toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
      expect(updateProgress).not.toHaveBeenCalled()
      await expect(api.updateProgress({ ...progress, bookId: otherBookId })).resolves.toMatchObject({ ok: true })
      await expect(api.switchEncoding(otherBookId, 'big5')).resolves.toMatchObject({ ok: true })
      await expect(api.cancelEncoding(otherBookId)).resolves.toEqual({ ok: true, value: undefined })
      expect(run.mock.calls[0]![2].aborted).toBe(false)
      await expect(api.cancelEncoding(bookId)).resolves.toEqual({ ok: true, value: undefined })
      await expect(api.switchEncoding(bookId, 'big5')).resolves.toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
      expect(run).toHaveBeenCalledTimes(2)
    } finally { finish() }
    await expect(ongoing).resolves.toEqual({ ok: false, error: { code: 'CANCELLED', message: '编码切换已取消。' } })
    await expect(api.switchEncoding(bookId, 'big5')).resolves.toMatchObject({ ok: true })
    await expect(api.updateProgress(progress)).resolves.toMatchObject({ ok: true })
  })

  it('释放时中止切换，在任务完成清理后关闭仓储', async () => {
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    const run = vi.fn<RunEncodingSwitch>().mockImplementation(async () => {
      await pending
      throw new ImportError('CANCELLED')
    })
    const { close, dispose, sender } = setup(run)
    const ongoing = api.switchEncoding(bookId, 'big5')
    const disposal = dispose()
    try {
      expect(transport.handlers.has(IPC_CHANNELS.switchEncoding)).toBe(false)
      expect(run.mock.calls[0]![2].aborted).toBe(true)
      expect(close).not.toHaveBeenCalled()
    } finally { finish() }
    await expect(ongoing).resolves.toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    await disposal
    expect(close).toHaveBeenCalledOnce()
    expect(sender.listenerCount('destroyed')).toBe(0)
    expect(sender.listenerCount('render-process-gone')).toBe(0)
  })

  it('同书的删除和编码切换互斥', async () => {
    let finishSwitch!: () => void
    const pendingSwitch = new Promise<void>((resolve) => { finishSwitch = resolve })
    const run = vi.fn<RunEncodingSwitch>().mockImplementation(async () => {
      await pendingSwitch
      return confirmation
    })
    setup(run)
    transport.deleteBook.mockResolvedValueOnce(true)
    const switching = api.switchEncoding(bookId, 'big5')
    try {
      await expect(api.deleteBook(bookId)).resolves.toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
      expect(transport.deleteBook).not.toHaveBeenCalled()
      await expect(api.deleteBook(otherBookId)).resolves.toEqual({ ok: true, value: true })
    } finally { finishSwitch() }
    await expect(switching).resolves.toMatchObject({ ok: true })

    let finishDeletion!: () => void
    const receipt = { bookId, deletedAt: '2026-12-18T00:00:00.000Z' }
    transport.deleteBook.mockReturnValueOnce(new Promise<typeof receipt>((resolve) => { finishDeletion = () => resolve(receipt) }))
    const deleting = api.deleteBook(bookId)
    try {
      await expect(api.switchEncoding(bookId, 'big5')).resolves.toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
      expect(run).toHaveBeenCalledTimes(1)
    } finally { finishDeletion() }
    await expect(deleting).resolves.toEqual({ ok: true, value: receipt })
  })

  it('窗口销毁时中止该窗口发起的切换', async () => {
    const run = vi.fn<RunEncodingSwitch>().mockImplementation(async (_id, _encoding, signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      throw new ImportError('CANCELLED')
    })
    const { sender } = setup(run)
    const ongoing = api.switchEncoding(bookId, 'big5')
    sender.emit('destroyed')
    await expect(ongoing).resolves.toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
  })

  it('JSON 回退模式保留预览，并说明编码切换不可用', async () => {
    setup()
    transport.previewEncoding.mockResolvedValue({ state: 'missing' })
    await expect(api.previewEncoding(bookId, 'big5')).resolves.toEqual({ ok: true, value: { state: 'missing' } })
    await expect(api.switchEncoding(bookId, 'big5')).resolves.toEqual({
      ok: false, error: { code: 'STORAGE_FAILED', message: '当前使用 JSON 回退存储，仅支持预览编码。' },
    })
  })

  it('将候选编码失败和未知异常转换为中文产品错误', async () => {
    const run = vi.fn<RunEncodingSwitch>()
      .mockRejectedValueOnce(new ImportError('DECODE_FAILED'))
      .mockRejectedValueOnce(new Error('private details'))
    setup(run)

    await expect(api.switchEncoding(bookId, 'big5')).resolves.toEqual({
      ok: false, error: { code: 'DECODE_FAILED', message: '该编码无法解码正文，请尝试其他编码。' },
    })
    await expect(api.switchEncoding(bookId, 'big5')).resolves.toEqual({
      ok: false, error: { code: 'STORAGE_FAILED', message: '无法切换编码，请稍后重试。' },
    })
  })
})
