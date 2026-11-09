import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChapterItem, ChapterLocateResponse, ChapterStatus, ChapterStatusResponse } from '../../src/shared/chapters/contracts'
import type { TaskSnapshot } from '../../src/shared/domain'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import { ChapterPanel } from '../../src/renderer/features/chapters/ChapterPanel'
import type { ChapterPositionSource, ChapterReadingPosition } from '../../src/renderer/features/chapters/useCurrentChapter'

vi.mock('@tanstack/react-virtual', async (original) => ({
  ...await original<typeof import('@tanstack/react-virtual')>(),
  useVirtualizer: (options: { count: number }) => ({ scrollToIndex: vi.fn(), getTotalSize: () => options.count * 44,
    getVirtualItems: () => Array.from({ length: Math.min(8, options.count) }, (_, index) => ({ index, start: index * 44 })) }),
}))

const bookId = '11111111-1111-4111-8111-111111111111', hash = 'a'.repeat(64)
const chapter = (order: number): ChapterItem => ({ id: `chapter-${order}`, parentId: null, order, level: 0,
  title: `第${order + 1}章 远航`, start: { schemaVersion: 1, format: 'txt', offset: order * 20 + 10 },
  end: { schemaVersion: 1, format: 'txt', offset: order * 20 + 30 } })
function task(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return { schemaVersion: 1, id: 'analysis-1', type: 'analyze', state: 'running', phase: 'computing',
    canCancel: true, completedUnits: 25, totalUnits: 100, message: null, errorCode: null,
    createdAt: '2026-11-09T00:00:00.000Z', updatedAt: '2026-11-09T00:00:01.000Z',
    startedAt: '2026-11-09T00:00:00.001Z', finishedAt: null, ...overrides }
}
const terminal = (state: 'failed' | 'cancelled' | 'succeeded') => task({ state, phase: 'finished', canCancel: false,
  finishedAt: '2026-11-09T00:00:01.000Z', errorCode: state === 'failed' ? 'WORKER_FAILED' : null,
  completedUnits: state === 'succeeded' ? 100 : 25 })
const ready = (count = 2): ChapterStatus => ({ schemaVersion: 1, bookId, task: null,
  facts: { state: 'ready', contentHash: hash, contentLength: 500_000, revision: 'rev-1', visibleCount: count } })
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done }); return { promise, resolve } }
let current: ChapterStatus, status: ReturnType<typeof vi.fn>, pages: ReturnType<typeof vi.fn>, locate: ReturnType<typeof vi.fn>
let cancel: ReturnType<typeof vi.fn>, subscribe: ReturnType<typeof vi.fn>, unsubscribe: ReturnType<typeof vi.fn>
let taskListener: (snapshots: readonly TaskSnapshot[]) => void
async function settle() { await act(async () => { for (let n = 0; n < 8; n++) await Promise.resolve() }) }
async function tick() { await act(async () => { await vi.advanceTimersByTimeAsync(150) }) }
function emit(snapshot = task()) { act(() => taskListener([snapshot])) }
function positionSource(offset = 0) {
  let value: ChapterReadingPosition = { bookId, contentHash: hash, offset, session: 1, scrollRevision: 1 }
  const listeners = new Set<() => void>()
  const source: ChapterPositionSource = { getSnapshot: () => ({ ...value }),
    isCurrent: (snapshot) => JSON.stringify(snapshot) === JSON.stringify(value),
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } } }
  return { source, listeners,
    move: (next: number, extra: Partial<ChapterReadingPosition> = {}) => {
      value = { ...value, offset: next, scrollRevision: value.scrollRevision + 1, ...extra }
      act(() => { for (const listener of listeners) listener() })
    } }
}
const located = (value: ChapterItem | null, revision = 'rev-1'): ChapterLocateResponse => ({ ok: true,
  value: { schemaVersion: 1, bookId, revision, chapter: value } })
