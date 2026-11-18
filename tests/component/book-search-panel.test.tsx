import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import type { SearchCancellableRequest, SearchCancellableResponse } from '../../src/shared/ipc/contracts'
import type { SearchPage } from '../../src/shared/search/contracts'
import { BookSearchPanel } from '../../src/renderer/features/search/BookSearchPanel'

const bookId = '11111111-1111-4111-8111-111111111111'
const secondId = '22222222-2222-4222-8222-222222222222'
const page: SearchPage = { schemaVersion: 1, state: 'ready', items: [], total: 0, nextCursor: null,
  indexGeneration: 'test', coverage: { indexedBooks: 1, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 } }
function success(request: SearchCancellableRequest, nextPage = page): SearchCancellableResponse {
  return { ok: true, value: { schemaVersion: 1, clientId: request.clientId, requestId: request.requestId, page: nextPage } }
}
function hits(text: string, total = 1): SearchPage { return { ...page, total, items: Array.from({ length: Math.min(20, total) }, (_, index) => ({
  id: `hit-${index}`, bookId, sourceId: 'body', field: 'body', locator: { schemaVersion: 1, format: 'txt', offset: index },
  matchOffset: index, matchLength: text.length, snippet: { text, highlight: { start: 0, end: text.length } },
})) } }
let query: ReturnType<typeof vi.fn<CongReadApi['search']['queryCancellable']>>
let cancel: ReturnType<typeof vi.fn<CongReadApi['search']['cancel']>>
let unresolved: { resolve(value: SearchCancellableResponse): void; request: SearchCancellableRequest }[]
beforeEach(() => {
  vi.useFakeTimers(); unresolved = []
  query = vi.fn<CongReadApi['search']['queryCancellable']>(async (request) => success(request))
  cancel = vi.fn<CongReadApi['search']['cancel']>(async (identity) => ({ ok: true, value: { ...identity, accepted: true } }))
  window.congRead = { search: { queryCancellable: query, cancel } } as unknown as CongReadApi
})
afterEach(async () => {
  cleanup()
  await act(async () => { for (const item of unresolved) item.resolve(success(item.request)) })
  vi.useRealTimers()
})
function hold() { query.mockImplementation((request) => new Promise((resolve) => { unresolved.push({ resolve, request }) })) }
function input() { return screen.getByRole('textbox', { name: '搜索正文' }) }
function change(value: string) { fireEvent.change(input(), { target: { value } }) }
function submit() { fireEvent.keyDown(input(), { key: 'Enter', code: 'Enter' }) }
async function tick(ms = 200) { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
async function resolve(index: number, nextPage = page) { await act(async () => { unresolved[index].resolve(success(unresolved[index].request, nextPage)) }) }
const renderPanel = () => render(<BookSearchPanel bookId={bookId} onClose={vi.fn()} />)

describe('书内搜索输入会话', () => {
  it('打开聚焦有标签的输入；键盘Enter立即提交且只检索body', async () => {
    vi.useRealTimers()
    renderPanel(); expect(input()).toHaveFocus()
    const user = userEvent.setup()
    await user.type(input(), '  %"A*  '); await user.keyboard('{Enter}')
    expect(query).toHaveBeenCalledOnce()
    expect(query.mock.calls[0][0].query).toEqual({ schemaVersion: 1, scope: { kind: 'book', bookId },
      keyword: '  %"A*  ', pageSize: 20, filters: { fields: ['body'] } })
    expect(screen.getByRole('status', { name: '搜索状态' })).toHaveTextContent('未找到匹配内容')
    await act(async () => { await new Promise((done) => setTimeout(done, 250)) }); expect(query).toHaveBeenCalledOnce()
  })

  it('200ms防抖只发送最新词，按钮和连续Enter去重', async () => {
    renderPanel(); change('一'); await tick(100); change('二'); await tick(199)
    expect(query).not.toHaveBeenCalled(); await tick(1)
    expect(query).toHaveBeenCalledOnce(); expect(query.mock.calls[0][0].query.keyword).toBe('二')
    change('三'); fireEvent.click(screen.getByRole('button', { name: '查找' })); submit(); await tick()
    expect(query).toHaveBeenCalledTimes(2)
  })

  it.each(['', '   ', 'x'.repeat(129), '\ud800', '\udc00', 'a\0b'])('拒绝非法输入 %j 且不发IPC', async (value) => {
    renderPanel(); change(value); submit(); await tick()
    expect(query).not.toHaveBeenCalled(); expect(input()).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('status', { name: '搜索状态' })).toHaveTextContent(/请输入|过长|无效字符/)
  })

  it('输入法期间撤销旧输入、Enter和Escape不提交或关闭，确认后只搜索最终文字', async () => {
    const close = vi.fn(); render(<BookSearchPanel bookId={bookId} onClose={close} />)
    change('old'); fireEvent.compositionStart(input()); change('zhong')
    fireEvent.keyDown(input(), { key: 'Enter', isComposing: true }); fireEvent.keyDown(input(), { key: 'Escape', isComposing: true })
    fireEvent.click(screen.getByRole('button', { name: '查找' })); await tick(1000)
    expect(query).not.toHaveBeenCalled(); expect(close).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input(), { data: '中', target: { value: '中' } }); change('中国'); await tick()
    expect(query).toHaveBeenCalledOnce(); expect(query.mock.calls[0][0].query.keyword).toBe('中国')
  })

  it('完成后同词Enter会重新查询当前索引，只对同一在途提交去重', async () => {
    renderPanel(); change('same'); submit(); submit(); await tick(0)
    expect(query).toHaveBeenCalledOnce()
    submit(); await tick(0)
    expect(query).toHaveBeenCalledTimes(2)
    expect(query.mock.calls[1][0].requestId).toBe(query.mock.calls[0][0].requestId + 1)
  })

  it('native composing或229键值同样不触发Enter', async () => {
    renderPanel(); change('word')
    fireEvent.keyDown(input(), { key: 'Enter', isComposing: true }); fireEvent.keyDown(input(), { key: 'Enter', keyCode: 229 })
    expect(query).not.toHaveBeenCalled(); await tick(); expect(query).toHaveBeenCalledOnce()
  })

  it('输入改变立即清除旧片段/总数，迟到页无效；旧查询真正结束之前不发替代请求', async () => {
    renderPanel(); query.mockImplementation(async (request) => success(request, hits('旧片段', 24)))
    change('old'); submit(); await tick(0)
    expect(screen.getAllByText('旧片段')).toHaveLength(20)
    expect(screen.getByRole('status', { name: '搜索状态' })).toHaveTextContent('共 24 处匹配；当前仅显示前 20 项')
    hold(); change('inflight'); expect(screen.queryByRole('list')).not.toBeInTheDocument(); submit()
    change('latest'); expect(screen.getByRole('status', { name: '搜索状态' })).not.toHaveTextContent('24')
    await tick(); expect(query).toHaveBeenCalledTimes(2); expect(cancel).toHaveBeenCalledOnce()
    await resolve(0, hits('迟到片段')); expect(screen.queryByText('迟到片段')).not.toBeInTheDocument()
    expect(query).toHaveBeenCalledTimes(3); expect(query.mock.calls[2][0].query.keyword).toBe('latest')
    await resolve(1, hits('最新片段')); expect(screen.getByText('最新片段')).toBeInTheDocument()
  })

  it('关闭再开共享client和递增ID，不能借用旧结果或取消确认提前占槽', async () => {
    hold(); const first = renderPanel(); change('old'); submit()
    const original = query.mock.calls[0][0]; first.unmount()
    expect(cancel).toHaveBeenCalledWith({ schemaVersion: 1, clientId: original.clientId, requestId: original.requestId })
    renderPanel(); expect(input()).toHaveValue(''); change('new'); submit(); await tick()
    expect(query).toHaveBeenCalledOnce(); await resolve(0, hits('旧会话'))
    expect(screen.queryByText('旧会话')).not.toBeInTheDocument()
    expect(query.mock.calls[1][0]).toMatchObject({ clientId: original.clientId, requestId: original.requestId + 1 })
    await resolve(1)
  })

  it('切书A→B→A同步销毁旧会话与未发pending，迟到页不会串书', async () => {
    hold(); const view = renderPanel(); change('old-A'); submit()
    view.rerender(<BookSearchPanel bookId={secondId} onClose={vi.fn()} />)
    expect(input()).toHaveValue(''); change('B'); submit()
    view.rerender(<BookSearchPanel bookId={bookId} onClose={vi.fn()} />)
    expect(input()).toHaveValue(''); change('new-A'); submit()
    expect(query).toHaveBeenCalledOnce(); await resolve(0, hits('旧A'))
    expect(screen.queryByText('旧A')).not.toBeInTheDocument()
    expect(query).toHaveBeenCalledTimes(2)
    expect(query.mock.calls[1][0].query).toMatchObject({ scope: { bookId }, keyword: 'new-A' }); await resolve(1)
  })

  it('关闭会清除未到期防抖，pending取消后不留后续请求', async () => {
    hold(); const first = renderPanel(); change('inflight'); submit(); change('queued'); submit()
    first.unmount(); await resolve(0)
    expect(query).toHaveBeenCalledOnce()
    const second = renderPanel(); change('debouncing'); second.unmount(); await tick()
    expect(query).toHaveBeenCalledOnce()
  })

  it('文本片段中的HTML作为文本，最多20项，没有虚假导航控件', async () => {
    query.mockImplementation(async (request) => success(request, hits('<img src=x onerror=alert(1)>', 30)))
    const view = renderPanel(); change('img'); submit(); await tick(0)
    expect(screen.getAllByRole('listitem')).toHaveLength(20); expect(view.container.querySelector('img')).toBeNull()
    expect(view.container.querySelector('mark')).toHaveTextContent('<img src=x onerror=alert(1)>')
    expect(screen.queryByRole('button', { name: /上一|下一|跳转/ })).not.toBeInTheDocument()
  })

  it.each(['reject', 'cancelled', 'unavailable'] as const)('%s显示固定状态并可重试', async (mode) => {
    if (mode === 'reject') query.mockRejectedValueOnce(new Error('private /file/path keyword'))
    if (mode === 'cancelled') query.mockResolvedValueOnce({ ok: false, error: { code: 'CANCELLED', message: 'private' } })
    if (mode === 'unavailable') query.mockImplementationOnce(async (request) => success(request, { ...page, state: 'unavailable', total: null }))
    renderPanel(); change('query'); submit(); await tick(0)
    expect(screen.getByRole('status', { name: '搜索状态' })).not.toHaveTextContent(/private|null|未找到/)
    const retry = screen.getByRole('button', { name: '重新搜索' }); retry.focus(); fireEvent.click(retry); await tick(0)
    expect(input()).toHaveFocus()
    expect(query).toHaveBeenCalledTimes(2); expect(screen.getByRole('status', { name: '搜索状态' })).toHaveTextContent('未找到匹配内容')
  })
})
