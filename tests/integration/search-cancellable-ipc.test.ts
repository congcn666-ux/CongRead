// @vitest-environment node
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import { V1_IPC_CHANNELS, type SearchCancellableRequest } from '../../src/shared/ipc'
import type { SearchPage } from '../../src/shared/search'
import { parseBookSearchRequest, validateV1IpcRequest, validateV1IpcResponse } from '../../src/shared/validation'
import { registerSearchIpc } from '../../src/main/ipc/register-search-ipc'
import { MAX_SEARCH_QUERY_OWNERS, MAX_RETIRED_SEARCH_CLIENTS } from '../../src/main/ipc/search-query-sessions'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import { AppError } from '../../src/main/services/errors'

const transport = vi.hoisted(() => ({ handlers: new Map<string, (event: never, input: unknown) => Promise<unknown>>(),
  event: null as never, expose: vi.fn(), invoke: vi.fn(), failChannel: '' }))
vi.mock('electron', () => ({
  ipcMain: { handle(channel: string, handler: never) {
    if (transport.failChannel === channel || transport.handlers.has(channel)) throw new Error('private register error')
    transport.handlers.set(channel, handler)
  }, removeHandler: (channel: string) => transport.handlers.delete(channel) },
  contextBridge: { exposeInMainWorld: transport.expose },
  ipcRenderer: { invoke: transport.invoke, on: vi.fn(), send: vi.fn(), removeListener: vi.fn() },
}))
await import('../../src/preload/index')
const api = transport.expose.mock.calls[0]![1] as CongReadApi
const channels = V1_IPC_CHANNELS.search
const bookId = '11111111-1111-4111-8111-111111111111', clientId = '22222222-2222-4222-8222-222222222222'
const nextClient = '33333333-3333-4333-8333-333333333333'
const query = { schemaVersion: 1 as const, scope: { kind: 'book' as const, bookId }, keyword: '中A', pageSize: 1 }
const page: SearchPage = { schemaVersion: 1, state: 'ready', total: 1, nextCursor: null, indexGeneration: 'generation',
  coverage: { indexedBooks: 1, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 }, items: [{
    id: 'hit-1', bookId, sourceId: 'body', field: 'body', locator: { schemaVersion: 1, format: 'txt', offset: 2 },
    matchOffset: 2, matchLength: 2, snippet: { text: '前文中a后文', highlight: { start: 2, end: 4 } },
  }] }
const request = (requestId = 1, client = clientId): SearchCancellableRequest => ({ schemaVersion: 1, clientId: client, requestId, query })
const control = (requestId = 1, client = clientId) => ({ schemaVersion: 1 as const, clientId: client, requestId })
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose()
  expect(transport.handlers.size).toBe(0)
  transport.invoke.mockReset(); transport.failChannel = ''
})
function renderer() {
  const mainBundleDirectory = path.resolve('C:/congread/.vite/build')
  const frame = { url: pathToFileURL(path.join(mainBundleDirectory, '../renderer/main_window/index.html')).href }
  const contents = Object.assign(new EventEmitter(), { mainFrame: frame, id: 1 })
  const event = { sender: contents, senderFrame: frame }
  cleanups.push(trustIpcWebContents(contents as never, { mainBundleDirectory, rendererName: 'main_window' }))
  return { contents, frame, event }
}
function setup() {
  const owner = renderer()
  const service = { query: vi.fn(async (_input: unknown, _options?: { signal?: AbortSignal }) => structuredClone(page)), getStatus: vi.fn() }
  const dispose = registerSearchIpc(service); cleanups.push(dispose)
  transport.event = owner.event as never
  transport.invoke.mockImplementation((channel: string, input: unknown) => transport.handlers.get(channel)!(transport.event, structuredClone(input)))
  const invoke = (channel: string, input: unknown, event = owner.event) => transport.handlers.get(channel)!(event as never, input)
  return { ...owner, service, dispose, invoke }
}
function gate() {
  let resolve!: (value: SearchPage) => void
  const promise = new Promise<SearchPage>((done) => { resolve = done })
  cleanups.push(() => resolve(page))
  return { promise, resolve }
}

