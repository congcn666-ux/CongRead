import { describe, expect, it, vi } from 'vitest'
import { DuplicateTaskIdError, TaskCoordinator, TaskCoordinatorInputError,
  TaskCoordinatorShuttingDownError } from '../../src/main/services/tasks/coordinator'

const flush = async (turns = 8) => { for (let index = 0; index < turns; index += 1) await Promise.resolve() }
const clock = () => {
  let tick = 0
  return () => new Date(Date.UTC(2026, 8, 3, 0, 0, tick++)).toISOString()
}
const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

describe('TaskCoordinator', () => {
  it('以 FIFO 顺序调度并遵守并发上限', async () => {
    const coordinator = new TaskCoordinator({ capacity: 2, now: clock() })
    const gates = [deferred(), deferred(), deferred()]
    const starts: string[] = []
    let active = 0, peak = 0
    for (let index = 0; index < 3; index += 1) coordinator.enqueue({ id: `task-${index}`, type: 'analyze',
      execute: async () => { starts.push(`task-${index}`); active += 1; peak = Math.max(peak, active)
        await gates[index].promise; active -= 1 } })
    await flush(); expect(starts).toEqual(['task-0', 'task-1']); expect(peak).toBe(2)
    gates[0].resolve(); await flush(); expect(starts).toEqual(['task-0', 'task-1', 'task-2'])
    gates[1].resolve(); gates[2].resolve(); await flush()
    expect(coordinator.list().map(({ state }) => state)).toEqual(['succeeded', 'succeeded', 'succeeded'])
  })

  it('同步与异步失败使用安全稳定信息且不阻断后续任务', async () => {
    const coordinator = new TaskCoordinator({ now: clock() })
    const executed: string[] = []
    coordinator.enqueue({ id: 'sync-failure', type: 'import', execute: () => { throw new Error('C:\\secret.txt') } })
    coordinator.enqueue({ id: 'async-failure', type: 'index', execute: () => Promise.reject(new Error('private stack')) })
    coordinator.enqueue({ id: 'success', type: 'backup', execute: () => { executed.push('success') } })
    await flush(20)
    expect(executed).toEqual(['success'])
    for (const id of ['sync-failure', 'async-failure']) expect(coordinator.get(id)).toMatchObject({
      state: 'failed', errorCode: 'WORKER_FAILED', message: '任务执行失败' })
    expect(JSON.stringify(coordinator.list())).not.toContain('secret')
    expect(JSON.stringify(coordinator.list())).not.toContain('private stack')
  })

  it('同化异常 thenable 并继续清空队列', async () => {
    const coordinator = new TaskCoordinator({ now: clock() })
    coordinator.enqueue({ id: 'thenable', type: 'thumbnail', execute: () => Object.defineProperty({}, 'then', {
      get() { throw new Error('sensitive getter') } }) })
    coordinator.enqueue({ id: 'next', type: 'restore', execute: () => undefined })
    await flush(16)
    expect(coordinator.get('thenable')).toMatchObject({ state: 'failed', errorCode: 'WORKER_FAILED' })
    expect(coordinator.get('next')?.state).toBe('succeeded')
  })

  it('真实 Promise 的恶意 constructor getter 不会永久占用执行槽', async () => {
    const coordinator = new TaskCoordinator({ capacity: 1, now: clock() })
    const poisoned = Promise.resolve()
    Object.defineProperty(poisoned, 'constructor', { get() { throw new Error('private constructor') } })
    coordinator.enqueue({ id: 'poisoned-promise', type: 'thumbnail', execute: () => poisoned })
    coordinator.enqueue({ id: 'after-poison', type: 'backup', execute: () => undefined })
    await flush(16)
    expect(coordinator.get('poisoned-promise')).toMatchObject({ state: 'failed', errorCode: 'WORKER_FAILED' })
    expect(coordinator.get('after-poison')?.state).toBe('succeeded')
  })

  it('直接注册拒绝处理器，不因 constructor 二次读取产生未处理拒绝', async () => {
    const coordinator = new TaskCoordinator({ capacity: 1, now: clock() })
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const poisoned = Promise.reject(new Error('secret rejection'))
      let constructorReads = 0
      Object.defineProperty(poisoned, 'constructor', { configurable: true, get() {
        constructorReads += 1
        if (constructorReads === 1) return Promise
        throw new Error('secret constructor')
      } })
      coordinator.enqueue({ id: 'rejected-poison', type: 'thumbnail', execute: () => poisoned })
      coordinator.enqueue({ id: 'after-rejection', type: 'backup', execute: () => undefined })
      await flush(16)
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      expect(coordinator.get('rejected-poison')).toMatchObject({ state: 'failed', errorCode: 'WORKER_FAILED',
        message: '任务执行失败' })
      expect(coordinator.get('after-rejection')?.state).toBe('succeeded')
      expect(JSON.stringify(coordinator.list())).not.toContain('secret')
      expect(unhandled).not.toHaveBeenCalled()
      expect(constructorReads).toBe(1)
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('发布排队、运行、进度和终态快照，并立即发布冻结初始列表', async () => {
    const coordinator = new TaskCoordinator({ now: clock() })
    const gate = deferred(), seen: Array<readonly string[]> = []
    coordinator.enqueue({ id: 'progress', type: 'reencode', totalUnits: 2, execute: async ({ reportProgress }) => {
      expect(reportProgress({ completedUnits: 1, message: '处理中' })).toBe(true); await gate.promise
    } })
    const unsubscribe = coordinator.subscribe((snapshots) => {
      expect(Object.isFrozen(snapshots)).toBe(true)
      expect(snapshots.every(Object.isFrozen)).toBe(true)
      seen.push(snapshots.map(({ state, completedUnits }) => `${state}:${completedUnits}`))
    })
    await flush(); gate.resolve(); await flush(); unsubscribe()
    expect(seen.map((states) => states[0])).toEqual(['queued:0', 'running:0', 'running:1', 'succeeded:2'])
  })

  it('隔离监听器异常，支持重入订阅和幂等退订', async () => {
    const coordinator = new TaskCoordinator({ now: clock() })
    const stable = vi.fn(), late = vi.fn()
    let removeLate: () => void = () => undefined
    coordinator.subscribe(() => { throw new Error('listener secret') })
    coordinator.subscribe((snapshots) => {
      stable(snapshots)
      if (snapshots.length === 1 && late.mock.calls.length === 0) removeLate = coordinator.subscribe(late)
      else removeLate()
    })
    coordinator.enqueue({ id: 'task', type: 'backup', execute: () => undefined })
    await flush(); removeLate(); removeLate()
    expect(coordinator.get('task')?.state).toBe('succeeded')
    expect(stable).toHaveBeenCalled(); expect(late).toHaveBeenCalledTimes(1)
  })

  it('拒绝非法输入和任何状态的重复 id，且不改变旧任务', async () => {
    expect(() => new TaskCoordinator({ capacity: 0 })).toThrow(TaskCoordinatorInputError)
    expect(() => new TaskCoordinator({ capacity: 1.5 })).toThrow(TaskCoordinatorInputError)
    const coordinator = new TaskCoordinator({ now: clock() })
    expect(() => coordinator.enqueue({ id: '../bad', type: 'import', execute: () => undefined })).toThrow(TaskCoordinatorInputError)
    expect(() => coordinator.enqueue({ id: 'bad-total', type: 'import', totalUnits: -1, execute: () => undefined })).toThrow(TaskCoordinatorInputError)
    const poisoned = Object.defineProperty({ type: 'import', execute: () => undefined }, 'id', {
      get() { throw new Error('C:\\private-path') }
    })
    expect(() => coordinator.enqueue(poisoned as never)).toThrow(TaskCoordinatorInputError)
    expect(coordinator.list()).toEqual([])
    coordinator.enqueue({ id: 'same', type: 'import', execute: () => undefined })
    const before = coordinator.get('same')
    expect(() => coordinator.enqueue({ id: 'same', type: 'backup', execute: () => undefined })).toThrow(DuplicateTaskIdError)
    expect(coordinator.get('same')).toEqual(before)
    await flush()
    expect(() => coordinator.enqueue({ id: 'same', type: 'backup', execute: () => undefined })).toThrow(DuplicateTaskIdError)
  })

  it('非法进度等待 runner 实际结束才释放槽，且不会卡住后续队列', async () => {
    const coordinator = new TaskCoordinator({ capacity: 1, now: clock() })
    const gate = deferred(), starts: string[] = []
    let late!: (update: { completedUnits: number }) => boolean
    coordinator.enqueue({ id: 'invalid-progress', type: 'analyze', totalUnits: 2, execute: async ({ reportProgress }) => {
      starts.push('invalid-progress'); late = reportProgress
      expect(reportProgress({ completedUnits: 3 })).toBe(false)
      await gate.promise
    } })
    coordinator.enqueue({ id: 'following', type: 'analyze', execute: () => { starts.push('following') } })
    await flush()
    expect(starts).toEqual(['invalid-progress'])
    expect(coordinator.get('invalid-progress')?.state).toBe('running')
    expect(coordinator.get('following')?.state).toBe('queued')
    gate.resolve(); await flush(16)
    expect(coordinator.get('invalid-progress')).toMatchObject({ state: 'failed', errorCode: 'WORKER_FAILED' })
    const terminal = coordinator.get('invalid-progress')
    expect(late({ completedUnits: 1 })).toBe(false)
    expect(coordinator.get('invalid-progress')).toEqual(terminal)
    expect(coordinator.get('following')?.state).toBe('succeeded')
    expect(starts).toEqual(['invalid-progress', 'following'])
  })

  it('同步 runner 逻辑返回后关闭 reporter，晚到微任务不能改写成功结果', async () => {
    const coordinator = new TaskCoordinator({ now: clock() })
    let lateResult: boolean | undefined
    coordinator.enqueue({ id: 'late-progress', type: 'analyze', execute: ({ reportProgress }) => {
      queueMicrotask(() => { lateResult = reportProgress({ completedUnits: 1 }) })
    } })
    await flush()
    expect(lateResult).toBe(false)
    expect(coordinator.get('late-progress')).toMatchObject({ state: 'succeeded', completedUnits: 0 })
  })

  it('空协调器可查询和订阅，列表顺序确定且时钟不会倒退', async () => {
    const values = ['2026-09-03T00:00:02.000Z', '2026-09-03T00:00:01.000Z', '2026-09-03T00:00:03.000Z']
    const coordinator = new TaskCoordinator({ capacity: 1, now: () => values.shift() ?? '2026-09-03T00:00:03.000Z' })
    const initial = vi.fn(); const unsubscribe = coordinator.subscribe(initial)
    expect(initial).toHaveBeenCalledWith(Object.freeze([])); expect(coordinator.list()).toEqual([]); expect(coordinator.get('missing')).toBeNull()
    coordinator.enqueue({ id: 'first', type: 'backup', execute: () => undefined })
    coordinator.enqueue({ id: 'second', type: 'restore', execute: () => undefined })
    await flush(12); unsubscribe()
    expect(coordinator.list().map(({ id }) => id)).toEqual(['first', 'second'])
    const first = coordinator.get('first'), second = coordinator.get('second')
    expect(first?.createdAt).toBe('2026-09-03T00:00:02.000Z')
    expect(second?.createdAt).toBe('2026-09-03T00:00:02.000Z')
    expect(Date.parse(first?.startedAt ?? '')).toBeGreaterThanOrEqual(Date.parse(first?.createdAt ?? ''))
  })

  it('排队任务可立即取消且 runner 永不启动', async () => {
    const coordinator = new TaskCoordinator({ now: clock() }), execute = vi.fn()
    coordinator.enqueue({ id: 'queued-cancel', type: 'import', execute })
    expect(coordinator.cancel('queued-cancel')).toBe(true)
    expect(coordinator.cancel('queued-cancel')).toBe(false)
    await flush()
    expect(execute).not.toHaveBeenCalled()
    expect(coordinator.get('queued-cancel')).toMatchObject({ state: 'cancelled', errorCode: null, startedAt: null })
  })

  it('运行中取消只 abort 一次，AbortError settle 后转为 cancelled', async () => {
    const coordinator = new TaskCoordinator({ now: clock() })
    let signal!: AbortSignal; let aborts = 0
    const unhandled = vi.fn(); process.on('unhandledRejection', unhandled)
    try {
      coordinator.enqueue({ id: 'cooperative', type: 'analyze', execute: ({ signal: taskSignal }) => {
        signal = taskSignal
        return new Promise<void>((_resolve, reject) => taskSignal.addEventListener('abort', () => {
          aborts += 1; reject(taskSignal.reason)
        }, { once: true }))
      } })
      await flush()
      expect(coordinator.cancel('cooperative')).toBe(true)
      expect(coordinator.get('cooperative')?.state).toBe('cancelling')
      expect(coordinator.cancel('cooperative')).toBe(true)
      await flush(); await new Promise<void>((resolve) => setTimeout(resolve, 0))
      expect(aborts).toBe(1); expect(signal.aborted).toBe(true)
      expect(signal.reason).toMatchObject({ name: 'AbortError' })
      expect(String(signal.reason)).not.toContain('cooperative')
      expect(coordinator.get('cooperative')).toMatchObject({ state: 'cancelled', errorCode: null })
      expect(unhandled).not.toHaveBeenCalled()
    } finally { process.off('unhandledRejection', unhandled) }
  })

  it('取消已受理时忽略 runner 成功或普通失败，并在实际 settle 后推进队列', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const coordinator = new TaskCoordinator({ capacity: 1, now: clock() })
      const gate = deferred(), starts: string[] = []
      coordinator.enqueue({ id: `ignored-${outcome}`, type: 'index', execute: async () => {
        starts.push('first'); await gate.promise
        if (outcome === 'reject') throw new Error('private ordinary failure')
      } })
      coordinator.enqueue({ id: `next-${outcome}`, type: 'backup', execute: () => { starts.push('next') } })
      await flush(); expect(coordinator.cancel(`ignored-${outcome}`)).toBe(true)
      await flush(); expect(starts).toEqual(['first'])
      expect(coordinator.get(`next-${outcome}`)?.state).toBe('queued')
      gate.resolve(); await flush(16)
      expect(coordinator.get(`ignored-${outcome}`)).toMatchObject({ state: 'cancelled', errorCode: null })
      expect(coordinator.get(`next-${outcome}`)?.state).toBe('succeeded')
      expect(starts).toEqual(['first', 'next'])
    }
  })

  it('进入提交或收尾后不可取消，阶段快照按状态机前进且晚到调用无效', async () => {
    const coordinator = new TaskCoordinator({ now: clock() }), gate = deferred()
    let context!: Parameters<Parameters<TaskCoordinator['enqueue']>[0]['execute']>[0]
    const phases: string[] = []
    coordinator.subscribe((snapshots) => { const task = snapshots[0]; if (task) phases.push(`${task.phase}:${task.canCancel}`) })
    coordinator.enqueue({ id: 'commit-boundary', type: 'backup', execute: async (taskContext) => {
      context = taskContext; await gate.promise
    } })
    await flush(); expect(context.enterCommit()).toBe(true)
    expect(coordinator.cancel('commit-boundary')).toBe(false)
    expect(context.signal.aborted).toBe(false)
    expect(context.enterCommit()).toBe(false)
    expect(context.enterFinalize()).toBe(true)
    expect(coordinator.cancel('commit-boundary')).toBe(false)
    expect(context.reportProgress({ completedUnits: 1 })).toBe(false)
    gate.resolve(); await flush()
    expect(coordinator.get('commit-boundary')?.state).toBe('succeeded')
    expect(context.enterFinalize()).toBe(false)
    expect(phases).toContain('committing:false'); expect(phases).toContain('finalizing:false')
  })

  it('不可中断提交和收尾仍可稳定失败且不会触发 abort', async () => {
    const coordinator = new TaskCoordinator({ capacity: 2, now: clock() })
    const signals: AbortSignal[] = []
    coordinator.enqueue({ id: 'commit-failure', type: 'backup', execute: ({ signal, enterCommit }) => {
      signals.push(signal); expect(enterCommit()).toBe(true); throw new Error('commit secret')
    } })
    coordinator.enqueue({ id: 'finalize-failure', type: 'restore', execute: ({ signal, enterFinalize }) => {
      signals.push(signal); expect(enterFinalize()).toBe(true); throw new Error('finalize secret')
    } })
    await flush()
    expect(coordinator.get('commit-failure')).toMatchObject({ state: 'failed', errorCode: 'WORKER_FAILED' })
    expect(coordinator.get('finalize-failure')).toMatchObject({ state: 'failed', errorCode: 'WORKER_FAILED' })
    expect(signals.every((signal) => !signal.aborted)).toBe(true)
    expect(JSON.stringify(coordinator.list())).not.toContain('secret')
  })

  it('取消与提交竞争由先发生者决定，取消优先于待处理进度失败', async () => {
    const coordinator = new TaskCoordinator({ capacity: 2, now: clock() })
    const cancelGate = deferred(), phaseGate = deferred()
    let cancelContext!: Parameters<Parameters<TaskCoordinator['enqueue']>[0]['execute']>[0]
    let phaseContext!: Parameters<Parameters<TaskCoordinator['enqueue']>[0]['execute']>[0]
    coordinator.enqueue({ id: 'cancel-wins', type: 'analyze', execute: async (context) => {
      cancelContext = context; expect(context.reportProgress({ completedUnits: -1 })).toBe(false); await cancelGate.promise
    } })
    coordinator.enqueue({ id: 'phase-wins', type: 'backup', execute: async (context) => {
      phaseContext = context; await phaseGate.promise
    } })
    await flush()
    expect(coordinator.cancel('cancel-wins')).toBe(true)
    expect(cancelContext.enterCommit()).toBe(false)
    expect(phaseContext.enterCommit()).toBe(true)
    expect(coordinator.cancel('phase-wins')).toBe(false)
    cancelGate.resolve(); phaseGate.resolve(); await flush(16)
    expect(coordinator.get('cancel-wins')?.state).toBe('cancelled')
    expect(coordinator.get('phase-wins')?.state).toBe('succeeded')
  })

  it('退出同步关闸并取消尚未启动的可重建任务，重复调用共享结果', async () => {
    const coordinator = new TaskCoordinator({ now: clock() }), execute = vi.fn()
    coordinator.enqueue({ id: 'queued-on-shutdown', type: 'import', execute })
    const first = coordinator.beginShutdown()
    const second = coordinator.beginShutdown()
    expect(second).toBe(first)
    let rejection: unknown
    try {
      coordinator.enqueue({ id: 'too-late', type: 'backup', execute: () => undefined })
    } catch (error) { rejection = error }
    expect(rejection).toBeInstanceOf(TaskCoordinatorShuttingDownError)
    expect(rejection).toMatchObject({ code: 'SHUTTING_DOWN' })
    expect(coordinator.get('queued-on-shutdown')).toMatchObject({ state: 'cancelled', startedAt: null })
    await flush()
    expect(execute).not.toHaveBeenCalled()
    await expect(first).resolves.toMatchObject({
      status: 'completed', snapshots: [{ id: 'queued-on-shutdown', state: 'cancelled' }],
    })
  })

  it('退出只 abort 一次计算任务并等待忽略取消的 runner 实际 settle', async () => {
    const coordinator = new TaskCoordinator({ now: clock() }), gate = deferred()
    let context!: Parameters<Parameters<TaskCoordinator['enqueue']>[0]['execute']>[0]
    let aborts = 0
    coordinator.enqueue({ id: 'ignores-shutdown', type: 'index', execute: async (taskContext) => {
      context = taskContext
      taskContext.signal.addEventListener('abort', () => { aborts += 1 }, { once: true })
      await gate.promise
    } })
    await flush()
    const completed = vi.fn()
    const shutdown = coordinator.beginShutdown()
    void shutdown.then(completed)
    expect(context.signal.aborted).toBe(true)
    expect(context.signal.reason).toMatchObject({ name: 'AbortError' })
    expect(coordinator.get('ignores-shutdown')?.state).toBe('cancelling')
    expect(context.enterCommit()).toBe(false)
    expect(coordinator.beginShutdown()).toBe(shutdown)
    await flush()
    expect(aborts).toBe(1); expect(completed).not.toHaveBeenCalled()
    gate.resolve(); await flush(16)
    await expect(shutdown).resolves.toMatchObject({ status: 'completed' })
    expect(coordinator.get('ignores-shutdown')?.state).toBe('cancelled')
    expect(completed).toHaveBeenCalledTimes(1)
  })

  it('退出绝不 abort 已进入提交或收尾的任务，并等待成功与失败终态', async () => {
    const coordinator = new TaskCoordinator({ capacity: 2, now: clock() })
    const commitGate = deferred(), finalizeGate = deferred()
    let commitContext!: Parameters<Parameters<TaskCoordinator['enqueue']>[0]['execute']>[0]
    let finalizeContext!: Parameters<Parameters<TaskCoordinator['enqueue']>[0]['execute']>[0]
    coordinator.enqueue({ id: 'critical-commit', type: 'backup', execute: async (context) => {
      commitContext = context; await commitGate.promise
    } })
    coordinator.enqueue({ id: 'critical-finalize', type: 'restore', execute: async (context) => {
      finalizeContext = context; await finalizeGate.promise; throw new Error('private restore failure')
    } })
    await flush()
    expect(commitContext.enterCommit()).toBe(true)
    expect(finalizeContext.enterFinalize()).toBe(true)
    const settled = vi.fn(), shutdown = coordinator.beginShutdown()
    void shutdown.then(settled)
    expect(commitContext.signal.aborted).toBe(false)
    expect(finalizeContext.signal.aborted).toBe(false)
    commitGate.resolve(); await flush(12)
    expect(coordinator.get('critical-commit')?.state).toBe('succeeded')
    expect(settled).not.toHaveBeenCalled()
    finalizeGate.resolve(); await flush(16)
    await expect(shutdown).resolves.toMatchObject({ status: 'completed' })
    expect(coordinator.get('critical-finalize')).toMatchObject({ state: 'failed', errorCode: 'WORKER_FAILED' })
    expect(settled).toHaveBeenCalledTimes(1)
  })

  it('调用方可停止等待忽略 abort 的任务，超时不伪造终态且迟到 settle 仍完成', async () => {
    vi.useFakeTimers()
    try {
      const coordinator = new TaskCoordinator({ now: clock() }), gate = deferred()
      coordinator.enqueue({ id: 'late-settle', type: 'thumbnail', execute: async () => { await gate.promise } })
      await flush()
      const controller = new AbortController()
      const removeListener = vi.spyOn(controller.signal, 'removeEventListener')
      const aborted = coordinator.waitForShutdown({ signal: controller.signal })
      controller.abort()
      await expect(aborted).resolves.toEqual({ status: 'aborted' })
      expect(removeListener).toHaveBeenCalled()

      const timedOut = coordinator.waitForShutdown({ timeoutMs: 100 })
      await vi.advanceTimersByTimeAsync(100)
      await expect(timedOut).resolves.toEqual({ status: 'timed-out' })
      expect(coordinator.get('late-settle')?.state).toBe('cancelling')
      expect(vi.getTimerCount()).toBe(0)

      gate.resolve(); await flush(16)
      await expect(coordinator.beginShutdown()).resolves.toMatchObject({ status: 'completed' })
      expect(coordinator.get('late-settle')?.state).toBe('cancelled')
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it('shutdown 先完成时清理外部 AbortSignal 监听和 timeout timer', async () => {
    vi.useFakeTimers()
    try {
      const coordinator = new TaskCoordinator({ now: clock() })
      const controller = new AbortController()
      const removeListener = vi.spyOn(controller.signal, 'removeEventListener')
      const result = coordinator.waitForShutdown({ signal: controller.signal, timeoutMs: 1_000 })
      await expect(result).resolves.toMatchObject({ status: 'completed' })
      expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
      expect(vi.getTimerCount()).toBe(0)
      controller.abort()
      await expect(result).resolves.toMatchObject({ status: 'completed' })
    } finally { vi.useRealTimers() }
  })
})
