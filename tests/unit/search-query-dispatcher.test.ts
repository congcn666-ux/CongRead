import { describe, expect, it, vi } from 'vitest'
import type { CongReadV1Api } from '../../src/shared/ipc/api'
import type { SearchCancellableRequest, SearchCancellableResponse } from '../../src/shared/ipc/contracts'
import type { SearchPage, SearchQueryInput } from '../../src/shared/search/contracts'
import { SearchQueryDispatcher } from '../../src/renderer/services/search-query-dispatcher'

const clientId = '11111111-1111-4111-8111-111111111111'
const page: SearchPage = { schemaVersion: 1, state: 'ready', items: [], total: 0, nextCursor: null,
  indexGeneration: 'test', coverage: { indexedBooks: 1, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 } }
function query(keyword: string): SearchQueryInput { return { schemaVersion: 1, scope: { kind: 'book', bookId: clientId }, keyword } }
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
function response(request: SearchCancellableRequest): SearchCancellableResponse {
  return { ok: true, value: { schemaVersion: 1, clientId: request.clientId, requestId: request.requestId, page } }
}
function setup() {
  const pending: ReturnType<typeof deferred<SearchCancellableResponse>>[] = []
  const api = {
    queryCancellable: vi.fn<CongReadV1Api['search']['queryCancellable']>(() => {
      const item = deferred<SearchCancellableResponse>(); pending.push(item); return item.promise
    }),
    cancel: vi.fn<CongReadV1Api['search']['cancel']>(async (identity) => ({ ok: true, value: { ...identity, accepted: true } })),
  }
  const uuid = vi.fn(() => clientId)
  const dispatcher = new SearchQueryDispatcher(() => api, uuid)
  const settle = async (index: number) => { pending[index].resolve(response(api.queryCancellable.mock.calls[index][0])); await Promise.resolve() }
  return { api, pending, uuid, dispatcher, settle }
}

