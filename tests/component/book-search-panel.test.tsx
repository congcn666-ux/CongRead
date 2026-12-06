import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import type { SearchCancellableRequest, SearchCancellableResponse, SearchStatusResponse } from '../../src/shared/ipc/contracts'
import type { SearchIndexState, SearchIndexStatus, SearchPage } from '../../src/shared/search/contracts'
import { useBookSearch, type CaptureSearchNavigation } from '../../src/renderer/features/search/useBookSearch'
import { BookSearchPanel, type PdfTextLayerDetection } from '../../src/renderer/features/search/BookSearchPanel'
import type { PublishSearchHighlights } from '../../src/renderer/features/search/search-highlight-ranges'

const bookId = '11111111-1111-4111-8111-111111111111'
const secondId = '22222222-2222-4222-8222-222222222222'
const contentHash = 'a'.repeat(64)
const commit = vi.fn<NonNullable<ReturnType<CaptureSearchNavigation>>>(() => 'moved')
const navigationProps = { contentHash, format: 'txt' as const, captureNavigation: () => commit }
const page: SearchPage = { schemaVersion: 1, state: 'ready', items: [], total: 0, nextCursor: null,
  indexGeneration: 'test', navigation: { startIndex: 0, previousCursor: null, lastCursor: null, snapshotId: 'b'.repeat(64), contentHash }, coverage: { indexedBooks: 1, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 } }