describe('F02-01 可取消搜索传输', () => {
  it('Main 和 Preload 分别拒绝缺失、多余及错页的导航元数据，两种查询入口保持请求对应', async () => {
    const f = setup(), navQuery = { ...query, navigation: true as const }
    const nav = { startIndex: 0, previousCursor: null, lastCursor: null, snapshotId: 'a'.repeat(64), contentHash: 'b'.repeat(64) }
    const valid = { ...page, navigation: nav }
    f.service.query.mockResolvedValueOnce(valid)
    await expect(api.search.query(navQuery)).resolves.toEqual({ ok: true, value: valid })
    let requestId = 0
    for (const [original, returned] of [[navQuery, page], [query, valid],
      [navQuery, { ...valid, navigation: { ...nav, startIndex: 1 } }]] as const) {
      const wrapped = { ...request(++requestId), query: original }
      f.service.query.mockResolvedValueOnce(returned)
      await expect(f.invoke(channels.queryCancellable, wrapped)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
      transport.invoke.mockResolvedValueOnce({ ok: true, value: { ...control(requestId), page: returned } })
      await expect(api.search.queryCancellable(wrapped)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
      transport.invoke.mockResolvedValueOnce({ ok: true, value: returned })
      await expect(api.search.query(original)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    }
  })
  it('独立白名单与包装关联，内部只传原查询及signal，旧query不接受传输字段', async () => {
    const f = setup()
    const response = { ok: true, value: { ...control(), page } }
    await expect(api.search.queryCancellable(request())).resolves.toEqual(response)
    const { sort: _sort, ...normalized } = parseBookSearchRequest(query)
    expect(f.service.query).toHaveBeenCalledWith(normalized, { signal: expect.any(AbortSignal) })
    expect(transport.invoke).toHaveBeenCalledWith(channels.queryCancellable, { ...control(), query: normalized })
    expect(validateV1IpcResponse(channels.queryCancellable, response, request())).toBe(true)
    expect(validateV1IpcResponse(channels.queryCancellable, response)).toBe(false)
    expect(validateV1IpcRequest(channels.query, { ...query, clientId, requestId: 1 })).toBe(false)
    await expect(api.search.cancel(control())).resolves.toEqual({ ok: true, value: { ...control(), accepted: false } })
  })

  it.each([
    { ...request(), schemaVersion: 2 }, { ...request(), clientId: 'book-1' }, { ...request(), clientId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' },
    { ...request(), requestId: 0 }, { ...request(), requestId: -1 }, { ...request(), requestId: 1.5 },
    { ...request(), requestId: Number.MAX_SAFE_INTEGER + 1 }, { ...request(), requestId: '1' },
    { ...request(), extra: true }, { ...request(), query: { ...query, keyword: ' \n\t ' } },
    { ...request(), query: { ...query, keyword: 'x'.repeat(129) } },
    { ...request(), query: { ...query, keyword: '\ud800' } },
    { ...request(), query: { ...query, scope: { kind: 'library' }, navigation: true } },
    { ...request(), query: { ...query, scope: { kind: 'library' }, filters: { bookIds: ['bad-id'] } } },
    { ...request(), query: { ...query, requestId: 1 } },
  ])('Main和Preload分别拒绝非法包装 %#', async (invalid) => {
    const f = setup()
    await expect(api.search.queryCancellable(invalid as never)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(transport.invoke).not.toHaveBeenCalled()
    await expect(f.invoke(channels.queryCancellable, invalid)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(f.service.query).not.toHaveBeenCalled()
  })

  it.each([{ ...control(), query }, { ...control(), requestId: 0 }, { ...control(), clientId: '../x' },
    { ...control(), accepted: true }, { ...control(), schemaVersion: 2 }])('取消同样在两层拒绝未知或越界字段 %#', async (invalid) => {
    const f = setup()
    await expect(api.search.cancel(invalid as never)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(transport.invoke).not.toHaveBeenCalled()
    await expect(f.invoke(channels.cancel, invalid)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
  })

  it('未知取消不绑定client，完成/重复/倒退查询ID拒绝，完成后取消为false', async () => {
    const f = setup()
    await expect(api.search.cancel(control(99, nextClient))).resolves.toMatchObject({ ok: true, value: { accepted: false } })
    await expect(api.search.queryCancellable(request(2))).resolves.toMatchObject({ ok: true })
    for (const input of [request(2), request(1), request(3, nextClient)]) {
      await expect(api.search.queryCancellable(input)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    }
    await expect(api.search.cancel(control(2))).resolves.toMatchObject({ ok: true, value: { accepted: false } })
    await expect(api.search.queryCancellable(request(3))).resolves.toMatchObject({ ok: true })
    expect(f.service.query).toHaveBeenCalledTimes(2)
  })

  it('响应在两层绑定client/request、原书籍/字段/片段及页大小；ACK不接受伪造退出字段', async () => {
    const f = setup()
    for (const value of [
      { ...control(), clientId: nextClient, page }, { ...control(), requestId: 2, page },
      { ...control(), page, extra: true }, { ...control(), page: { ...page, items: [{ ...page.items[0], bookId: nextClient }] } },
      { ...control(), page: { ...page, items: [{ ...page.items[0], field: 'title' }] } },
      { ...control(), page: { ...page, items: [{ ...page.items[0], snippet: { text: '不同', highlight: { start: 0, end: 2 } } }] } },
    ]) {
      transport.invoke.mockResolvedValueOnce({ ok: true, value })
      await expect(api.search.queryCancellable({ ...request(), query: { ...query, filters: { fields: ['body'] } } }))
        .resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    }
    f.service.query.mockResolvedValueOnce({ ...page, items: [{ ...page.items[0]!, bookId: nextClient }] })
    await expect(f.invoke(channels.queryCancellable, request())).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    for (const value of [{ ...control(), accepted: true, exited: true }, { ...control(), accepted: 'cancelled' },
      { ...control(), requestId: 2, accepted: true }, { ...control(), clientId: nextClient, accepted: false }]) {
      transport.invoke.mockResolvedValueOnce({ ok: true, value })
      await expect(api.search.cancel(control())).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
      expect(validateV1IpcResponse(channels.cancel, { ok: true, value }, control())).toBe(false)
    }
  })

  it('取消只ACK中止，忽略signal的迟到成功不得交付；槽直到promise结束才释放', async () => {
    const f = setup(), first = gate(), second = gate()
    f.service.query.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    let finished = false
    const pending = api.search.queryCancellable(request()).then((result) => { finished = true; return result })
    const signal = f.service.query.mock.calls[0]![1]!.signal!
    for (let repeat = 0; repeat < 2; repeat++) {
      await expect(api.search.cancel(control())).resolves.toEqual({ ok: true, value: { ...control(), accepted: true } })
    }
    expect(signal.aborted).toBe(true); expect(finished).toBe(false)
    const other = api.search.queryCancellable(request(2))
    await expect(api.search.queryCancellable(request(3))).resolves.toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
    await expect(api.search.queryCancellable(request(3))).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    first.resolve(page)
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    await expect(api.search.cancel(control())).resolves.toMatchObject({ ok: true, value: { accepted: false } })
    await expect(api.search.queryCancellable(request(4))).resolves.toMatchObject({ ok: true })
    second.resolve(page); await expect(other).resolves.toMatchObject({ ok: true })
  })

  it('相同数字窗口ID、client与requestID仍按实际窗口/frame隔离，子frame拒绝', async () => {
    const f = setup(), other = renderer(), first = gate(), second = gate()
    f.service.query.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const a = f.invoke(channels.queryCancellable, request()), b = f.invoke(channels.queryCancellable, request(), other.event)
    await expect(f.invoke(channels.cancel, control(), other.event)).resolves.toMatchObject({ ok: true, value: { accepted: true } })
    expect(f.service.query.mock.calls[0]![1]!.signal!.aborted).toBe(false)
    expect(f.service.query.mock.calls[1]![1]!.signal!.aborted).toBe(true)
    const child = { ...f.event, senderFrame: { url: f.frame.url } }
    await expect(f.invoke(channels.cancel, control(), child)).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    first.resolve(page); second.resolve(page)
    await expect(a).resolves.toMatchObject({ ok: true }); await expect(b).resolves.toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
  })

  it.each(['did-start-navigation', 'render-process-gone', 'destroyed', 'dispose'] as const)('%s中止且清监听，旧finally不删新owner或提前释放槽', async (action) => {
    const f = setup(), old = gate(), fresh = gate()
    f.service.query.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
    const pending = api.search.queryCancellable(request())
    if (action === 'dispose') f.dispose()
    else f.contents.emit(action, { isMainFrame: true, isSameDocument: false })
    expect(f.service.query.mock.calls[0]![1]!.signal!.aborted).toBe(true)
    expect(f.contents.listenerCount('did-start-navigation')).toBe(0)
    if (action !== 'dispose') {
      await expect(api.search.queryCancellable(request(2))).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
      const next = api.search.queryCancellable(request(1, nextClient))
      await expect(api.search.cancel(control())).resolves.toMatchObject({ ok: true, value: { accepted: false } })
      await expect(api.search.queryCancellable(request(2, nextClient))).resolves.toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
      old.resolve(page); await expect(pending).resolves.toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
      await expect(api.search.cancel(control(1, nextClient))).resolves.toMatchObject({ ok: true, value: { accepted: true } })
      fresh.resolve(page); await expect(next).resolves.toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    } else {
      old.resolve(page); await expect(pending).resolves.toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    }
  })

  it('子frame或同文档导航不撤销当前主frame查询', async () => {
    const f = setup(), work = gate()
    f.service.query.mockReturnValueOnce(work.promise)
    const pending = api.search.queryCancellable(request())
    f.contents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    f.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    expect(f.service.query.mock.calls[0]![1]!.signal!.aborted).toBe(false)
    work.resolve(page); await expect(pending).resolves.toMatchObject({ ok: true })
  })

  it('所有者有固定上限，未知取消不占用，注销清理全部监听', async () => {
    const f = setup(), owners = [f, ...Array.from({ length: MAX_SEARCH_QUERY_OWNERS }, () => renderer())]
    for (const owner of owners.slice(0, MAX_SEARCH_QUERY_OWNERS)) {
      await expect(f.invoke(channels.queryCancellable, request(), owner.event)).resolves.toMatchObject({ ok: true })
    }
    await expect(f.invoke(channels.queryCancellable, request(), owners.at(-1)!.event)).resolves.toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
    f.dispose()
    for (const owner of owners) expect(owner.contents.eventNames()).toEqual([])
  })

  it('退休client有固定上限且不淘汰后允许身份复用，旧query不受影响', async () => {
    const f = setup()
    for (let index = 1; index <= MAX_RETIRED_SEARCH_CLIENTS; index++) {
      const client = `${String(index).padStart(8, '0')}-1111-4111-8111-111111111111`
      await expect(api.search.queryCancellable(request(1, client))).resolves.toMatchObject({ ok: true })
      f.contents.emit('did-start-navigation', { isMainFrame: true })
    }
    await expect(api.search.queryCancellable(request(1, nextClient))).resolves.toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
    await expect(api.search.query(query)).resolves.toEqual({ ok: true, value: page })
  })

  it('服务异常保持安全错误，权限撤销不交付片段', async () => {
    const f = setup(), work = gate()
    f.service.query.mockRejectedValueOnce(new AppError('STORAGE_FAILED', 'private/body/query/path'))
    expect(JSON.stringify(await api.search.queryCancellable(request()))).not.toContain('private')
    f.service.query.mockReturnValueOnce(work.promise)
    const pending = api.search.queryCancellable(request(2))
    f.frame.url = 'https://example.invalid/'
    work.resolve(page); await expect(pending).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
  })

  it.each(Object.values(channels))('注册至%s失败整体回收且允许重入', (channel) => {
    transport.failChannel = channel
    expect(() => registerSearchIpc({ query: vi.fn(), getStatus: vi.fn() })).toThrow('private register error')
    expect(transport.handlers.size).toBe(0)
    transport.failChannel = ''; setup()
  })
})