describe('Renderer 文档级搜索调度', () => {
  it('身份惰性创建，同文档重开保持同client并单调增加请求号', async () => {
    const s = setup(); expect(s.uuid).not.toHaveBeenCalled()
    const first = s.dispatcher.submit(query('first')); await s.settle(0); await first.result
    const second = s.dispatcher.submit(query('second')); await s.settle(1); await second.result
    expect(s.uuid).toHaveBeenCalledOnce()
    expect(s.api.queryCancellable.mock.calls.map(([request]) => [request.clientId, request.requestId])).toEqual([[clientId, 1], [clientId, 2]])
  })

  it.each(['accepted', 'refused', 'reject', 'throw'] as const)('cancel %s 不释放原Promise占用，最新pending覆盖并让被替换的调用收敛', async (mode) => {
    const s = setup()
    if (mode === 'refused') s.api.cancel.mockImplementation(async (identity) => ({ ok: true, value: { ...identity, accepted: false } }))
    if (mode === 'reject') s.api.cancel.mockRejectedValue(new Error('private cancel error'))
    if (mode === 'throw') s.api.cancel.mockImplementation(() => { throw new Error('private cancel error') })
    const first = s.dispatcher.submit(query('first'))
    const second = s.dispatcher.submit(query('second'))
    const third = s.dispatcher.submit(query('third'))
    await expect(first.result).resolves.toEqual({ kind: 'cancelled' })
    await expect(second.result).resolves.toEqual({ kind: 'cancelled' })
    expect(s.api.cancel).toHaveBeenCalledOnce()
    expect(s.api.queryCancellable).toHaveBeenCalledOnce()
    await s.settle(0)
    expect(s.api.queryCancellable).toHaveBeenCalledTimes(2)
    expect(s.api.queryCancellable.mock.calls[1][0]).toMatchObject({ requestId: 2, query: { keyword: 'third' } })
    await s.settle(1)
    await expect(third.result).resolves.toEqual({ kind: 'page', page })
  })

  it('未发送pending可取消，旧查询结束后不发送已取消的输入', async () => {
    const s = setup(); s.dispatcher.submit(query('old'))
    const waiting = s.dispatcher.submit(query('waiting')); waiting.cancel(); waiting.cancel()
    await expect(waiting.result).resolves.toEqual({ kind: 'cancelled' })
    await s.settle(0)
    expect(s.api.queryCancellable).toHaveBeenCalledOnce()
    const next = s.dispatcher.submit(query('new')); await s.settle(1); await next.result
    expect(s.api.queryCancellable.mock.calls[1][0].requestId).toBe(2)
  })

  it('大量快速输入只保留最新未发项，全部旧调用都收敛且不消耗请求号', async () => {
    const s = setup()
    const handles = Array.from({ length: 100 }, (_, index) => s.dispatcher.submit(query(String(index))))
    expect(await Promise.all(handles.slice(0, -1).map((handle) => handle.result))).toEqual(Array.from({ length: 99 }, () => ({ kind: 'cancelled' })))
    expect(s.api.queryCancellable).toHaveBeenCalledOnce()
    await s.settle(0)
    expect(s.api.queryCancellable.mock.calls[1][0]).toMatchObject({ requestId: 2, query: { keyword: '99' } })
    await s.settle(1); await handles[99].result
  })

  it('旧Promise拒绝仍释放槽，迟到成功也不能覆盖取消结果', async () => {
    const s = setup(); const old = s.dispatcher.submit(query('old')); const latest = s.dispatcher.submit(query('latest'))
    s.pending[0].reject(new Error('private transport')); await Promise.resolve()
    expect(s.api.queryCancellable).toHaveBeenCalledTimes(2)
    await expect(old.result).resolves.toEqual({ kind: 'cancelled' })
    await s.settle(1); await expect(latest.result).resolves.toEqual({ kind: 'page', page })
  })

  it('失败使用固定消息，服务取消有明确状态且后续可继续', async () => {
    const s = setup(); const failed = s.dispatcher.submit(query('failed'))
    s.pending[0].reject(new Error('/private/search.txt keyword')); await expect(failed.result).resolves.toEqual({ kind: 'error', message: '搜索暂时失败，请重试。' })
    const cancelled = s.dispatcher.submit(query('cancelled'))
    s.pending[1].resolve({ ok: false, error: { code: 'CANCELLED', message: 'private' } })
    await expect(cancelled.result).resolves.toEqual({ kind: 'cancelled' })
    const third = s.dispatcher.submit(query('third')); await s.settle(2); await third.result
  })

  it('当前API按每次实际发送获取，而身份连续；同步throw不会锁死', async () => {
    const s = setup(); const getApi = vi.fn(() => s.api)
    const dispatcher = new SearchQueryDispatcher(getApi, () => clientId)
    s.api.queryCancellable.mockImplementationOnce(() => { throw new Error('private') })
    await expect(dispatcher.submit(query('first')).result).resolves.toMatchObject({ kind: 'error' })
    const api2 = { ...s.api, queryCancellable: vi.fn<CongReadV1Api['search']['queryCancellable']>(async (request) => response(request)) }
    getApi.mockReturnValue(api2)
    await expect(dispatcher.submit(query('second')).result).resolves.toEqual({ kind: 'page', page })
    expect(api2.queryCancellable.mock.calls[0][0]).toMatchObject({ clientId, requestId: 2 })
  })

  it('只为无效请求保留内部分类，取消与传输错误不触发游标刷新或暴露原消息', async () => {
    const s = setup()
    const invalid = s.dispatcher.submit(query('invalid'))
    s.pending[0].resolve({ ok: false, error: { code: 'INVALID_REQUEST', message: 'private cursor' } })
    await expect(invalid.result).resolves.toEqual({ kind: 'error', reason: 'invalid-request', message: '搜索暂时失败，请重试。' })
    const failed = s.dispatcher.submit(query('failed'))
    s.pending[1].resolve({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'private details' } })
    await expect(failed.result).resolves.toEqual({ kind: 'error', message: '搜索暂时失败，请重试。' })
  })

  it('安全整数编号用尽明确失败，不发送或重置身份', async () => {
    const s = setup(); const dispatcher = new SearchQueryDispatcher(() => s.api, () => clientId, Number.MAX_SAFE_INTEGER - 1)
    const last = dispatcher.submit(query('last')); await s.settle(0); await last.result
    expect(s.api.queryCancellable.mock.calls[0][0].requestId).toBe(Number.MAX_SAFE_INTEGER)
    await expect(dispatcher.submit(query('overflow')).result).resolves.toEqual({ kind: 'error', message: '搜索请求编号已用尽，请重新打开应用。' })
    expect(s.api.queryCancellable).toHaveBeenCalledOnce()
  })
})