beforeEach(() => {
  vi.useFakeTimers()
  current = ready()
  status = vi.fn(async () => ({ ok: true, value: current }))
  pages = vi.fn(async () => ({ ok: true, value: { schemaVersion: 1, bookId,
    revision: current.facts.state === 'ready' ? current.facts.revision : 'rev-1', items: [chapter(0), chapter(1)], nextCursor: null } }))
  locate = vi.fn().mockResolvedValue(located(null))
  cancel = vi.fn().mockResolvedValue({ ok: true, value: { accepted: true } })
  unsubscribe = vi.fn()
  subscribe = vi.fn((listener) => { taskListener = listener; listener([]); return unsubscribe })
  window.congRead = { chapters: { status, page: pages, locate }, tasks: { subscribe, cancel } } as unknown as CongReadApi
})
afterEach(() => { vi.useRealTimers() })
async function open(source?: ChapterPositionSource, navigate = vi.fn().mockResolvedValue(null)) {
  const view = render(<ChapterPanel bookId={bookId} positionSource={source} onClose={vi.fn()} onNavigate={navigate} />)
  await settle()
  return view
}

describe('当前书籍的章节事实与任务反馈', () => {
  it.each([
    ['unanalysed', null, '尚未分析'], ['stale', null, '需要重新分析'],
    ['unanalysed', task({ state: 'queued', phase: 'waiting', startedAt: null }), '等待章节分析'],
    ['unanalysed', task(), '正在分析章节'],
    ['unanalysed', task({ phase: 'committing', canCancel: false }), '正在保存目录'],
    ['unanalysed', task({ phase: 'finalizing', canCancel: false }), '正在完成目录'],
    ['unanalysed', task({ state: 'cancelling', canCancel: false }), '正在取消章节分析'],
    ['unanalysed', terminal('failed'), '章节分析失败'], ['unanalysed', terminal('cancelled'), '章节分析已取消'],
    ['stale', terminal('succeeded'), '需要重新分析'],
  ] as const)('显示%s及对应任务%s，正文说明和取消能力来自真实快照', async (state, snapshot, copy) => {
    current = { ...ready(), task: snapshot, facts: { state, contentHash: hash, contentLength: 500_000 } }
    await open()
    expect(screen.getByRole('navigation')).toHaveTextContent(copy)
    expect(screen.getByRole('navigation')).toHaveTextContent('可继续阅读正文')
    expect(pages).not.toHaveBeenCalled()
    expect(!!screen.queryByRole('button', { name: '取消章节分析' })).toBe(snapshot?.canCancel === true)
    if (snapshot?.state === 'running') expect(screen.getByRole('progressbar', { name: '章节分析进度' })).toHaveAttribute('aria-valuenow', '25')
  })

  it('未知总进度不伪造百分比；空目录及不支持有独立反馈', async () => {
    current = { ...ready(), task: task({ totalUnits: null }), facts: { state: 'unanalysed', contentHash: hash, contentLength: 500_000 } }
    const view = await open()
    expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow')
    current = ready(0); emit(); await tick()
    expect(screen.getByText('未识别到章节，可继续阅读正文。')).toBeInTheDocument()
    expect(pages).not.toHaveBeenCalled()
    current = { ...ready(), facts: { state: 'unsupported', reason: 'legacy' } }
    emit(task({ updatedAt: '2026-11-09T00:00:02.000Z' })); await tick()
    expect(screen.getByText('当前书籍暂不支持目录，可继续阅读正文。')).toBeInTheDocument()
    expect(pages).not.toHaveBeenCalled()
    view.unmount()
  })

  it.each(['failed', 'cancelled'] as const)('ready与%s并存时保留目录，回收task=null后清除旧任务反馈', async (state) => {
    current = { ...ready(), task: terminal(state) }
    await open()
    const first = screen.getByRole('button', { name: chapter(0).title })
    expect(screen.getByRole('navigation')).toHaveTextContent(state === 'failed' ? '章节分析失败' : '章节分析已取消')
    current = ready(); emit(terminal('succeeded')); await tick()
    expect(screen.getByRole('button', { name: chapter(0).title })).toBe(first)
    expect(screen.getByRole('navigation')).not.toHaveTextContent(/章节分析失败|章节分析已取消/)
    expect(pages).toHaveBeenCalledTimes(1)
  })

  it('密集与别书分析提示合并重查，同修订不清条目、焦点、滚动及已载页', async () => {
    await open()
    const first = screen.getByRole('button', { name: chapter(0).title })
    first.focus()
    const list = screen.getByTestId('chapter-list-scroll'); list.scrollTop = 120
    for (let n = 0; n < 100; n++) emit(task({ id: `other-book-${n}` }))
    expect(status).toHaveBeenCalledTimes(1)
    await tick()
    expect(status).toHaveBeenCalledTimes(2)
    expect(pages).toHaveBeenCalledTimes(1)
    expect(first).toHaveFocus(); expect(list.scrollTop).toBe(120)
    expect(screen.queryByText('正在分析章节，可继续阅读正文。')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重新加载目录' })); await settle()
    expect(pages).toHaveBeenCalledTimes(1)
  })

  it('在途状态请求仅保留一个dirty后续，不被后来的提示并发启动', async () => {
    const pending = deferred<ChapterStatusResponse>()
    status.mockReturnValueOnce(pending.promise)
    await open()
    emit(); await tick()
    emit(task({ id: 'new' })); await tick()
    expect(status).toHaveBeenCalledTimes(1)
    await act(async () => pending.resolve({ ok: true, value: current }))
    await tick()
    expect(status).toHaveBeenCalledTimes(2)
    expect(pages).toHaveBeenCalledTimes(1)
  })

  it('同毫秒进度变化仍提示重查，原样重复快照和无关类型不触发查询', async () => {
    current = { ...ready(), task: task() }
    await open()
    emit(task()); await tick()
    expect(status).toHaveBeenCalledTimes(2)
    current = { ...ready(), task: task({ completedUnits: 70 }) }
    emit(current.task!); await tick()
    expect(status).toHaveBeenCalledTimes(3)
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '70')
    emit(current.task!); await tick()
    expect(status).toHaveBeenCalledTimes(3)
    act(() => taskListener([current.task!, task({ id: 'index-other', type: 'index' })])); await tick()
    expect(status).toHaveBeenCalledTimes(3)
  })

  it('订阅失败和状态请求失败均允许手动重查，不删除已经可用目录', async () => {
    subscribe.mockImplementation(() => { throw new Error('offline') })
    await open()
    expect(screen.getByText('无法获取后台任务更新，可手动重新加载目录。')).toBeInTheDocument()
    status.mockResolvedValueOnce({ ok: false, error: { code: 'STORAGE_FAILED', message: '目录服务暂不可用' } })
    fireEvent.click(screen.getByRole('button', { name: '重新加载目录' })); await settle()
    expect(screen.getByRole('alert')).toHaveTextContent('目录服务暂不可用')
    expect(screen.getByRole('button', { name: chapter(0).title })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重新加载目录' })); await settle()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(pages).toHaveBeenCalledTimes(1)
  })

  it('切书立即撤下旧目录，旧状态请求迟到时不能覆盖新书或取消新书任务', async () => {
    const view = await open()
    const old = deferred<ChapterStatusResponse>()
    status.mockReturnValueOnce(old.promise)
    fireEvent.click(screen.getByRole('button', { name: '重新加载目录' })); await settle()
    const second = '22222222-2222-4222-8222-222222222222'
    current = { ...ready(), bookId: second, facts: { state: 'unanalysed', contentHash: hash, contentLength: 5 } }
    view.rerender(<ChapterPanel bookId={second} onClose={vi.fn()} onNavigate={vi.fn()} />)
    await settle()
    expect(screen.queryByRole('button', { name: chapter(0).title })).not.toBeInTheDocument()
    await act(async () => old.resolve({ ok: true, value: { ...ready(), task: task() } }))
    expect(screen.getByRole('navigation')).toHaveTextContent('尚未分析')
    expect(screen.queryByRole('button', { name: '取消章节分析' })).not.toBeInTheDocument()
    expect(pages).toHaveBeenCalledTimes(1)
  })
})

describe('章节分析取消的权威确认与竞态', () => {
  it('只取消status关联的真实任务；重复点击去重，接受请求不伪造取消完成', async () => {
    current = { ...ready(), task: task() }
    const pending = deferred<Awaited<ReturnType<CongReadApi['tasks']['cancel']>>>()
    cancel.mockReturnValueOnce(pending.promise)
    await open()
    const button = screen.getByRole('button', { name: '取消章节分析' })
    fireEvent.click(button); fireEvent.click(button)
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ taskId: 'analysis-1' })
    expect(button).toBeDisabled()
    await act(async () => pending.resolve({ ok: true, value: { accepted: true } }))
    expect(screen.getByRole('navigation')).toHaveTextContent('正在取消章节分析')
    expect(screen.getByRole('navigation')).not.toHaveTextContent('章节分析已取消')
    current = { ...ready(), task: terminal('cancelled') }; emit(terminal('cancelled')); await tick()
    expect(screen.getByRole('navigation')).toHaveTextContent('章节分析已取消')
    expect(screen.queryByRole('button', { name: '取消章节分析' })).not.toBeInTheDocument()
  })

  it('取消失败显示安全反馈并可重试，提交期变化清除旧取消控制', async () => {
    current = { ...ready(), task: task() }
    cancel.mockResolvedValueOnce({ ok: false, error: { code: 'STORAGE_FAILED', message: 'private path' } })
    await open()
    fireEvent.click(screen.getByRole('button', { name: '取消章节分析' })); await settle()
    expect(screen.getByRole('alert')).toHaveTextContent('取消章节分析失败，请稍后重试。')
    expect(screen.getByRole('navigation')).not.toHaveTextContent('private path')
    expect(screen.getByRole('button', { name: '取消章节分析' })).toBeEnabled()
    current = { ...ready(), task: task({ phase: 'committing', canCancel: false, updatedAt: '2026-11-09T00:00:02.000Z' }) }
    emit(current.task!); await tick()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '取消章节分析' })).not.toBeInTheDocument()
  })

  it('新匹配任务替换时，旧取消失败不污染新任务、也不能重开旧取消按钮', async () => {
    current = { ...ready(), task: task() }
    const pending = deferred<Awaited<ReturnType<CongReadApi['tasks']['cancel']>>>()
    cancel.mockReturnValueOnce(pending.promise)
    await open(); fireEvent.click(screen.getByRole('button', { name: '取消章节分析' }))
    current = { ...ready(), task: task({ id: 'analysis-new' }) }; emit(current.task!); await tick()
    expect(screen.getByRole('button', { name: '取消章节分析' })).toBeEnabled()
    await act(async () => pending.resolve({ ok: false, error: { code: 'CONFLICT', message: 'old' } }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取消章节分析' })); await settle()
    expect(cancel).toHaveBeenLastCalledWith({ taskId: 'analysis-new' })
  })

  it('同任务进度更新期间取消RPC失败仍可见，后续进度不清错，重试才清除', async () => {
    current = { ...ready(), task: task() }
    const pending = deferred<Awaited<ReturnType<CongReadApi['tasks']['cancel']>>>()
    cancel.mockReturnValueOnce(pending.promise)
    await open(); fireEvent.click(screen.getByRole('button', { name: '取消章节分析' }))
    current = { ...ready(), task: task({ completedUnits: 50, updatedAt: '2026-11-09T00:00:02.000Z' }) }
    emit(current.task!); await tick()
    await act(async () => pending.resolve({ ok: false, error: { code: 'STORAGE_FAILED', message: 'fixture' } }))
    await settle()
    expect(screen.getByRole('alert')).toHaveTextContent('取消章节分析失败')
    current = { ...ready(), task: task({ completedUnits: 75, updatedAt: '2026-11-09T00:00:03.000Z' }) }
    emit(current.task!); await tick()
    expect(screen.getByRole('alert')).toHaveTextContent('取消章节分析失败')
    fireEvent.click(screen.getByRole('button', { name: '取消章节分析' })); await settle()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(cancel).toHaveBeenCalledTimes(2)
  })

  it('取消先把用户焦点交给常驻关闭按钮，提交导致聚焦按钮移除也保留焦点', async () => {
    current = { ...ready(), task: task() }
    await open()
    const close = screen.getByRole('button', { name: '关闭目录' })
    const button = screen.getByRole('button', { name: '取消章节分析' }); button.focus(); fireEvent.click(button)
    expect(close).toHaveFocus()
    // If a user focuses the pending control via assistive technology, removal must remain safe.
    current = { ...ready(), task: task({ id: 'analysis-new' }) }; emit(current.task!); await tick()
    screen.getByRole('button', { name: '取消章节分析' }).focus()
    current = { ...ready(), task: task({ id: 'analysis-new', canCancel: false, phase: 'committing' }) }
    emit(current.task!); await tick()
    expect(close).toHaveFocus()
  })

  it('关闭后取消响应与任务通知无效并清理订阅及定时器', async () => {
    current = { ...ready(), task: task() }
    const pending = deferred<Awaited<ReturnType<CongReadApi['tasks']['cancel']>>>()
    cancel.mockReturnValueOnce(pending.promise)
    const view = await open(); fireEvent.click(screen.getByRole('button', { name: '取消章节分析' }))
    emit(); view.unmount()
    await act(async () => pending.resolve({ ok: false, error: { code: 'CONFLICT', message: 'old' } }))
    taskListener([task({ id: 'after-close' })]); await tick()
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(status).toHaveBeenCalledTimes(1)
  })
})

