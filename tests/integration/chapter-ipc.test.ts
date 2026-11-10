// @vitest-environment node
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import { V1_IPC_CHANNELS } from '../../src/shared/ipc'
import type { ChapterLocation, ChapterPage, ChapterStatus } from '../../src/shared/chapters/contracts'
import { createTxtLocator } from '../../src/shared/locator'
import { registerChapterIpc } from '../../src/main/ipc/register-chapter-ipc'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import { ChapterNavigationError } from '../../src/main/services/chapters/navigation'
import { AppError } from '../../src/main/services/errors'

const transport = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, input: unknown) => Promise<unknown>>(),
  event: null as unknown, expose: vi.fn(), invoke: vi.fn(), failChannel: '',
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle(channel: string, handler: (event: unknown, input: unknown) => Promise<unknown>) {
      if (transport.failChannel === channel || transport.handlers.has(channel)) throw new Error('private registration failure')
      transport.handlers.set(channel, handler)
    },
    removeHandler(channel: string) { transport.handlers.delete(channel) },
  },
  contextBridge: { exposeInMainWorld: transport.expose },
  ipcRenderer: { invoke: transport.invoke, on: vi.fn(), send: vi.fn(), removeListener: vi.fn() },
}))
await import('../../src/preload/index')
const api = (transport.expose.mock.calls[0]![1] as CongReadApi).chapters
const channels = V1_IPC_CHANNELS.chapters
const bookId = 'chapter-book', revision = 'a'.repeat(64), contentHash = 'b'.repeat(64)
const statusRequest = { schemaVersion: 1 as const, bookId }
const pageRequest = { ...statusRequest, revision, cursor: null, pageSize: 1 }
const locateRequest = { ...statusRequest, revision, contentHash, locator: createTxtLocator(4, 10, { exact: '正文' }) }
const item = { id: 'chapter:' + 'c'.repeat(64), parentId: null, title: '第一章 开始', level: 0 as const,
  order: 0, start: createTxtLocator(2, 10), end: createTxtLocator(10, 10) }
const status: ChapterStatus = { ...statusRequest, facts: { state: 'ready', revision, contentHash, contentLength: 10, visibleCount: 1 }, task: null }
const page: ChapterPage = { ...statusRequest, revision, items: [item], nextCursor: null }
const location: ChapterLocation = { ...statusRequest, revision, chapter: item }
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  expect(transport.handlers.size).toBe(0)
  transport.failChannel = ''; transport.invoke.mockReset()
})
function setup() {
  const mainBundleDirectory = path.resolve('C:/congread/.vite/build')
  const frame = { url: pathToFileURL(path.join(mainBundleDirectory, '../renderer/main_window/index.html')).href }
  const contents = { mainFrame: frame }, event = { sender: contents, senderFrame: frame }
  const revoke = trustIpcWebContents(contents as never, { mainBundleDirectory, rendererName: 'main_window' })
  cleanups.push(revoke)
  const service = { hide: vi.fn(), hiddenStatus: vi.fn(), hiddenPage: vi.fn(), restore: vi.fn(), status: vi.fn(async () => structuredClone(status)), page: vi.fn(async () => structuredClone(page)),
    locate: vi.fn(async () => structuredClone(location)) }
  const dispose = registerChapterIpc(service); cleanups.push(dispose)
  transport.event = event
  transport.invoke.mockImplementation(async (channel, input) => {
    const handler = transport.handlers.get(channel)
    if (!handler) throw new Error('missing handler')
    return structuredClone(await handler(transport.event, structuredClone(input)))
  })
  return { service, event, frame, contents, revoke, dispose }
}