function success(request: SearchCancellableRequest, nextPage = page): SearchCancellableResponse {
  return { ok: true, value: { schemaVersion: 1, clientId: request.clientId, requestId: request.requestId, page: nextPage } }
}
function hits(text: string, total = 1): SearchPage { return { ...page, total, items: Array.from({ length: Math.min(20, total) }, (_, index) => ({
  id: `hit-${index}`, bookId, sourceId: 'body', field: 'body', locator: { schemaVersion: 1, format: 'txt', offset: index },
  matchOffset: index, matchLength: text.length, snippet: { text, highlight: { start: 0, end: text.length } },
})) } }
function unavailable(coverage: 'pendingBooks' | 'failedBooks' | 'unsupportedBooks'): SearchPage {
  return { schemaVersion: 1, state: 'unavailable', total: null, items: [], nextCursor: null, indexGeneration: null,
    coverage: { indexedBooks: 0, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0, [coverage]: 1 } }
}
function indexStatus(state: SearchIndexState, identity?: Partial<Pick<SearchIndexStatus, 'bookId' | 'contentHash'>>): SearchIndexStatus {
  const indexed = state === 'ready' || state === 'stale'
  return { schemaVersion: 1, bookId, contentHash, state, staleReason: state === 'stale' ? 'facts-changed' : null,
    indexedContentHash: indexed ? contentHash : null, indexVersion: indexed ? 1 : null,
    updatedAt: indexed ? '2026-12-06T08:00:00.000Z' : null,
    taskId: state === 'queued' || state === 'indexing' ? '33333333-3333-4333-8333-333333333333' : null,
    errorCode: state === 'failed' ? 'WORKER_FAILED' : null, ...identity }
}
let query: ReturnType<typeof vi.fn<CongReadApi['search']['queryCancellable']>>
let cancel: ReturnType<typeof vi.fn<CongReadApi['search']['cancel']>>
let status: ReturnType<typeof vi.fn<CongReadApi['search']['status']>>
let unresolved: { resolve(value: SearchCancellableResponse): void; request: SearchCancellableRequest }[]
let pendingStatus: ((value: SearchStatusResponse) => void)[]
beforeEach(() => {
  vi.useFakeTimers(); unresolved = []; pendingStatus = []; commit.mockReset().mockReturnValue('moved')
  query = vi.fn<CongReadApi['search']['queryCancellable']>(async (request) => success(request))
  cancel = vi.fn<CongReadApi['search']['cancel']>(async (identity) => ({ ok: true, value: { ...identity, accepted: true } }))
  status = vi.fn<CongReadApi['search']['status']>(async () => ({ ok: true, value: indexStatus('unindexed') }))
  window.congRead = { search: { queryCancellable: query, cancel, status } } as unknown as CongReadApi
})
afterEach(async () => {
  cleanup()
  await act(async () => {
    for (const item of unresolved) item.resolve(success(item.request))
    for (const resolveStatus of pendingStatus) resolveStatus({ ok: true, value: indexStatus('unindexed') })
  })
  vi.useRealTimers()
})
function hold() { query.mockImplementation((request) => new Promise((resolve) => { unresolved.push({ resolve, request }) })) }
function input() { return screen.getByRole('textbox', { name: '搜索正文' }) }
function change(value: string) { fireEvent.change(input(), { target: { value } }) }
function submit() { fireEvent.keyDown(input(), { key: 'Enter', code: 'Enter' }) }
async function tick(ms = 200) { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
async function resolve(index: number, nextPage = page) { await act(async () => { unresolved[index].resolve(success(unresolved[index].request, nextPage)) }) }
const renderPanel = () => render(<BookSearchPanel {...navigationProps} bookId={bookId} onClose={vi.fn()} />)

describe('书内搜索输入会话', () => {
  it('打开聚焦有标签的输入；键盘Enter立即提交且只检索body', async () => {
    vi.useRealTimers()
    renderPanel(); expect(input()).toHaveFocus()
    const user = userEvent.setup()
    await user.type(input(), '  %"A*  '); await user.keyboard('{Enter}')
    expect(query).toHaveBeenCalledOnce()
    expect(query.mock.calls[0][0].query).toEqual({ schemaVersion: 1, scope: { kind: 'book', bookId },
      keyword: '  %"A*  ', cursor: null, navigation: true, pageSize: 20, filters: { fields: ['body'] } })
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
    const close = vi.fn(); render(<BookSearchPanel {...navigationProps} bookId={bookId} onClose={close} />)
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
    expect(screen.getByRole('status', { name: '搜索状态' })).toHaveTextContent('共 24 处匹配，尚未定位。显示第 1–20 项。')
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
    view.rerender(<BookSearchPanel {...navigationProps} bookId={secondId} onClose={vi.fn()} />)
    expect(input()).toHaveValue(''); change('B'); submit()
    view.rerender(<BookSearchPanel {...navigationProps} bookId={bookId} onClose={vi.fn()} />)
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

  it('文本片段中的HTML作为文本，最多20项，结果支持键盘导航', async () => {
    query.mockImplementation(async (request) => success(request, hits('<img src=x onerror=alert(1)>', 30)))
    const view = renderPanel(); change('img'); submit(); await tick(0)
    expect(screen.getAllByRole('listitem')).toHaveLength(20); expect(view.container.querySelector('img')).toBeNull()
    expect(view.container.querySelector('mark')).toHaveTextContent('<img src=x onerror=alert(1)>')
    expect(screen.getByRole('button', { name: '上一项' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '下一项' })).toBeEnabled()
  })

  it.each(['reject', 'cancelled', 'unavailable'] as const)('%s显示固定状态并可重试', async (mode) => {
    if (mode === 'reject') query.mockRejectedValueOnce(new Error('private /file/path keyword'))
    if (mode === 'cancelled') query.mockResolvedValueOnce({ ok: false, error: { code: 'CANCELLED', message: 'private' } })
    if (mode === 'unavailable') query.mockImplementationOnce(async (request) => success(request, unavailable('failedBooks')))
    renderPanel(); change('query'); submit(); await tick(0)
    expect(screen.getByRole('status', { name: '搜索状态' })).not.toHaveTextContent(/private|null|未找到/)
    const retry = screen.getByRole('button', { name: '重新搜索' }); retry.focus(); fireEvent.click(retry); await tick(0)
    expect(input()).toHaveFocus()
    expect(query).toHaveBeenCalledTimes(2); expect(screen.getByRole('status', { name: '搜索状态' })).toHaveTextContent('未找到匹配内容')
    expect(status).not.toHaveBeenCalled()
  })
})

function navigationPage(start: number, total: number, snapshotId = 'b'.repeat(64)): SearchPage {
  const cursor = (offset: number) => offset > 0 ? String(offset) : null
  return { ...page, total, nextCursor: start + 20 < total ? cursor(start + 20) : null,
    navigation: { ...page.navigation!, startIndex: start, previousCursor: cursor(start - 20),
      lastCursor: cursor(Math.floor((total - 1) / 20) * 20), snapshotId },
    items: Array.from({ length: Math.min(20, total - start) }, (_, i) => ({
      id: 'hit-' + (start + i), bookId, sourceId: 'body', field: 'body',
      locator: { schemaVersion: 1, format: 'txt', offset: (start + i) * 2, quote: { exact: '文', prefix: '前', suffix: '后' } },
      matchOffset: start + i, matchLength: 1, snippet: { text: '文字', highlight: { start: 0, end: 1 } },
    })) }
}

async function openResults(total: number) {
  query.mockImplementation(async (request) => success(request, navigationPage(Number(request.query.cursor), total)))
  const view = renderPanel(); change('文'); submit(); await tick(0)
  expect(commit).not.toHaveBeenCalled()
  return view
}
function button(name: string | RegExp) { return screen.getByRole('button', { name }) }
function resultRow(ordinal: number) { return button(new RegExp('^第' + ordinal + '处匹配')) }
function currentRow() { return document.querySelector('[aria-current="location"]') }
async function press(name: string | RegExp) { fireEvent.click(button(name)); await tick(0) }

describe('书内搜索索引状态', () => {
  const statusText = () => screen.getByRole('status', { name: '搜索状态' })
  function unavailableQuery(coverage: Parameters<typeof unavailable>[0] = 'pendingBooks') {
    query.mockImplementation(async (request) => success(request, unavailable(coverage)))
  }
  function holdStatus() {
    status.mockImplementation(() => new Promise((resolveStatus) => pendingStatus.push(resolveStatus)))
  }
  async function finishStatus(index: number, state: SearchIndexState, identity?: Partial<Pick<SearchIndexStatus, 'bookId' | 'contentHash'>>) {
    await act(async () => pendingStatus[index]({ ok: true, value: indexStatus(state, identity) }))
  }
  async function searchFor(keyword: string) { change(keyword); submit(); await tick(0) }

  it.each([
    ['queued', '正文索引正在排队'],
    ['indexing', '正在建立正文索引'],
    ['unindexed', '正文索引尚未建立'],
    ['stale', '正文索引已过期'],
    ['failed', '正文索引失败'],
    ['ready', '正文索引已就绪'],
    ['unsupported', '当前书籍不支持正文搜索'],
  ] as const)('pending 覆盖计数由同一正文的 %s 状态细分', async (state, message) => {
    unavailableQuery(); status.mockResolvedValueOnce({ ok: true, value: indexStatus(state) })
    renderPanel(); await searchFor('文')
    expect(status).toHaveBeenCalledExactlyOnceWith({ schemaVersion: 1, bookId })
    expect(statusText()).toHaveTextContent(message)
    expect(screen.queryByRole('list')).toBeNull()
    expect(screen.queryByRole('button', { name: '重新搜索' }) === null).toBe(state === 'unsupported')
    await tick(10_000)
    expect(status).toHaveBeenCalledOnce(); expect(query).toHaveBeenCalledOnce()
  })

  it.each(['throw', 'reject', 'error', 'wrong-book', 'wrong-hash', 'invalid-shape'] as const)('状态读取 %s 时使用固定可重试提示', async (mode) => {
    if (mode === 'throw') status.mockImplementationOnce(() => { throw new Error('private /file/path') })
    if (mode === 'reject') status.mockRejectedValueOnce(new Error('private /file/path'))
    if (mode === 'error') status.mockResolvedValueOnce({ ok: false, error: { code: 'STORAGE_FAILED', message: 'private /file/path' } })
    if (mode === 'wrong-book') status.mockResolvedValueOnce({ ok: true, value: indexStatus('queued', { bookId: secondId }) })
    if (mode === 'wrong-hash') status.mockResolvedValueOnce({ ok: true, value: indexStatus('indexing', { contentHash: 'f'.repeat(64) }) })
    if (mode === 'invalid-shape') status.mockResolvedValueOnce({ ok: true, value: { ...indexStatus('queued'), taskId: null } })
    unavailableQuery(); renderPanel(); await searchFor('文')
    expect(statusText()).toHaveTextContent('暂时无法确认正文索引状态')
    expect(statusText()).not.toHaveTextContent(/private|排队|未找到/)
    expect(screen.queryByRole('list')).toBeNull()
    query.mockImplementationOnce(async (request) => success(request))
    const retry = button('重新搜索')
    retry.focus(); fireEvent.click(retry); await tick(0)
    expect(input()).toHaveFocus(); expect(statusText()).toHaveTextContent('未找到匹配内容')
    expect(status).toHaveBeenCalledOnce(); expect(query).toHaveBeenCalledTimes(2)
  })

  it('导航复查发现失败时清除旧结果及高亮，焦点回到输入框，不补查状态', async () => {
    const publishHighlights = vi.fn<PublishSearchHighlights>()
    query.mockImplementationOnce(async (request) => success(request, hits('文')))
    render(<BookSearchPanel {...navigationProps} bookId={bookId} publishHighlights={publishHighlights} onClose={vi.fn()} />)
    await searchFor('文')
    expect(publishHighlights).toHaveBeenCalledWith(expect.any(Symbol), expect.objectContaining({ keyword: '文' }))
    unavailableQuery('failedBooks')
    button('下一项').focus(); await press('下一项')
    expect(statusText()).toHaveTextContent('正文索引失败'); expect(screen.queryByRole('list')).toBeNull()
    expect(publishHighlights).toHaveBeenLastCalledWith(expect.any(Symbol), null)
    expect(input()).toHaveFocus(); expect(commit).not.toHaveBeenCalled(); expect(status).not.toHaveBeenCalled()
  })

  it('一次只发一个状态请求，只保留最新等待查询且丢弃同词旧响应', async () => {
    unavailableQuery(); holdStatus(); renderPanel()
    await searchFor('同词')
    expect(statusText()).toHaveTextContent('正在确认正文索引状态')
    submit(); await tick(0); expect(query).toHaveBeenCalledOnce()
    await searchFor('中间'); await searchFor('同词')
    expect(query).toHaveBeenCalledTimes(3); expect(status).toHaveBeenCalledOnce()
    await finishStatus(0, 'failed')
    expect(statusText()).toHaveTextContent('正在确认正文索引状态')
    expect(status).toHaveBeenCalledTimes(2)
    await finishStatus(1, 'indexing')
    expect(statusText()).toHaveTextContent('正在建立正文索引')
    expect(status).toHaveBeenCalledTimes(2)
  })

  it('旧状态仍在途中时，最新的就绪页直接展示，随后抵达的失败状态不能覆盖', async () => {
    holdStatus()
    query.mockImplementationOnce(async (request) => success(request, unavailable('pendingBooks')))
    query.mockImplementationOnce(async (request) => success(request, hits('新')))
    renderPanel(); await searchFor('旧'); await searchFor('新')
    expect(statusText()).toHaveTextContent('共 1 处匹配')
    expect(currentRow()).toBeNull(); expect(screen.getByRole('list')).toHaveTextContent('新')
    await finishStatus(0, 'failed')
    expect(screen.getByRole('list')).toHaveTextContent('新')
    expect(status).toHaveBeenCalledOnce(); expect(query).toHaveBeenCalledTimes(2)
  })

  it('关面板、重开、切书及同书换版本后，旧状态和未发请求均失效', async () => {
    unavailableQuery(); holdStatus()
    const close = vi.fn(), first = render(<BookSearchPanel {...navigationProps} bookId={bookId} onClose={close} />)
    await searchFor('关闭前')
    fireEvent.keyDown(input(), { key: 'Escape' })
    expect(close).toHaveBeenCalledOnce()
    first.unmount()
    const nextHash = 'f'.repeat(64)
    const view = render(<BookSearchPanel {...navigationProps} bookId={secondId} onClose={vi.fn()} />)
    await searchFor('旧版本')
    view.rerender(<BookSearchPanel {...navigationProps} bookId={secondId} contentHash={nextHash} onClose={vi.fn()} />)
    expect(input()).toHaveFocus(); expect(input()).toHaveValue('')
    await finishStatus(0, 'failed')
    expect(status).toHaveBeenCalledExactlyOnceWith({ schemaVersion: 1, bookId })
    expect(statusText()).toHaveTextContent('输入搜索词')
    await searchFor('新版本')
    expect(status).toHaveBeenLastCalledWith({ schemaVersion: 1, bookId: secondId })
    await finishStatus(1, 'queued', { bookId: secondId, contentHash: nextHash })
    expect(statusText()).toHaveTextContent('正在排队')
  })

  const scanned: PdfTextLayerDetection = { bookId, contentHash, format: 'pdf', textLayer: 'absent' }
  it.each([
    ['无检测结果', 'pdf', undefined],
    ['有文字层', 'pdf', { ...scanned, textLayer: 'present' }],
    ['其他书籍', 'pdf', { ...scanned, bookId: secondId }],
    ['其他正文版本', 'pdf', { ...scanned, contentHash: 'f'.repeat(64) }],
    ['非 PDF 格式', 'txt', scanned],
  ] as const)('%s仅显示通用不支持状态', async (_, format, pdfTextLayer) => {
    unavailableQuery('unsupportedBooks')
    render(<BookSearchPanel {...navigationProps} bookId={bookId} format={format} pdfTextLayer={pdfTextLayer} onClose={vi.fn()} />)
    await searchFor('文')
    expect(statusText()).toHaveTextContent('当前书籍不支持正文搜索')
    expect(statusText()).not.toHaveTextContent(/扫描件|文字层/)
    expect(screen.queryByRole('list')).toBeNull()
    expect(query).toHaveBeenCalledOnce(); expect(status).not.toHaveBeenCalled()
  })

  it('已确认无文字层的 PDF 打开即可见提示，Escape 可关闭，切书后恢复正常搜索', async () => {
    const close = vi.fn()
    const view = render(<BookSearchPanel {...navigationProps} bookId={bookId} format="pdf" pdfTextLayer={scanned} onClose={close} />)
    expect(statusText()).toHaveTextContent('此 PDF 为扫描件，没有文字层，无法搜索正文')
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('button', { name: /查找|重新搜索/ })).toBeNull()
    expect(button('关闭搜索')).toHaveFocus()
    fireEvent.keyDown(button('关闭搜索'), { key: 'Escape' })
    expect(close).toHaveBeenCalledOnce(); expect(query).not.toHaveBeenCalled(); expect(status).not.toHaveBeenCalled()
    view.rerender(<BookSearchPanel {...navigationProps} bookId={secondId} pdfTextLayer={scanned} onClose={close} />)
    expect(input()).toHaveFocus()
    await searchFor('文')
    expect(statusText()).toHaveTextContent('未找到匹配内容')
    expect(query).toHaveBeenCalledOnce(); expect(status).not.toHaveBeenCalled()
  })
})

describe('向正文发布搜索高亮', () => {
  const renderPublisher = () => {
    const publishHighlights = vi.fn<PublishSearchHighlights>()
    const view = render(<BookSearchPanel {...navigationProps} bookId={bookId} publishHighlights={publishHighlights} onClose={vi.fn()} />)
    return { ...view, publishHighlights }
  }

  it('普通命中取已提交词和已验证的页，仅已定位项会成为当前命中', async () => {
    const { publishHighlights } = renderPublisher()
    const first = navigationPage(0, 25)
    query.mockImplementation(async (request) => success(request, first))
    change('文'); submit(); await tick(0)
    const [owner, initial] = publishHighlights.mock.calls[0]
    expect(publishHighlights).toHaveBeenCalledOnce()
    expect(initial).toMatchObject({ bookId, contentHash, keyword: '文', snapshotId: first.navigation!.snapshotId, current: null })

    commit.mockReturnValueOnce('superseded')
    await press('下一项')
    expect(publishHighlights).toHaveBeenCalledOnce()

    await press(/^第3处匹配/)
    expect(publishHighlights).toHaveBeenCalledTimes(2)
    expect(publishHighlights.mock.lastCall).toEqual([owner, expect.objectContaining({
      keyword: '文', current: { offset: 4, length: 1 },
    })])
    expect(publishHighlights.mock.lastCall?.[1]?.page).not.toBe(initial?.page)

    const changed = navigationPage(0, 25, 'c'.repeat(64))
    query.mockImplementationOnce(async (request) => success(request, changed))
    await press('下一项')
    expect(publishHighlights).toHaveBeenCalledTimes(4)
    expect(publishHighlights).toHaveBeenNthCalledWith(3, owner, null)
    expect(publishHighlights).toHaveBeenNthCalledWith(4, owner, expect.objectContaining({
      keyword: '文', snapshotId: changed.navigation!.snapshotId, current: null,
    }))
    expect(commit).toHaveBeenCalledTimes(2)
  })

  it.each(['edit', 'ime', 'submit', 'close', 'unmount'] as const)('%s 同步撤下当前页高亮', async (action) => {
    const { publishHighlights, unmount } = renderPublisher()
    query.mockImplementation(async (request) => success(request, navigationPage(0, 25)))
    change('文'); submit(); await tick(0)
    const [owner] = publishHighlights.mock.calls[0]
    hold()
    if (action === 'edit') change('新词')
    if (action === 'ime') fireEvent.compositionStart(input())
    if (action === 'submit') submit()
    if (action === 'close') fireEvent.keyDown(input(), { key: 'Escape' })
    if (action === 'unmount') unmount()
    expect(publishHighlights).toHaveBeenCalledTimes(2)
    expect(publishHighlights).toHaveBeenLastCalledWith(owner, null)
  })

  it.each([
    ['空页', page],
    ['缺少条目', { ...page, total: 25 }],
    ['不可用页', { ...page, state: 'unavailable', total: null } as SearchPage],
    ['不同正文', { ...navigationPage(0, 25), navigation: { ...page.navigation!, contentHash: 'c'.repeat(64) } }],
  ] as const)('%s 不发布正文高亮', async (_, response) => {
    const { publishHighlights } = renderPublisher()
    query.mockImplementation(async (request) => success(request, response))
    change('文'); submit(); await tick(0)
    expect(publishHighlights).not.toHaveBeenCalled()
  })
})

describe('书内搜索有界导航', () => {
  it('保留旧行处理函数时，换页、同书同词ABA、关面板和卸载均不能复活旧跳转', async () => {
    const first = navigationPage(0, 35), last = navigationPage(20, 35)
    query.mockImplementation(async (req) => success(req, req.query.cursor ? last : first))
    const capture = vi.fn(() => commit)
    const hook = renderHook(() => useBookSearch(bookId, contentHash, capture))
    const search = async (value: string) => { await act(async () => { hook.result.current.change(value); await hook.result.current.submit() }) }
    await search('A')
    const stale = hook.result.current.navigate, firstRow = { index: 0, hitId: first.items[0].id }
    await act(async () => { await hook.result.current.navigate('previous'); await stale(firstRow) })
    expect(capture).toHaveBeenCalledOnce(); expect(query).toHaveBeenCalledTimes(2)
    // Both the object identity and all Main snapshot data are identical when A is submitted again.
    await search('B'); await search('A')
    await act(async () => { await stale(firstRow) })
    expect(capture).toHaveBeenCalledOnce(); expect(query).toHaveBeenCalledTimes(4)
    const beforeClose = hook.result.current.navigate
    act(() => hook.result.current.closeSession())
    await beforeClose(firstRow)
    hook.unmount()
    await beforeClose('next')
    expect(capture).toHaveBeenCalledOnce(); expect(query).toHaveBeenCalledTimes(4)
  })

  it('换输入后尚未重新渲染的旧行与错页/错身份/越界序号均不占用请求槽', async () => {
    query.mockImplementation(async (req) => success(req, navigationPage(0, 35)))
    const capture = vi.fn(() => commit)
    const hook = renderHook(() => useBookSearch(bookId, contentHash, capture))
    await act(async () => { hook.result.current.change('A'); await hook.result.current.submit() })
    const stale = hook.result.current.navigate
    for (const index of [-1, 0.5, 20, 35, NaN, Infinity]) await stale({ index, hitId: 'hit-' + index })
    await stale({ index: 0, hitId: 'hit-2' })
    await act(async () => { hook.result.current.change('B'); await stale({ index: 0, hitId: 'hit-0' }) })
    expect(capture).not.toHaveBeenCalled(); expect(query).toHaveBeenCalledOnce()
  })

  it.each([0, 1, 20, 21, 91716])('%i 处命中首次向前/向后、首尾循环每步只复查一页', async (total) => {
    await openResults(total)
    expect(currentRow()).toBeNull()
    expect(screen.queryAllByRole('listitem')).toHaveLength(Math.min(total, 20))
    if (!total) {
      expect(screen.queryByRole('button', { name: '下一项' })).toBeNull()
      return
    }
    const last = Math.floor((total - 1) / 20) * 20
    await press('上一项')
    expect(commit.mock.lastCall?.[0].locator).toMatchObject({ offset: (total - 1) * 2 })
    expect(resultRow(total)).toHaveAttribute('aria-current', 'location')
    expect(screen.getByRole('list')).toHaveAttribute('start', String(last + 1))
    expect(screen.getAllByRole('listitem')).toHaveLength(total - last)
    await press('下一项'); expect(resultRow(1)).toHaveAttribute('aria-current', 'location')
    await press('上一项'); expect(resultRow(total)).toHaveAttribute('aria-current', 'location')
    expect(query.mock.calls.map(([request]) => request.query.cursor)).toEqual([null, last ? String(last) : null, null, last ? String(last) : null])
    submit(); await tick(0); expect(currentRow()).toBeNull()
    await press('下一项'); expect(resultRow(1)).toHaveAttribute('aria-current', 'location')
  })

  it('同页点击复核后选中，跨相邻页、直达末页后左移和回首每次仅一次查询', async () => {
    await openResults(65)
    await press(/^第20处匹配/); expect(commit.mock.lastCall?.[0].locator).toMatchObject({ offset: 38 })
    await press('下一项'); expect(resultRow(21)).toHaveAttribute('aria-current', 'location')
    await press('上一项'); expect(resultRow(20)).toHaveAttribute('aria-current', 'location')
    await press(/^第1处匹配/); await press('上一项')
    await press(/^第61处匹配/); await press('上一项'); expect(resultRow(60)).toHaveAttribute('aria-current', 'location')
    expect(query.mock.calls.map(([req]) => req.query.cursor)).toEqual([null, null, '20', null, null, '60', '60', '40'])
    expect(screen.getAllByRole('listitem')).toHaveLength(20)
  })

  it.each(['id', 'offset', 'quote'] as const)('同页复查发现 %s 变化，拒绝提交原位置', async (field) => {
    await openResults(2)
    const fresh = navigationPage(0, 2), first = fresh.items[0]
    const locator = { schemaVersion: 1 as const, format: 'txt' as const, offset: field === 'offset' ? 1 : 0,
      quote: { exact: '文', prefix: field === 'quote' ? '异' : '前', suffix: '后' } }
    query.mockImplementationOnce(async (req) => success(req, { ...fresh,
      items: [{ ...first, locator, id: field === 'id' ? 'changed' : first.id }, fresh.items[1]] }))
    await press('下一项')
    expect(screen.getByRole('status')).toHaveTextContent('无法确认')
    expect(commit).not.toHaveBeenCalled(); expect(currentRow()).toBeNull()
  })

  it.each(['snapshot', 'generation', 'total'] as const)('新页 %s 变化只置换显示并清选中', async (field) => {
    await openResults(31); await press('下一项'); commit.mockClear()
    const fresh = navigationPage(20, field === 'total' ? 32 : 31, field === 'snapshot' ? 'c'.repeat(64) : undefined)
    query.mockImplementationOnce(async (req) => success(req, { ...fresh, indexGeneration: field === 'generation' ? 'new' : 'test' }))
    await press('上一项')
    expect(screen.getByRole('list')).toHaveAttribute('start', '21')
    expect(screen.getByRole('status')).toHaveTextContent('搜索结果已更新')
    expect(commit).not.toHaveBeenCalled(); expect(currentRow()).toBeNull(); expect(query).toHaveBeenCalledTimes(3)
  })

  it('初次查询和导航都拒绝显示不同正文hash；换书或同书换正文销毁旧查询', async () => {
    const view = await openResults(2)
    const foreign = navigationPage(0, 2)
    const replaced = { ...foreign, navigation: { ...foreign.navigation!, contentHash: 'e'.repeat(64) } }
    query.mockImplementation(async (req) => success(req, replaced))
    await press('下一项')
    expect(screen.queryByRole('list')).toBeNull(); expect(screen.getByRole('status')).toHaveTextContent('重新打开本书')
    submit(); await tick(0)
    expect(screen.queryByRole('list')).toBeNull(); expect(screen.getByRole('status')).toHaveTextContent('重新打开本书')
    hold(); change('另'); submit()
    view.rerender(<BookSearchPanel {...navigationProps} bookId={bookId} contentHash={'f'.repeat(64)} onClose={vi.fn()} />)
    expect(input()).toHaveValue(''); await resolve(0, replaced); expect(screen.queryByRole('list')).toBeNull()
    expect(commit).not.toHaveBeenCalled()
  })

  it.each([true, false])('过期非首页游标最多补发一次首页且不重放定位，刷新成功=%s', async (works) => {
    await openResults(91); await press('下一项'); commit.mockClear()
    const invalid = { ok: false, error: { code: 'INVALID_REQUEST', message: 'private cursor' } } as const
    query.mockResolvedValueOnce(invalid)
    if (!works) query.mockResolvedValueOnce(invalid)
    await press('上一项')
    expect(query.mock.calls.map(([r]) => r.query.cursor)).toEqual([null, null, '80', null])
    expect(commit).not.toHaveBeenCalled(); expect(screen.getByRole('status')).not.toHaveTextContent('private')
    if (works) { expect(currentRow()).toBeNull(); expect(screen.getByRole('status')).toHaveTextContent('已更新') }
    else { expect(resultRow(1)).toHaveAttribute('aria-current', 'location'); expect(screen.getByRole('status')).toHaveTextContent('暂时失败') }
  })

  it('首页请求失败保持旧页/焦点；点击原按钮即可重新定位', async () => {
    await openResults(2); const row = resultRow(2); row.focus()
    query.mockResolvedValueOnce({ ok: false, error: { code: 'INVALID_REQUEST', message: 'secret' } })
    fireEvent.click(row); await tick(0); expect(row).toHaveFocus(); expect(currentRow()).toBeNull()
    expect(query).toHaveBeenCalledTimes(2); expect(screen.getByRole('status')).toHaveTextContent('暂时失败')
    fireEvent.click(row); await tick(0); expect(row).toHaveFocus(); expect(row).toHaveAttribute('aria-current', 'location')
  })

  it('同目标连按合并，点击另一行替换在途导航且等待旧传输真正结束', async () => {
    await openResults(32); hold()
    const next = button('下一项'); next.focus()
    fireEvent.click(next); fireEvent.click(next); fireEvent.click(next)
    expect(next).toHaveFocus(); expect(next).toBeEnabled(); expect(cancel).not.toHaveBeenCalled()
    const second = resultRow(2); second.focus(); fireEvent.click(second)
    expect(cancel).toHaveBeenCalledOnce(); expect(query).toHaveBeenCalledTimes(2)
    await resolve(0, navigationPage(0, 32)); expect(commit).not.toHaveBeenCalled()
    expect(query).toHaveBeenCalledTimes(3)
    await resolve(1, navigationPage(0, 32))
    expect(commit).toHaveBeenCalledOnce(); expect(second).toHaveFocus(); expect(second).toHaveAttribute('aria-current', 'location')
  })

  it.each([true, false])('旧结果行在跨页期间仍持焦才转给新选中行，仍持焦=%s', async (stays) => {
    await openResults(30); await press(/^第20处匹配/); hold()
    const row = resultRow(20); row.focus()
    fireEvent.click(button('下一项'))
    if (!stays) input().focus()
    await resolve(0, navigationPage(20, 30))
    expect(resultRow(21)).toHaveAttribute('aria-current', 'location')
    expect(stays ? resultRow(21) : input()).toHaveFocus()
  })

  it.each([
    ['上一项', 'unavailable'], ['下一项', 'empty'], ['下一项', 'changed-hash'],
  ] as const)('聚焦的%s在返回 %s 后被移除，键盘焦点回到输入框', async (name, mode) => {
    await openResults(2); hold()
    const trigger = button(name)
    trigger.focus(); fireEvent.click(trigger)
    expect(trigger).toHaveFocus(); expect(trigger).toBeEnabled()
    const empty = navigationPage(0, 0)
    const fresh: SearchPage = mode === 'unavailable' ? { ...page, state: 'unavailable', total: null, navigation: undefined }
      : mode === 'empty' ? empty : { ...empty, navigation: { ...empty.navigation!, contentHash: 'e'.repeat(64) } }
    await resolve(0, fresh)
    expect(screen.queryByRole('button', { name })).toBeNull(); expect(input()).toHaveFocus()
  })

  it('等待期间用户移到正文，方向按钮随后卸载不会抢回焦点', async () => {
    await openResults(2); hold()
    render(<div tabIndex={0} aria-label="阅读正文" role="region" />)
    const reader = screen.getByRole('region', { name: '阅读正文' })
    const next = button('下一项'); next.focus(); fireEvent.click(next)
    reader.focus(); await resolve(0, navigationPage(0, 0))
    expect(screen.queryByRole('button', { name: '下一项' })).toBeNull(); expect(reader).toHaveFocus()
  })

  it.each(['edit', 'ime', 'close', 'ABA'] as const)('待定位期间 %s 同步撤销，迟到成功不提交', async (action) => {
    const view = await openResults(30); hold(); fireEvent.click(button('下一项'))
    if (action === 'edit') change('新')
    if (action === 'ime') fireEvent.compositionStart(input())
    if (action === 'close') fireEvent.click(button('关闭搜索'))
    if (action === 'ABA') {
      view.rerender(<BookSearchPanel {...navigationProps} bookId={secondId} onClose={vi.fn()} />)
      view.rerender(<BookSearchPanel {...navigationProps} bookId={bookId} onClose={vi.fn()} />)
    }
    await resolve(0, navigationPage(0, 30)); expect(commit).not.toHaveBeenCalled(); expect(currentRow()).toBeNull()
  })

  it('片段仅压缩前后文，保留代理对边界、完整命中与两端省略标记', async () => {
    const before = '甲'.repeat(20) + '🧭' + '前'.repeat(23), match = '🧭AbC', after = '后'.repeat(79) + '🧭' + '末'
    const first = navigationPage(0, 1)
    query.mockImplementationOnce(async (req) => success(req, { ...first, items: [{ ...first.items[0],
      snippet: { text: before + match + after, highlight: { start: before.length, end: before.length + match.length } } }] }))
    renderPanel(); change(match); submit(); await tick(0)
    expect(resultRow(1)).toHaveAccessibleName('第1处匹配：…' + '前'.repeat(23) + match + '后'.repeat(79) + '…')
    expect(document.querySelector('mark')).toHaveTextContent(match)
  })
})
