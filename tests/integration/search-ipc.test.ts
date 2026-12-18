// @vitest-environment node
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import { V1_IPC_CHANNELS } from '../../src/shared/ipc'
import { isSearchPage, parseSearchQuery, type SearchPage, type SearchIndexStatus } from '../../src/shared/search'
import { validateV1IpcRequest, validateV1IpcResponse, MAX_SEARCH_RESPONSE_BYTES } from '../../src/shared/validation'
import { registerSearchIpc } from '../../src/main/ipc/register-search-ipc'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import { AppError } from '../../src/main/services/errors'

const transport = vi.hoisted(() => {
  const handlers = new Map<string, (event: unknown, input: unknown) => Promise<unknown>>()
  return { handlers, event: null as unknown, expose: vi.fn(), invoke: vi.fn(), failChannel: '' }
})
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
const api = transport.expose.mock.calls[0]![1] as CongReadApi
const bookId = '11111111-1111-4111-8111-111111111111'
const otherId = '22222222-2222-4222-8222-222222222222'
const request = { schemaVersion: 1 as const, scope: { kind: 'book' as const, bookId }, keyword: '中A', pageSize: 1 }
const status: SearchIndexStatus = { schemaVersion: 1, bookId, contentHash: 'a'.repeat(64), indexedContentHash: 'a'.repeat(64),
  indexVersion: 1, updatedAt: '2026-10-11T00:00:00.000Z', state: 'ready', staleReason: null, taskId: null, errorCode: null }
const page: SearchPage = { schemaVersion: 1, state: 'ready', total: 2, nextCursor: 'next', indexGeneration: 'generation',
  coverage: { indexedBooks: 1, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 }, items: [{
    id: 'hit-1', bookId, sourceId: 'body', field: 'body', locator: { schemaVersion: 1, format: 'txt', offset: 2 },
    matchOffset: 2, matchLength: 2, snippet: { text: '前文中a后文', highlight: { start: 2, end: 4 } },
  }] }
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  expect(transport.handlers.size).toBe(0)
  transport.failChannel = ''; transport.invoke.mockReset()
})
function setup(retryIndex = vi.fn()) {
  const mainBundleDirectory = path.resolve('C:/congread/.vite/build')
  const frame = { url: pathToFileURL(path.join(mainBundleDirectory, '../renderer/main_window/index.html')).href }
  const contents = { mainFrame: frame }
  const event = { sender: contents, senderFrame: frame }
  transport.event = event
  cleanups.push(trustIpcWebContents(contents as never, { mainBundleDirectory, rendererName: 'main_window' }))
  const service = { query: vi.fn(async () => structuredClone(page)), getStatus: vi.fn(async () => structuredClone(status)) }
  const dispose = registerSearchIpc(service, retryIndex); cleanups.push(dispose)
  transport.invoke.mockImplementation(async (channel, input) => {
    const handler = transport.handlers.get(channel)
    if (!handler) throw new Error('missing handler')
    return structuredClone(await handler(transport.event, structuredClone(input)))
  })
  return { service, retryIndex, event, contents, frame, dispose, handler: transport.handlers.get(V1_IPC_CHANNELS.search.query)! }
}