describe('只读章节 Main / Preload 安全边界', () => {
  it('仅注册七个固定白名单，只读状态和分页绑定原请求，定位引用在两侧被剥离', async () => {
    const { service, event } = setup()
    expect(Object.isFrozen(api)).toBe(true)
    expect([...transport.handlers.keys()]).toEqual([channels.status, channels.page, channels.locate,
      channels.hide, channels.hiddenStatus, channels.hiddenPage, channels.restore])
    await expect(api.status(statusRequest)).resolves.toEqual({ ok: true, value: status })
    await expect(api.page(pageRequest)).resolves.toEqual({ ok: true, value: page })
    await expect(api.locate(locateRequest)).resolves.toEqual({ ok: true, value: location })
    const normalized = { ...locateRequest, locator: createTxtLocator(4, 10) }
    expect(transport.invoke).toHaveBeenCalledWith(channels.locate, normalized)
    expect(service.locate).toHaveBeenLastCalledWith(normalized)
    await transport.handlers.get(channels.locate)!(event, locateRequest)
    expect(service.locate).toHaveBeenLastCalledWith(normalized)
    expect(service.status).toHaveBeenCalledWith(statusRequest)
    expect(service.page).toHaveBeenCalledWith(pageRequest)
  })

  it.each([
    ['status', { ...statusRequest, schemaVersion: 2 }], ['status', { ...statusRequest, bookId: '../private' }],
    ['status', { ...statusRequest, bookId: 'x'.repeat(129) }], ['status', { ...statusRequest, path: 'private' }],
    ['page', { ...pageRequest, pageSize: 129 }], ['page', { ...pageRequest, pageSize: 0 }],
    ['page', { ...pageRequest, pageSize: 1.5 }], ['page', { ...pageRequest, revision: 'bad' }],
    ['page', { ...pageRequest, cursor: revision + ':20000' }], ['page', { ...pageRequest, cursor: revision + ':01' }],
    ['locate', { ...locateRequest, contentHash: 'old' }],
    ['locate', { ...locateRequest, locator: { schemaVersion: 1, format: 'epub', cfi: 'x', spineIndex: 0 } }],
    ['locate', { ...locateRequest, locator: { ...locateRequest.locator, offset: -1 } }],
    ['locate', { ...locateRequest, locator: { ...locateRequest.locator, path: 'private' } }],
    ['locate', { ...locateRequest, locator: { ...locateRequest.locator, quote: { exact: 'x'.repeat(1001) } } }],
  ] as const)('%s 非法请求在两层拒绝，不进入服务', async (method, invalid) => {
    const { service, event } = setup()
    await expect(api[method](invalid as never)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(transport.invoke).not.toHaveBeenCalled()
    await expect(transport.handlers.get(channels[method])!(event, invalid)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(service[method]).not.toHaveBeenCalled()
  })

  it('抛错 getter 不泄漏请求异常，未注册窗口、子 frame 和外部页面不得读取目录', async () => {
    const { service, event, frame } = setup()
    const handler = transport.handlers.get(channels.status)!
    const poisoned = Object.defineProperty({}, 'bookId', { get() { throw new Error('private request') } })
    for (const result of [await api.status(poisoned as never), await handler(event, poisoned)]) {
      expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
      expect(JSON.stringify(result)).not.toContain('private')
    }
    for (const invalid of [{ sender: { mainFrame: frame }, senderFrame: frame }, { ...event, senderFrame: { url: frame.url } }]) {
      await expect(handler(invalid, statusRequest)).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    }
    frame.url = 'https://example.invalid/'
    await expect(handler(event, statusRequest)).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    expect(service.status).not.toHaveBeenCalled()
  })

  it.each(['navigation', 'revoke', 'dispose'] as const)('等待期间 %s 后成功和失败结果均不再交付', async (action) => {
    const { service, frame, revoke, dispose } = setup()
    let finish!: () => void
    service.status.mockImplementationOnce(() => new Promise<ChapterStatus>((resolve) => { finish = () => resolve(status) }))
    service.page.mockImplementationOnce(() => new Promise<ChapterPage>((_resolve, reject) => { finish = () => reject(new Error('private failure')) }))
    const success = api.status(statusRequest), resolveSuccess = finish
    const failure = api.page(pageRequest), rejectFailure = finish
    if (action === 'navigation') frame.url = 'https://example.invalid/'
    else if (action === 'revoke') revoke()
    else dispose()
    resolveSuccess(); rejectFailure()
    const code = action === 'dispose' ? 'CANCELLED' : 'PERMISSION_DENIED'
    await expect(success).resolves.toMatchObject({ ok: false, error: { code } })
    await expect(failure).resolves.toMatchObject({ ok: false, error: { code } })
  })

  it.each([
    [new ChapterNavigationError('CONFLICT'), 'CONFLICT'], [new ChapterNavigationError('UNSUPPORTED_FORMAT'), 'UNSUPPORTED_FORMAT'],
    [new AppError('BOOK_NOT_FOUND', 'private'), 'NOT_FOUND'], [new AppError('STORAGE_FAILED', 'private'), 'STORAGE_FAILED'],
    [new AppError('INVALID_REQUEST', 'private'), 'INVALID_REQUEST'], [new AppError('CANCELLED', 'private'), 'CANCELLED'],
    [new Error('private'), 'INTERNAL_ERROR'],
  ] as const)('异常映射为稳定 %s 错误且不泄漏内部消息', async (error, code) => {
    const { service } = setup()
    service.status.mockRejectedValueOnce(error)
    const result = await api.status(statusRequest)
    expect(result).toMatchObject({ ok: false, error: { code } })
    expect(JSON.stringify(result)).not.toContain('private')
  })

  it('Main 与 Preload 独立拒绝跨书、错代次、超页、未知字段和无效 Locator 响应', async () => {
    const { service } = setup()
    const malformed = [
      { ...page, bookId: 'other' }, { ...page, revision: 'd'.repeat(64) }, { ...page, items: [item, item] },
      { ...page, items: [{ ...item, title: '目录\n正文' }] }, { ...page, items: [{ ...item, level: 1 }] },
      { ...page, items: [{ ...item, start: { ...item.start, quote: { exact: 'private' } } }] },
      { ...page, items: [{ ...item, end: createTxtLocator(1, 10) }] }, { ...page, path: 'private' },
      { ...page, nextCursor: revision + ':1' },
    ]
    for (const value of malformed) {
      service.page.mockResolvedValueOnce(value as ChapterPage)
      await expect(api.page(pageRequest)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
      transport.invoke.mockResolvedValueOnce({ ok: true, value })
      await expect(api.page(pageRequest)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    }
    service.status.mockResolvedValueOnce({ ...status, bookId: 'other' })
    await expect(api.status(statusRequest)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    transport.invoke.mockResolvedValueOnce({ ok: true, value: { ...status, facts: { ...status.facts, visibleCount: 20001 } } })
    await expect(api.status(statusRequest)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    service.locate.mockResolvedValueOnce({ ...location, chapter: { ...item, start: createTxtLocator(5, 10) } })
    await expect(api.locate(locateRequest)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    transport.invoke.mockResolvedValueOnce({ ok: true, value: { ...location, revision: 'd'.repeat(64) } })
    await expect(api.locate(locateRequest)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
  })

  it('部分注册失败撤销已装 handler，注销幂等且允许重新注册', () => {
    const service = { hide: vi.fn(), hiddenStatus: vi.fn(), hiddenPage: vi.fn(), restore: vi.fn(), status: vi.fn(), page: vi.fn(), locate: vi.fn() }
    transport.failChannel = channels.page
    expect(() => registerChapterIpc(service)).toThrow('private registration failure')
    expect(transport.handlers.size).toBe(0)
    transport.failChannel = ''
    const dispose = registerChapterIpc(service)
    expect(() => registerChapterIpc(service)).toThrow('already registered')
    dispose(); dispose()
    cleanups.push(registerChapterIpc(service))
    expect(transport.handlers.size).toBe(7)
  })
})