describe('当前章跟随不干扰阅读或目录浏览', () => {
  it('前言null、自然位置更新、EOF、未加载当前项均来自locate，跟随不补齐长目录', async () => {
    current = ready(20_000)
    const position = positionSource()
    const navigate = vi.fn().mockResolvedValue(null)
    await open(position.source, navigate)
    expect(screen.getByRole('status', { name: '当前章节' })).toHaveTextContent('前言或章节之外')
    const first = screen.getByRole('button', { name: chapter(0).title })
    const list = screen.getByTestId('chapter-list-scroll'); list.scrollTop = 88; first.focus()
    locate.mockResolvedValueOnce(located(chapter(0)))
    position.move(15); await tick()
    expect(first).toHaveAttribute('aria-current', 'location')
    expect(first).toHaveFocus(); expect(list.scrollTop).toBe(88)
    locate.mockResolvedValueOnce(located(chapter(19_999)))
    position.move(500_000); await tick()
    expect(locate).toHaveBeenLastCalledWith(expect.objectContaining({ contentHash: hash,
      locator: { schemaVersion: 1, format: 'txt', offset: 500_000 } }))
    expect(screen.getByRole('status', { name: '当前章节' })).toHaveTextContent(chapter(19_999).title)
    expect(first).not.toHaveAttribute('aria-current')
    fireEvent.click(screen.getByRole('button', { name: '跳转到当前章起点' })); await settle()
    expect(navigate).toHaveBeenCalledWith(chapter(19_999), 'rev-1', expect.any(Function))
    expect(pages).toHaveBeenCalledTimes(1)
    expect(screen.getAllByRole('button').length).toBeLessThan(20)
  })

  it('旧scroll回包即使新请求尚未发也被同步位置判定拒绝，密集位置只查最新', async () => {
    const old = deferred<ChapterLocateResponse>()
    locate.mockReturnValueOnce(old.promise).mockResolvedValue(located(chapter(1)))
    const position = positionSource()
    await open(position.source)
    position.move(10); position.move(20); position.move(40)
    expect(locate).toHaveBeenCalledTimes(1)
    await act(async () => old.resolve(located(chapter(0))))
    expect(screen.getByRole('status', { name: '当前章节' })).not.toHaveTextContent(chapter(0).title)
    await tick()
    expect(locate).toHaveBeenCalledTimes(2)
    expect(locate.mock.calls[1][0].locator.offset).toBe(40)
    expect(screen.getByRole('status', { name: '当前章节' })).toHaveTextContent(chapter(1).title)
    expect(window.congRead.updateProgress).toBeUndefined()
  })

  it('修订更新后旧locate不写入新目录，定位绑定正文摘要且只请求新修订一次', async () => {
    const old = deferred<ChapterLocateResponse>()
    locate.mockReturnValueOnce(old.promise).mockResolvedValue(located(chapter(1), 'rev-2'))
    const position = positionSource(10)
    await open(position.source)
    current = { ...ready(), facts: { ...ready().facts, revision: 'rev-2' } as ChapterStatus['facts'] }
    emit(); await tick()
    await act(async () => old.resolve(located(chapter(0))))
    expect(screen.getByRole('status', { name: '当前章节' })).toHaveTextContent(chapter(1).title)
    expect(locate).toHaveBeenCalledTimes(2)
    expect(locate.mock.calls[1][0]).toMatchObject({ revision: 'rev-2', contentHash: hash })
    expect(pages).toHaveBeenCalledTimes(2)
  })

  it('定位失败可手动重试，卸载清除位置监听和定时器，迟到定位不复活面板', async () => {
    locate.mockResolvedValueOnce({ ok: false, error: { code: 'CONFLICT', message: 'old' } })
      .mockResolvedValueOnce(located(chapter(0)))
    const position = positionSource(10)
    const view = await open(position.source)
    expect(screen.getByText('无法确认当前章节，可重新加载目录。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重新加载目录' })); await settle()
    expect(screen.getByRole('status', { name: '当前章节' })).toHaveTextContent(chapter(0).title)
    position.move(40); view.unmount(); await tick()
    expect(position.listeners.size).toBe(0)
    expect(locate).toHaveBeenCalledTimes(2)
  })

  it('相同位置重复通知去重，空目录不请求locate也没有当前项', async () => {
    const position = positionSource(10)
    await open(position.source)
    act(() => { for (const listener of position.listeners) { listener(); listener() } })
    await tick()
    expect(locate).toHaveBeenCalledTimes(1)
    current = ready(0); emit(); await tick()
    expect(screen.getByRole('status', { name: '当前章节' })).toHaveTextContent('当前书籍没有可用章节')
    expect(screen.queryByRole('button', { name: '跳转到当前章起点' })).not.toBeInTheDocument()
    expect(locate).toHaveBeenCalledTimes(1)
  })

  it('切书后旧status、locate和流回调都失效，A→B→A也不接受旧会话', async () => {
    const oldLocate = deferred<ChapterLocateResponse>()
    locate.mockReturnValueOnce(oldLocate.promise).mockResolvedValue(located(chapter(1)))
    const position = positionSource(10)
    const view = await open(position.source)
    const oldListener = taskListener
    const second = '22222222-2222-4222-8222-222222222222'
    current = { ...ready(), bookId: second }
    view.rerender(<ChapterPanel bookId={second} positionSource={position.source} onClose={vi.fn()} onNavigate={vi.fn()} />)
    await settle()
    expect(locate).toHaveBeenCalledTimes(1)
    const pageCalls = pages.mock.calls.length, statusCalls = status.mock.calls.length
    oldListener([task({ id: 'stale-book' })]); await tick()
    expect(status).toHaveBeenCalledTimes(statusCalls)
    expect(pages).toHaveBeenCalledTimes(pageCalls)
    current = ready()
    position.move(40, { session: 3 })
    view.rerender(<ChapterPanel bookId={bookId} positionSource={position.source} onClose={vi.fn()} onNavigate={vi.fn()} />)
    await settle()
    await act(async () => oldLocate.resolve(located(chapter(0))))
    expect(screen.getByRole('status', { name: '当前章节' })).toHaveTextContent(chapter(1).title)
    expect(screen.getByRole('status', { name: '当前章节' })).not.toHaveTextContent(chapter(0).title)
  })
})