describe('搜索 Main / Preload 安全边界', () => {
  it('固定白名单、默认值规范化并绑定当前请求返回单书分页和状态', async () => {
    const { service } = setup()
    expect(Object.isFrozen(api.search)).toBe(true)
    await expect(api.search.query(request)).resolves.toEqual({ ok: true, value: page })
    const { sort: _sort, ...normalized } = parseSearchQuery(request)
    expect(transport.invoke).toHaveBeenCalledWith(V1_IPC_CHANNELS.search.query, normalized)
    expect(service.query).toHaveBeenCalledWith(normalized)
    await expect(api.search.status({ schemaVersion: 1, bookId })).resolves.toEqual({ ok: true, value: status })
    expect(service.getStatus).toHaveBeenCalledWith(bookId)
    expect(validateV1IpcResponse(V1_IPC_CHANNELS.search.query, { ok: true, value: page }, request)).toBe(true)
    expect(validateV1IpcResponse(V1_IPC_CHANNELS.search.query, { ok: true, value: page })).toBe(false)
  })
  it.each([
    { ...request, scope: { kind: 'library' }, navigation: true },
    { ...request, scope: { kind: 'library', bookId } },
    { ...request, scope: { kind: 'library' }, filters: { bookIds: ['not-a-uuid'] } },
    { ...request, scope: { kind: 'book', bookId: '../secret' } },
    { ...request, schemaVersion: 2 }, { ...request, pageSize: 101 }, { ...request, cursor: '../secret' },
    { ...request, keyword: 'x'.repeat(129) }, { ...request, keyword: '\0' }, { ...request, path: 'C:/private' },
    { ...request, filters: { includeDeleted: 'yes' } },
  ])('非法请求在 Preload 和 Main 两层均被拒绝 %j', async (invalid) => {
    const { handler, event, service } = setup()
    expect(validateV1IpcRequest(V1_IPC_CHANNELS.search.query, invalid)).toBe(false)
    await expect(api.search.query(invalid as never)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(transport.invoke).not.toHaveBeenCalled()
    await expect(handler(event, invalid)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(service.query).not.toHaveBeenCalled()
  })
  it('状态请求拒绝未知键/伪造 ID；恶意 getter 不泄露异常', async () => {
    const { service, event, retryIndex } = setup()
    const handler = transport.handlers.get(V1_IPC_CHANNELS.search.status)!
    const valid = { schemaVersion: 1, bookId }
    for (const invalid of [{ schemaVersion: 2, bookId }, { schemaVersion: 1, bookId: otherId, path: 'secret' },
      { schemaVersion: 1, bookId: 'book-1' }, Object.defineProperty({}, 'bookId', { get() { throw new Error('secret') } }),
      { ...valid, retry: false }, { ...valid, retry: undefined }, { ...valid, retry: 'true' },
      Object.assign(Object.create({ retry: true }), valid),
      Object.defineProperty(valid, 'retry', { get() { throw new Error('secret') }, enumerable: true })]) {
      await expect(api.search.status(invalid as never)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
      await expect(handler(event, invalid)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    }
    expect(service.getStatus).not.toHaveBeenCalled()
    expect(retryIndex).not.toHaveBeenCalled()
  })
  it('只有显式重试本书且状态允许时才提交重查', async () => {
    const { service, retryIndex } = setup()
    const read = { schemaVersion: 1 as const, bookId }
    const retry = { ...read, retry: true as const }
    const failed = { ...status, state: 'failed', errorCode: 'WORKER_FAILED' } as const
    const stale = { ...status, state: 'stale', staleReason: 'facts-changed' } as const
    const empty = { ...status, indexedContentHash: null, indexVersion: null, updatedAt: null }
    const unindexed = { ...empty, state: 'unindexed' } as const
    const queued = { ...status, state: 'queued', taskId: 'task-1' } as const
    service.getStatus.mockResolvedValueOnce(failed)
    await expect(api.search.status(read)).resolves.toEqual({ ok: true, value: failed })
    for (const value of [status, queued, { ...queued, state: 'indexing' }, { ...empty, state: 'unsupported' }] as const) {
      service.getStatus.mockResolvedValueOnce(value)
      await expect(api.search.status(retry)).resolves.toEqual({ ok: true, value })
      expect(retryIndex).not.toHaveBeenCalled()
    }
    for (const value of [failed, stale, unindexed]) {
      service.getStatus.mockResolvedValueOnce(value)
      await expect(api.search.status(retry)).resolves.toEqual({ ok: true, value })
      expect(retryIndex).toHaveBeenLastCalledWith(bookId)
    }
    expect(retryIndex).toHaveBeenCalledTimes(3)
    expect(transport.invoke).toHaveBeenLastCalledWith(V1_IPC_CHANNELS.search.status, retry)
    service.getStatus.mockResolvedValueOnce({ ...failed, bookId: otherId })
    await expect(api.search.status(retry)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    expect(retryIndex).toHaveBeenCalledTimes(3)
  })
  it('等待状态时导航撤销信任，禁止迟到的重查请求', async () => {
    const { service, frame, retryIndex } = setup()
    let resolve!: (value: SearchIndexStatus) => void
    service.getStatus.mockImplementationOnce(() => new Promise<SearchIndexStatus>(done => { resolve = done }))
    const pending = api.search.status({ schemaVersion: 1, bookId, retry: true })
    frame.url = 'https://example.invalid/'
    resolve({ ...status, state: 'failed', errorCode: 'WORKER_FAILED' })
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    expect(retryIndex).not.toHaveBeenCalled()
  })
  it('未注册窗口、外部页面和子 frame 不触碰事实或 worker', async () => {
    const { handler, event, frame, service } = setup()
    for (const invalid of [ { sender: { mainFrame: frame }, senderFrame: frame },
      { ...event, senderFrame: { url: frame.url } } ]) {
      await expect(handler(invalid, request)).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    }
    frame.url = 'https://example.invalid/'
    await expect(handler(event, request)).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    expect(service.query).not.toHaveBeenCalled()
  })
  it.each(['navigation', 'dispose'])('等待期间 %s 不交付正文片段', async (action) => {
    const { service, frame, dispose } = setup()
    let resolve!: (value: SearchPage) => void
    service.query.mockImplementationOnce(() => new Promise<SearchPage>((done) => { resolve = done }))
    const pending = api.search.query(request)
    if (action === 'navigation') frame.url = 'https://example.invalid/'
    else dispose()
    resolve(page)
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: action === 'navigation' ? 'PERMISSION_DENIED' : 'CANCELLED' } })
  })
  it.each([
    ['INVALID_REQUEST', 'INVALID_REQUEST'], ['BOOK_NOT_FOUND', 'NOT_FOUND'], ['CANCELLED', 'CANCELLED'],
    ['STORAGE_FAILED', 'STORAGE_FAILED'], ['DECODE_FAILED', 'INTERNAL_ERROR'],
  ] as const)('异常 %s 只返回固定 %s，不回传异常文本', async (source, target) => {
    const { service } = setup()
    service.query.mockRejectedValueOnce(new AppError(source, 'C:/private/搜索词/正文 secret'))
    const result = await api.search.query(request)
    expect(result).toMatchObject({ ok: false, error: { code: target } })
    expect(JSON.stringify(result)).not.toMatch(/private|搜索词|正文|secret/)
    service.getStatus.mockRejectedValueOnce(new Error('C:/private/secret'))
    expect(JSON.stringify(await api.search.status({ schemaVersion: 1, bookId }))).not.toMatch(/private|secret/)
  })
  it('Main 与 Preload 独立拒绝跨书、错关键词、错字段、超页和原始路径响应', async () => {
    const { service } = setup()
    const first = page.items[0]!
    const invalid = [
      { ...page, items: [{ ...first, bookId: otherId }] },
      { ...page, items: [{ ...first, snippet: { text: '不同', highlight: { start: 0, end: 2 } } }] },
      { ...page, items: [{ ...first, field: 'unknown' }] },
      { ...page, items: [first, { ...first, id: 'hit-2' }] },
      { ...page, items: [{ ...first, locator: { ...first.locator, path: 'C:/private' } }] },
      { ...page, coverage: { ...page.coverage, indexedBooks: 2 } },
    ]
    for (const value of invalid) {
      service.query.mockResolvedValueOnce(value as SearchPage)
      await expect(api.search.query(request)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
      transport.invoke.mockResolvedValueOnce({ ok: true, value })
      await expect(api.search.query(request)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    }
    service.query.mockResolvedValueOnce(page)
    await expect(api.search.query({ ...request, filters: { fields: ['title'] } })).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    service.query.mockResolvedValueOnce({ ...page, groups: { byBook: [{ bookId, count: 2 }], byField: [{ field: 'body', count: 2 }], truncatedBooks: false } })
    await expect(api.search.query(request)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    service.getStatus.mockResolvedValueOnce({ ...status, bookId: otherId })
    await expect(api.search.status({ schemaVersion: 1, bookId })).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    transport.invoke.mockResolvedValueOnce({ ok: true, value: { ...status, bookId: otherId } })
    await expect(api.search.status({ schemaVersion: 1, bookId })).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
  })
  it('合法字段组合编码过大时拒绝返回，未知异常与通信失败不泄露细节', async () => {
    setup()
    const quote = { exact: '\u0001'.repeat(1000), prefix: '\u0001'.repeat(1000), suffix: '\u0001'.repeat(1000) }
    const huge = { ...page, total: 100, nextCursor: null, items: Array.from({ length: 100 }, (_, index) => ({
      ...page.items[0]!, id: `hit-${index}`, locator: { schemaVersion: 1, format: 'epub', spineIndex: 0, cfi: '\u0001'.repeat(4096), quote },
    })) }
    expect(isSearchPage(huge)).toBe(true)
    expect(new TextEncoder().encode(JSON.stringify(huge)).byteLength).toBeGreaterThan(MAX_SEARCH_RESPONSE_BYTES)
    transport.invoke.mockResolvedValueOnce({ ok: true, value: huge })
    await expect(api.search.query({ ...request, pageSize: 100 })).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    transport.invoke.mockRejectedValueOnce(new Error('C:/private/secret'))
    const result = await api.search.query(request)
    expect(result).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    expect(JSON.stringify(result)).not.toMatch(/private|secret/)
  })
  it('支持全书库 scope 经 IPC 返回多书分组与部分索引状态，同时拒绝越界分组', async () => {
    const { service } = setup()
    const libraryRequest = { schemaVersion: 1 as const, scope: { kind: 'library' as const }, keyword: '中A', pageSize: 2,
      filters: { fields: ['body' as const, 'title' as const], bookIds: [bookId, otherId] } }
    const libraryPage: SearchPage = {
      schemaVersion: 1, state: 'partial', total: 2, nextCursor: null, indexGeneration: 'lib-gen',
      coverage: { indexedBooks: 2, pendingBooks: 1, failedBooks: 0, unsupportedBooks: 0 },
      items: [
        page.items[0]!,
        { ...page.items[0]!, id: 'hit-2', bookId: otherId, field: 'title' },
      ],
      groups: {
        byBook: [{ bookId, count: 1 }, { bookId: otherId, count: 1 }],
        byField: [{ field: 'title', count: 1 }, { field: 'body', count: 1 }],
        truncatedBooks: false,
      },
    }
    service.query.mockResolvedValueOnce(libraryPage)
    await expect(api.search.query(libraryRequest)).resolves.toEqual({ ok: true, value: libraryPage })

    // 越界 bookId 或未请求 field 的分组会被两层拒绝
    const badGroupBook = { ...libraryPage, groups: { ...libraryPage.groups!, byBook: [{ bookId: '33333333-3333-4333-8333-333333333333', count: 2 }] } }
    service.query.mockResolvedValueOnce(badGroupBook)
    await expect(api.search.query(libraryRequest)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    const badGroupField = { ...libraryPage, groups: { ...libraryPage.groups!, byField: [{ field: 'note' as const, count: 2 }] } }
    service.query.mockResolvedValueOnce(badGroupField)
    await expect(api.search.query(libraryRequest)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
  })

  it('中途注册失败回收已装 handler，显式卸载幂等并允许重新注册', () => {
    const service = { query: vi.fn(), getStatus: vi.fn() }
    transport.failChannel = V1_IPC_CHANNELS.search.status
    expect(() => registerSearchIpc(service)).toThrow('private registration failure')
    expect(transport.handlers.size).toBe(0)
    transport.failChannel = ''
    const dispose = registerSearchIpc(service)
    expect(() => registerSearchIpc(service)).toThrow('already registered')
    dispose(); dispose()
    cleanups.push(registerSearchIpc(service))
    expect(transport.handlers.size).toBe(4)
  })
})
