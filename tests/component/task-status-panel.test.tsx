import { readFileSync } from 'node:fs'
import path from 'node:path'
import { StrictMode } from 'react'
import { act, render, renderHook, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { TaskSnapshot, TaskType } from '../../src/shared/domain'
import type { CongReadV1Api, TaskCancelResponse } from '../../src/shared/ipc'
import { createTaskSnapshot, transitionTask } from '../../src/main/services/tasks/state-machine'
import { TaskStatusPanel } from '../../src/renderer/features/tasks/TaskStatusPanel'
import { useTaskStatus } from '../../src/renderer/features/tasks/useTaskStatus'

type TaskApi = CongReadV1Api['tasks']
type Listener = Parameters<TaskApi['subscribe']>[0]

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function fakeTaskApi(initial?: readonly TaskSnapshot[]) {
  const active = new Set<Listener>(), callbacks: Listener[] = [], unsubscribers: ReturnType<typeof vi.fn>[] = []
  const cancel = vi.fn<TaskApi['cancel']>().mockResolvedValue({ ok: true, value: { accepted: true } })
  const subscribe = vi.fn<TaskApi['subscribe']>((listener) => {
    callbacks.push(listener); active.add(listener)
    if (initial) listener(initial)
    const unsubscribe = vi.fn(() => { active.delete(listener) })
    unsubscribers.push(unsubscribe)
    return unsubscribe
  })
  return {
    api: { cancel, subscribe } satisfies TaskApi,
    cancel,
    subscribe,
    callbacks,
    unsubscribers,
    active,
    emit: (snapshots: readonly TaskSnapshot[]) => { for (const listener of [...active]) listener(snapshots) },
  }
}

function running(id: string, type: TaskType, totalUnits: number | null = null, completedUnits = 0): TaskSnapshot {
  let snapshot = createTaskSnapshot({ id, type, totalUnits, createdAt: '2026-09-09T00:00:00.000Z' })
  snapshot = transitionTask(snapshot, { type: 'start', at: '2026-09-09T00:00:01.000Z' })
  if (completedUnits > 0) snapshot = transitionTask(snapshot, {
    type: 'update-progress', completedUnits, at: '2026-09-09T00:00:02.000Z',
  })
  return snapshot
}

describe('TaskStatusPanel', () => {
  it('接收订阅期间同步发出的首个快照', () => {
    const source = fakeTaskApi([running('sync-initial', 'index', 8, 2)])
    render(<TaskStatusPanel taskApi={source.api} />)
    expect(screen.getByText('建立索引')).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: '建立索引进度' })).toHaveAttribute('aria-valuenow', '25')
  })

  it('初始空列表不占布局并在卸载时幂等退订', () => {
    const source = fakeTaskApi([])
    const { unmount } = render(<TaskStatusPanel taskApi={source.api} />)
    expect(screen.queryByRole('region', { name: '后台任务' })).not.toBeInTheDocument()
    expect(source.subscribe).toHaveBeenCalledOnce()
    unmount(); unmount()
    expect(source.unsubscribers[0]).toHaveBeenCalledOnce()
    expect(source.active.size).toBe(0)
  })

  it('显示活跃与最近终态、确定和不确定进度，并只映射稳定错误码', () => {
    const source = fakeTaskApi()
    render(<TaskStatusPanel taskApi={source.api} />)
    const queued = createTaskSnapshot({ id: 'private-queued-id', type: 'import', totalUnits: 0,
      createdAt: '2026-09-09T00:00:00.000Z' })
    const progressing = running('private-running-id', 'index', 4, 2)
    const cancelling = transitionTask(running('private-cancelling-id', 'thumbnail'), {
      type: 'request-cancel', at: '2026-09-09T00:00:03.000Z',
    })
    let succeeded = running('private-success-id', 'backup')
    succeeded = transitionTask(succeeded, { type: 'succeed', at: '2026-09-09T00:00:04.000Z' })
    let failed = running('private-failed-id', 'restore')
    failed = transitionTask(failed, { type: 'update-progress', completedUnits: 0,
      message: String.raw`C:\private\book.txt`, at: '2026-09-09T00:00:05.000Z' })
    failed = transitionTask(failed, { type: 'fail', errorCode: 'WORKER_FAILED',
      at: '2026-09-09T00:00:06.000Z' })
    const cancelled = transitionTask(createTaskSnapshot({ id: 'private-cancelled-id', type: 'analyze',
      createdAt: '2026-09-09T00:00:07.000Z' }), { type: 'request-cancel', at: '2026-09-09T00:00:08.000Z' })
    act(() => source.emit([queued, progressing, cancelling, succeeded, failed, cancelled]))

    expect(screen.getByRole('region', { name: '后台任务' })).toHaveClass('task-status-panel')
    expect(screen.getByRole('list').children).toHaveLength(6)
    expect(screen.getByText('等待中 · 等待开始')).toBeInTheDocument()
    expect(screen.getByText('正在取消 · 处理中')).toBeInTheDocument()
    expect(screen.getByText('已完成 · 已结束')).toBeInTheDocument()
    expect(screen.getByText('失败 · 已结束')).toBeInTheDocument()
    expect(screen.getByText('已取消 · 已结束')).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: '建立索引进度' })).toHaveAttribute('aria-valuenow', '50')
    const zeroTotal = screen.getByRole('progressbar', { name: '导入进度' })
    expect(zeroTotal).toHaveAttribute('aria-valuenow', '0')
    expect(zeroTotal).toHaveAttribute('aria-valuetext', '0%')
    expect(zeroTotal).not.toHaveClass('task-progress-indeterminate')
    const unknown = screen.getByRole('progressbar', { name: '生成封面进度' })
    expect(unknown).not.toHaveAttribute('aria-valuenow')
    expect(unknown).toHaveAttribute('aria-valuetext', '进度未知')
    expect(unknown).toHaveClass('task-progress-indeterminate')
    const completedUnknown = screen.getByRole('progressbar', { name: '创建备份进度' })
    expect(completedUnknown).toHaveClass('task-progress-terminal')
    expect(completedUnknown).not.toHaveClass('task-progress-indeterminate')
    expect(completedUnknown).toHaveAttribute('aria-valuenow', '100')
    const failedUnknown = screen.getByRole('progressbar', { name: '恢复备份进度' })
    expect(failedUnknown).toHaveClass('task-progress-terminal')
    expect(failedUnknown).not.toHaveClass('task-progress-indeterminate')
    expect(failedUnknown).not.toHaveAttribute('aria-valuenow')
    expect(failedUnknown).toHaveAttribute('aria-valuetext', '失败')
    const cancelledUnknown = screen.getByRole('progressbar', { name: '章节分析进度' })
    expect(cancelledUnknown).toHaveClass('task-progress-terminal')
    expect(cancelledUnknown).toHaveAttribute('aria-valuetext', '已取消')
    expect(screen.getByText('后台处理失败，请重试。')).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('private-failed-id')
    expect(document.body.textContent).not.toContain(String.raw`C:\private\book.txt`)
    expect(screen.getByRole('status')).not.toHaveTextContent('50')
  })

  it('零总量始终使用确定性进度且仅成功终态显示 100%', () => {
    const source = fakeTaskApi()
    render(<TaskStatusPanel taskApi={source.api} />)
    const queued = createTaskSnapshot({ id: 'zero-queued', type: 'import', totalUnits: 0,
      createdAt: '2026-09-09T00:00:00.000Z' })
    let failed = running('zero-failed', 'restore', 0)
    failed = transitionTask(failed, { type: 'fail', errorCode: 'WORKER_FAILED',
      at: '2026-09-09T00:00:03.000Z' })
    const cancelled = transitionTask(createTaskSnapshot({ id: 'zero-cancelled', type: 'analyze', totalUnits: 0,
      createdAt: '2026-09-09T00:00:04.000Z' }), { type: 'request-cancel', at: '2026-09-09T00:00:05.000Z' })
    let succeeded = running('zero-succeeded', 'backup', 0)
    succeeded = transitionTask(succeeded, { type: 'succeed', at: '2026-09-09T00:00:06.000Z' })
    act(() => source.emit([queued, failed, cancelled, succeeded]))

    for (const label of ['导入进度', '恢复备份进度', '章节分析进度']) {
      const progress = screen.getByRole('progressbar', { name: label })
      expect(progress).toHaveAttribute('aria-valuenow', '0')
      expect(progress).toHaveAttribute('aria-valuetext', '0%')
      expect(progress).not.toHaveClass('task-progress-indeterminate')
    }
    const completed = screen.getByRole('progressbar', { name: '创建备份进度' })
    expect(completed).toHaveAttribute('aria-valuenow', '100')
    expect(completed).toHaveAttribute('aria-valuetext', '100%')
    expect(completed).not.toHaveClass('task-progress-indeterminate')
  })

  it('live region 只播报状态、阶段和安全错误，不随数值进度洪泛', () => {
    const source = fakeTaskApi()
    render(<TaskStatusPanel taskApi={source.api} />)
    let task = running('live-phase', 'import', 10, 2)
    act(() => source.emit([task]))
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('导入：进行中，处理中')
    expect(status).not.toHaveTextContent('20')
    task = transitionTask(task, { type: 'enter-commit', at: '2026-09-09T00:00:03.000Z' })
    act(() => source.emit([task]))
    expect(status).toHaveTextContent('导入：进行中，正在安全写入')
    expect(screen.queryByRole('button', { name: '取消导入任务' })).not.toBeInTheDocument()
  })

  it('键盘取消立即禁用并去重，成功后由 Main 终态快照移除按钮', async () => {
    const source = fakeTaskApi(), gate = deferred<TaskCancelResponse>()
    source.cancel.mockReturnValue(gate.promise)
    render(<TaskStatusPanel taskApi={source.api} />)
    const task = createTaskSnapshot({ id: 'cancel-me', type: 'reencode',
      createdAt: '2026-09-09T00:00:00.000Z' })
    act(() => source.emit([task]))
    const button = screen.getByRole('button', { name: '取消转换编码任务' })
    button.focus()
    await userEvent.keyboard('{Enter}{Space}')
    expect(source.cancel).toHaveBeenCalledOnce()
    expect(button).toBeDisabled()
    expect(button).toHaveTextContent('取消中…')
    await act(async () => { gate.resolve({ ok: true, value: { accepted: true } }); await gate.promise })
    expect(button).toBeDisabled()

    const terminal = transitionTask(task, { type: 'request-cancel', at: '2026-09-09T00:00:01.000Z' })
    act(() => source.emit([terminal]))
    expect(screen.queryByRole('button', { name: '取消转换编码任务' })).not.toBeInTheDocument()
  })

  it('取消失败使用安全文案且迟到失败不会覆盖新的终态快照', async () => {
    const source = fakeTaskApi()
    source.cancel.mockResolvedValueOnce({
      ok: false, error: { code: 'CONFLICT', message: 'C:\private\raw-message.txt' },
    })
    render(<TaskStatusPanel taskApi={source.api} />)
    const first = createTaskSnapshot({ id: 'conflict', type: 'analyze',
      createdAt: '2026-09-09T00:00:00.000Z' })
    act(() => source.emit([first]))
    await userEvent.click(screen.getByRole('button', { name: '取消章节分析任务' }))
    expect(await screen.findByText('任务状态已变化，当前无法取消。')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('任务状态已变化，当前无法取消。')
    expect(document.body.textContent).not.toContain('raw-message')

    const gate = deferred<TaskCancelResponse>()
    source.cancel.mockReturnValueOnce(gate.promise)
    const second = createTaskSnapshot({ id: 'late-error', type: 'import',
      createdAt: '2026-09-09T00:00:02.000Z' })
    act(() => source.emit([second]))
    await userEvent.click(screen.getByRole('button', { name: '取消导入任务' }))
    const terminal = transitionTask(second, { type: 'request-cancel', at: '2026-09-09T00:00:03.000Z' })
    act(() => source.emit([terminal]))
    await act(async () => { gate.resolve({ ok: false, error: {
      code: 'INTERNAL_ERROR', message: 'D:\secret.txt',
    } }); await gate.promise })
    expect(screen.queryByText('取消任务失败，请稍后重试。')).not.toBeInTheDocument()
    expect(document.body.textContent).not.toContain('secret.txt')
  })

  it('忽略不可取消快照，并将取消调用异常映射为安全错误', async () => {
    const source = fakeTaskApi()
    const { result } = renderHook(() => useTaskStatus(source.api))
    const terminal = transitionTask(running('already-finished', 'backup'), {
      type: 'succeed', at: '2026-09-09T00:00:03.000Z',
    })
    act(() => source.emit([terminal]))
    await act(async () => result.current.cancel(terminal.id))
    expect(source.cancel).not.toHaveBeenCalled()

    const active = running('cancel-throws', 'restore')
    act(() => source.emit([active]))
    source.cancel.mockRejectedValueOnce(new Error(String.raw`C:\private\cancel.txt`))
    await act(async () => result.current.cancel(active.id))
    expect(result.current.cancelErrors.get(active.id)).toBe('取消任务失败，请稍后重试。')
    expect([...result.current.cancelErrors.values()].join(' ')).not.toContain('cancel.txt')
  })

  it('订阅同步异常显示安全提示，不泄露底层错误', () => {
    let captured: Listener | undefined
    const api: TaskApi = {
      cancel: vi.fn(),
      subscribe: vi.fn((listener) => {
        captured = listener
        throw new Error('C:\private\subscription.txt')
      }),
    }
    render(<TaskStatusPanel taskApi={api} />)
    expect(screen.getByText('无法获取后台任务状态，请稍后重试。')).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('subscription.txt')
    act(() => captured?.([running('failed-subscription-callback', 'backup')]))
    expect(screen.queryByText('创建备份')).not.toBeInTheDocument()
  })

  it('StrictMode 始终只有一个活跃订阅，旧回调与卸载后迟到回调均被忽略', () => {
    const source = fakeTaskApi()
    const { unmount } = render(<StrictMode><TaskStatusPanel taskApi={source.api} /></StrictMode>)
    expect(source.subscribe).toHaveBeenCalledTimes(2)
    expect(source.unsubscribers[0]).toHaveBeenCalledOnce()
    expect(source.active.size).toBe(1)
    const oldTask = createTaskSnapshot({ id: 'old-callback', type: 'backup',
      createdAt: '2026-09-09T00:00:00.000Z' })
    act(() => source.callbacks[0]?.([oldTask]))
    expect(screen.queryByText('创建备份')).not.toBeInTheDocument()
    act(() => source.callbacks[1]?.([oldTask]))
    expect(screen.getByText('创建备份')).toBeInTheDocument()
    unmount()
    expect(source.active.size).toBe(0)
    expect(source.unsubscribers[1]).toHaveBeenCalledOnce()
    expect(() => source.callbacks[1]?.([])).not.toThrow()
  })

  it('样式契约提供变量化浅深主题、窄屏、高对比、可见焦点与减少动画', () => {
    const css = readFileSync(path.resolve('src/renderer/styles/app.css'), 'utf8')
    expect(css).toMatch(/\.task-status-panel\s*\{[^}]*background:\s*var\(--color-surface\)/)
    expect(css).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme\]\)\s*\{\s*color-scheme:\s*dark/)
    expect(css).toMatch(/forced-colors:\s*active/)
    expect(css).toMatch(/max-width:\s*820px/)
    expect(css).toMatch(/task-cancel-button[^}]*min-height:\s*44px/s)
    expect(css).toMatch(/:focus-visible\s*\{[^}]*outline:\s*var\(--focus-width\) solid var\(--color-focus\)/)
    expect(css).toMatch(/prefers-reduced-motion:\s*reduce/)
    expect(css).toMatch(/prefers-reduced-motion:[\s\S]*task-progress-indeterminate span[^}]*animation:\s*none/)
  })
})
