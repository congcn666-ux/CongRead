// @vitest-environment node
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import { MAX_SERIALIZED_TASK_SNAPSHOT_BYTES, serializeTaskSnapshot, type TaskSnapshot } from '../../src/shared/domain'
import { V1_IPC_CHANNELS } from '../../src/shared/ipc'
import { isTaskSnapshotsEvent, MAX_TASK_SNAPSHOTS_EVENT_BYTES } from '../../src/shared/validation'
import { registerTaskIpc } from '../../src/main/ipc/register-task-ipc'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import {
  TaskCoordinator,
  TaskCoordinatorShuttingDownError,
  MAX_RETAINED_TASK_SNAPSHOTS,
  type TaskExecutionContext,
} from '../../src/main/services/tasks/coordinator'
import { installTaskShutdownLifecycle } from '../../src/main/services/tasks/shutdown-lifecycle'

// Only Electron's process transport and application/window surfaces are replaced.
// Requests and responses still pass through the production validators and bridges.
const electronMock = vi.hoisted(() => {
  type Listener = (event: unknown, payload: unknown) => void
  const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>()
  const mainListeners = new Map<string, Set<Listener>>()
  const rendererListeners = new Map<string, Set<Listener>>()
  const transport = {
    handlers, mainListeners, rendererListeners,
    mainEvent: null as unknown,
    exposeInMainWorld: vi.fn<(name: string, api: unknown) => void>(),
    deliverToRenderer(channel: string, payload: unknown): void {
      for (const listener of [...(rendererListeners.get(channel) ?? [])]) {
        listener({}, structuredClone(payload))
      }
    },
  }
  return {
    ...transport,
    ipcMain: {
      handle(channel: string, handler: (event: unknown, payload: unknown) => unknown): void {
        if (handlers.has(channel)) throw new Error('Duplicate IPC handler')
        handlers.set(channel, handler)
      },
      removeHandler(channel: string): void { handlers.delete(channel) },
      on(channel: string, listener: Listener): void {
        const listeners = mainListeners.get(channel) ?? new Set<Listener>()
        listeners.add(listener); mainListeners.set(channel, listeners)
      },
      removeListener(channel: string, listener: Listener): void { mainListeners.get(channel)?.delete(listener) },
    },
    ipcRenderer: {
      async invoke(channel: string, payload: unknown): Promise<unknown> {
        const handler = handlers.get(channel)
        if (!handler) throw new Error('Missing IPC handler')
        return structuredClone(await handler(electronMock.mainEvent, structuredClone(payload)))
      },
      send(channel: string, payload: unknown): void {
        for (const listener of [...(mainListeners.get(channel) ?? [])]) {
          listener(electronMock.mainEvent, structuredClone(payload))
        }
      },
      on(channel: string, listener: Listener): void {
        const listeners = rendererListeners.get(channel) ?? new Set<Listener>()
        listeners.add(listener); rendererListeners.set(channel, listeners)
      },
      removeListener(channel: string, listener: Listener): void { rendererListeners.get(channel)?.delete(listener) },
    },
  }
})

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electronMock.exposeInMainWorld },
  ipcMain: electronMock.ipcMain,
  ipcRenderer: electronMock.ipcRenderer,
}))

const mainBundleDirectory = path.resolve('C:/congread/.vite/build')
const rendererName = 'main_window'
const rendererUrl = pathToFileURL(path.join(mainBundleDirectory, '../renderer/main_window/index.html')).href
const cleanup: Array<() => void> = []
const flush = async () => { for (let turn = 0; turn < 12; turn += 1) await Promise.resolve() }
const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}
const clock = () => {
  let tick = 0
  return () => new Date(Date.UTC(2026, 8, 3, 0, 0, 0, tick++)).toISOString()
}

function windowSurface(id: number) {
  const frame = {
    url: rendererUrl,
    isDestroyed: vi.fn(() => false),
    send: vi.fn((channel: string, payload: unknown) => electronMock.deliverToRenderer(channel, payload)),
  }
  const contents = Object.assign(new EventEmitter(), { id, mainFrame: frame })
  electronMock.mainEvent = { sender: contents, senderFrame: frame }
  const revoke = trustIpcWebContents(contents as never, { mainBundleDirectory, rendererName })
  cleanup.push(revoke)
  return { frame, contents, revoke }
}

async function preloadApi(): Promise<CongReadApi> {
  // A fresh module represents a fresh isolated renderer/preload context.
  vi.resetModules()
  electronMock.exposeInMainWorld.mockClear()
  await import('../../src/preload/index')
  const exposed = electronMock.exposeInMainWorld.mock.lastCall
  if (!exposed || exposed[0] !== 'congRead') throw new Error('Preload did not expose the API')
  return exposed[1] as CongReadApi
}

function observe(api: CongReadApi) {
  const events: Array<readonly TaskSnapshot[]> = []
  const listener = vi.fn((snapshots: readonly TaskSnapshot[]) => { events.push(snapshots) })
  const unsubscribe = api.tasks.subscribe(listener)
  cleanup.push(unsubscribe)
  return {
    events, listener, unsubscribe,
    latest: () => events.at(-1) ?? [],
  }
}

function attachIpc(coordinator: TaskCoordinator) {
  const dispose = registerTaskIpc(coordinator, { now: Date.now })
  cleanup.push(dispose)
  return dispose
}

function fakeApp() { return Object.assign(new EventEmitter(), { quit: vi.fn() }) }
function requestQuit(app: ReturnType<typeof fakeApp>) {
  const event = { preventDefault: vi.fn() }
  app.emit('before-quit', event)
  return event
}
function snapshotStates(snapshots: readonly TaskSnapshot[]) {
  return snapshots.map(({ id, state }) => [id, state])
}
function listenerCount(listeners: Map<string, Set<(event: unknown, payload: unknown) => void>>) {
  return [...listeners.values()].reduce((total, values) => total + values.size, 0)
}

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(0)
  electronMock.handlers.clear()
  electronMock.mainListeners.clear()
  electronMock.rendererListeners.clear()
})
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose()
  expect(electronMock.handlers.size).toBe(0)
  expect(listenerCount(electronMock.mainListeners)).toBe(0)
  expect(listenerCount(electronMock.rendererListeners)).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
  vi.useRealTimers()
})

describe('后台任务跨 Main、IPC、Preload 与退出生命周期集成', () => {
  it('最坏合法字段填满近期窗口时仍满足 IPC 预算且可继续推送终态', async () => {
    const coordinator = new TaskCoordinator({ capacity: MAX_RETAINED_TASK_SNAPSHOTS,
      now: () => '+275760-09-13T00:00:00.000Z' })
    attachIpc(coordinator)
    const target = windowSurface(1), api = await preloadApi(), gate = deferred()
    let latest: readonly TaskSnapshot[] = []
    cleanup.push(api.tasks.subscribe((snapshots) => { latest = snapshots }))
    const message = '\ud800'.repeat(500)
    for (let index = 0; index < MAX_RETAINED_TASK_SNAPSHOTS; index += 1) {
      const id = String(index).padStart(3, '0') + 'x'.repeat(125)
      coordinator.enqueue({ id, type: 'thumbnail', totalUnits: Number.MAX_SAFE_INTEGER, execute: async (context) => {
        context.reportProgress({ completedUnits: Number.MAX_SAFE_INTEGER, message })
        await gate.promise
      } })
    }
    await flush(); await vi.advanceTimersByTimeAsync(100)
    expect(latest).toHaveLength(MAX_RETAINED_TASK_SNAPSHOTS)
    expect(latest.every((snapshot) => snapshot.message === message && snapshot.state === 'running')).toBe(true)
    expect(latest.every((snapshot) => new TextEncoder().encode(serializeTaskSnapshot(snapshot)).byteLength <=
      MAX_SERIALIZED_TASK_SNAPSHOT_BYTES)).toBe(true)
    const worstEnvelope = { schemaVersion: 1, subscriptionId: 's'.repeat(128), snapshots: latest }
    expect(isTaskSnapshotsEvent(worstEnvelope)).toBe(true)
    expect(new TextEncoder().encode(JSON.stringify(worstEnvelope)).byteLength).toBeLessThan(MAX_TASK_SNAPSHOTS_EVENT_BYTES)
    target.frame.send.mockClear()
    gate.resolve(); await flush()
    expect(latest.every((snapshot) => snapshot.state === 'succeeded')).toBe(true)
    expect(latest).toEqual(coordinator.list())
    expect(target.frame.send).toHaveBeenCalled()
    expect(target.contents.listenerCount('destroyed')).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('连续超过 1000 个任务后 IPC 订阅仍推送当前快照并保留近期结果', async () => {
    const coordinator = new TaskCoordinator({ now: clock() })
    attachIpc(coordinator)
    const target = windowSurface(1), api = await preloadApi()
    let latest: readonly TaskSnapshot[] = [], delivered = 0
    cleanup.push(api.tasks.subscribe((snapshots) => { latest = snapshots; delivered += 1 }))
    const total = 1005
    for (let index = 0; index < total; index += 1) {
      coordinator.enqueue({ id: `sequential-${index}`, type: 'index', totalUnits: 1, execute: () => undefined })
      await flush()
      expect(latest.at(-1)).toMatchObject({ id: `sequential-${index}`, state: 'succeeded' })
      expect(latest.length).toBeLessThanOrEqual(MAX_RETAINED_TASK_SNAPSHOTS)
      target.frame.send.mockClear()
    }
    expect(delivered).toBe(1 + total * 3)
    expect(latest).toEqual(coordinator.list())
    expect(latest[0]?.id).toBe(`sequential-${total - MAX_RETAINED_TASK_SNAPSHOTS}`)
    expect(coordinator.get('sequential-0')).toBeNull()
    expect(target.contents.listenerCount('destroyed')).toBe(1)
    expect(listenerCount(electronMock.rendererListeners)).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
  }, 30_000)

  it('真实队列遵守并发与 FIFO，单项失败继续调度，Renderer 收到安全完整终态', async () => {
    const coordinator = new TaskCoordinator({ capacity: 2, now: clock() })
    attachIpc(coordinator); windowSurface(1)
    const renderer = observe(await preloadApi())
    const gates = [deferred(), deferred(), deferred(), deferred()]
    const starts: string[] = []
    let active = 0, maximumActive = 0
    for (let index = 0; index < gates.length; index += 1) {
      coordinator.enqueue({ id: `batch-${index}`, type: 'import', totalUnits: 2, execute: async (context) => {
        starts.push(`batch-${index}`); active += 1; maximumActive = Math.max(active, maximumActive)
        try {
          context.reportProgress({ completedUnits: 1 })
          await gates[index]!.promise
          if (index === 1) throw new Error('private-book-body C:\\private\\source.txt')
          expect(context.enterCommit()).toBe(true)
          expect(context.reportProgress({ completedUnits: 2 })).toBe(true)
        } finally { active -= 1 }
      } })
    }
    await flush()
    expect(starts).toEqual(['batch-0', 'batch-1'])
    expect(snapshotStates(renderer.latest())).toEqual([
      ['batch-0', 'running'], ['batch-1', 'running'], ['batch-2', 'queued'], ['batch-3', 'queued'],
    ])
    gates[1]!.resolve(); await flush()
    expect(starts).toEqual(['batch-0', 'batch-1', 'batch-2'])
    expect(coordinator.get('batch-1')).toMatchObject({ state: 'failed', errorCode: 'WORKER_FAILED' })
    gates[0]!.resolve(); await flush()
    expect(starts).toEqual(['batch-0', 'batch-1', 'batch-2', 'batch-3'])
    gates[2]!.resolve(); gates[3]!.resolve(); await flush()
    expect(maximumActive).toBe(2); expect(active).toBe(0)
    expect(snapshotStates(renderer.latest())).toEqual([
      ['batch-0', 'succeeded'], ['batch-1', 'failed'], ['batch-2', 'succeeded'], ['batch-3', 'succeeded'],
    ])
    expect(renderer.latest()).toEqual(coordinator.list())
    expect(Object.isFrozen(renderer.latest())).toBe(true)
    expect(renderer.latest().every(Object.isFrozen)).toBe(true)
    expect(JSON.stringify(renderer.events)).not.toMatch(/private-book-body|source\.txt|C:\\/u)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('通过 Preload 取消排队和计算任务，等待 runner 清理后才释放执行槽', async () => {
    const coordinator = new TaskCoordinator({ now: clock() })
    attachIpc(coordinator); windowSurface(1)
    const api = await preloadApi(), renderer = observe(api), cleanupGate = deferred()
    let running!: TaskExecutionContext
    const queuedRunner = vi.fn(), nextRunner = vi.fn(), abort = vi.fn()
    coordinator.enqueue({ id: 'computing', type: 'analyze', totalUnits: 5, execute: async (context) => {
      running = context; context.signal.addEventListener('abort', abort, { once: true })
      await cleanupGate.promise
      context.signal.removeEventListener('abort', abort)
    } })
    coordinator.enqueue({ id: 'queued-cancel', type: 'index', execute: queuedRunner })
    coordinator.enqueue({ id: 'next', type: 'index', execute: nextRunner })
    await flush()
    await expect(api.tasks.cancel({ taskId: 'queued-cancel' })).resolves.toEqual({ ok: true, value: { accepted: true } })
    await expect(api.tasks.cancel({ taskId: 'computing' })).resolves.toEqual({ ok: true, value: { accepted: true } })
    expect(abort).toHaveBeenCalledOnce()
    expect(running.signal.aborted).toBe(true)
    expect(running.enterCommit()).toBe(false)
    expect(running.reportProgress({ completedUnits: 5 })).toBe(false)
    expect(coordinator.get('computing')).toMatchObject({ state: 'cancelling', finishedAt: null })
    expect(renderer.latest().find(({ id }) => id === 'computing')).toMatchObject({ state: 'cancelling', canCancel: false })
    expect(queuedRunner).not.toHaveBeenCalled(); expect(nextRunner).not.toHaveBeenCalled()
    cleanupGate.resolve(); await flush()
    expect(nextRunner).toHaveBeenCalledOnce()
    expect(queuedRunner).not.toHaveBeenCalled()
    expect(snapshotStates(renderer.latest())).toEqual([
      ['computing', 'cancelled'], ['queued-cancel', 'cancelled'], ['next', 'succeeded'],
    ])
    expect(renderer.latest()).toEqual(coordinator.list())
    await expect(api.tasks.cancel({ taskId: 'computing' })).resolves.toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
  })

  it('提交与收尾阶段的取消返回冲突，真实 runner 完成关键工作后才发布成功', async () => {
    const coordinator = new TaskCoordinator({ now: clock() })
    attachIpc(coordinator); windowSurface(1)
    const api = await preloadApi(), renderer = observe(api)
    const commitGate = deferred(), finalizeGate = deferred(), effects: string[] = []
    let context!: TaskExecutionContext
    coordinator.enqueue({ id: 'critical', type: 'restore', execute: async (runnerContext) => {
      context = runnerContext
      expect(context.enterCommit()).toBe(true)
      await commitGate.promise; effects.push('committed')
      expect(context.enterFinalize()).toBe(true)
      await finalizeGate.promise; effects.push('finalized')
    } })
    await flush()
    expect(renderer.latest()[0]).toMatchObject({ state: 'running', phase: 'committing', canCancel: false })
    await expect(api.tasks.cancel({ taskId: 'critical' })).resolves.toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(context.signal.aborted).toBe(false); expect(effects).toEqual([])
    commitGate.resolve(); await flush()
    expect(renderer.latest()[0]).toMatchObject({ state: 'running', phase: 'finalizing' })
    await expect(api.tasks.cancel({ taskId: 'critical' })).resolves.toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(context.signal.aborted).toBe(false); expect(effects).toEqual(['committed'])
    finalizeGate.resolve(); await flush()
    expect(effects).toEqual(['committed', 'finalized'])
    expect(renderer.latest()[0]).toMatchObject({ state: 'succeeded', phase: 'finished' })
  })

  it('退出停止接收任务、取消可重建计算，并等待关键提交和清理后按序关闭', async () => {
    const coordinator = new TaskCoordinator({ capacity: 2, now: clock() })
    const disposeIpc = attachIpc(coordinator), target = windowSurface(1)
    const renderer = observe(await preloadApi()), app = fakeApp(), order: string[] = []
    const commitGate = deferred(), finalizeGate = deferred(), computingGate = deferred()
    let critical!: TaskExecutionContext, computing!: TaskExecutionContext
    const queuedRunner = vi.fn()
    coordinator.enqueue({ id: 'commit-before-exit', type: 'backup', execute: async (context) => {
      critical = context; expect(context.enterCommit()).toBe(true)
      await commitGate.promise; order.push('commit')
      expect(context.enterFinalize()).toBe(true)
      await finalizeGate.promise; order.push('finalize')
    } })
    coordinator.enqueue({ id: 'compute-before-exit', type: 'index', execute: async (context) => {
      computing = context; await computingGate.promise; order.push('compute-cleanup')
    } })
    coordinator.enqueue({ id: 'queued-before-exit', type: 'thumbnail', execute: queuedRunner })
    await flush()
    const closeTaskIpc = vi.fn(() => { order.push('task-ipc'); disposeIpc() })
    const closeRepositories = vi.fn(() => { order.push('repositories') })
    const closeStorage = vi.fn(() => { order.push('storage') })
    cleanup.push(installTaskShutdownLifecycle(app as never, coordinator, { closeTaskIpc, closeRepositories, closeStorage }))
    expect(requestQuit(app).preventDefault).toHaveBeenCalledOnce()
    expect(requestQuit(app).preventDefault).toHaveBeenCalledOnce()
    expect(() => coordinator.enqueue({ id: 'too-late', type: 'import', execute: () => undefined }))
      .toThrow(TaskCoordinatorShuttingDownError)
    expect(computing.signal.aborted).toBe(true)
    expect(critical.signal.aborted).toBe(false)
    expect(queuedRunner).not.toHaveBeenCalled()
    expect(coordinator.get('queued-before-exit')).toMatchObject({ state: 'cancelled', startedAt: null })
    expect(closeTaskIpc).not.toHaveBeenCalled(); expect(app.quit).not.toHaveBeenCalled()
    computingGate.resolve(); commitGate.resolve(); await flush()
    expect(critical.signal.aborted).toBe(false)
    expect(coordinator.get('commit-before-exit')).toMatchObject({ state: 'running', phase: 'finalizing' })
    expect(closeTaskIpc).not.toHaveBeenCalled(); expect(app.quit).not.toHaveBeenCalled()
    finalizeGate.resolve(); await flush()
    expect(order.slice(-4)).toEqual(['finalize', 'task-ipc', 'repositories', 'storage'])
    expect(order).toContain('compute-cleanup'); expect(order).toContain('commit')
    expect(closeTaskIpc).toHaveBeenCalledOnce(); expect(closeRepositories).toHaveBeenCalledOnce()
    expect(closeStorage).toHaveBeenCalledOnce(); expect(app.quit).toHaveBeenCalledOnce()
    expect(snapshotStates(renderer.latest())).toEqual([
      ['commit-before-exit', 'succeeded'], ['compute-before-exit', 'cancelled'], ['queued-before-exit', 'cancelled'],
    ])
    expect(app.listenerCount('before-quit')).toBe(0)
    expect(target.contents.eventNames()).toEqual([])
    expect(electronMock.handlers.size).toBe(0)
    expect(listenerCount(electronMock.mainListeners)).toBe(0)
  })

  it('Renderer 刷新清理旧进度 timer 与窗口监听，新 Preload 即时恢复 Main 当前快照', async () => {
    const coordinator = new TaskCoordinator({ now: clock() })
    attachIpc(coordinator)
    const target = windowSurface(1), gate = deferred()
    const oldRenderer = observe(await preloadApi())
    let context!: TaskExecutionContext
    coordinator.enqueue({ id: 'survives-renderer-refresh', type: 'index', totalUnits: 4, execute: async (runnerContext) => {
      context = runnerContext; await gate.promise
    } })
    await flush()
    expect(context.reportProgress({ completedUnits: 2 })).toBe(true)
    expect(vi.getTimerCount()).toBe(1)
    const oldCalls = oldRenderer.listener.mock.calls.length
    target.contents.emit('did-start-navigation')
    expect(vi.getTimerCount()).toBe(0)
    expect(target.contents.eventNames()).toEqual([])
    oldRenderer.unsubscribe()
    expect(listenerCount(electronMock.rendererListeners)).toBe(0)
    const refreshed = observe(await preloadApi())
    expect(refreshed.latest()).toEqual(coordinator.list())
    expect(refreshed.latest()[0]).toMatchObject({ state: 'running', completedUnits: 2 })
    expect(target.contents.listenerCount('did-start-navigation')).toBe(1)
    expect(target.contents.listenerCount('destroyed')).toBe(1)
    expect(target.contents.listenerCount('render-process-gone')).toBe(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(oldRenderer.listener).toHaveBeenCalledTimes(oldCalls)
    expect(refreshed.listener).toHaveBeenCalledOnce()
    gate.resolve(); await flush()
    expect(refreshed.latest()[0]).toMatchObject({ state: 'succeeded', completedUnits: 4 })
    refreshed.unsubscribe()
    expect(target.contents.eventNames()).toEqual([])
    expect(listenerCount(electronMock.rendererListeners)).toBe(0)
  })

  it('旧应用显式卸载后新协调器可重新注册，旧 timer、runner 与退出回调不污染新会话', async () => {
    const oldCoordinator = new TaskCoordinator({ now: clock() })
    const disposeOldIpc = attachIpc(oldCoordinator), oldWindow = windowSurface(1)
    const oldRenderer = observe(await preloadApi()), oldApp = fakeApp(), oldGate = deferred()
    const oldResources = { closeTaskIpc: vi.fn(), closeRepositories: vi.fn(), closeStorage: vi.fn() }
    const disposeOldLifecycle = installTaskShutdownLifecycle(oldApp as never, oldCoordinator, oldResources)
    cleanup.push(disposeOldLifecycle)
    let oldContext!: TaskExecutionContext
    oldCoordinator.enqueue({ id: 'reused-after-restart', type: 'analyze', totalUnits: 3, execute: async (context) => {
      oldContext = context; await oldGate.promise
    } })
    await flush()
    expect(oldContext.reportProgress({ completedUnits: 1 })).toBe(true)
    expect(vi.getTimerCount()).toBe(1)
    const oldCalls = oldRenderer.listener.mock.calls.length
    disposeOldIpc(); disposeOldIpc()
    expect(vi.getTimerCount()).toBe(0)
    expect(oldWindow.contents.eventNames()).toEqual([])
    expect(listenerCount(electronMock.mainListeners)).toBe(0)
    oldRenderer.unsubscribe(); oldWindow.revoke()
    expect(requestQuit(oldApp).preventDefault).toHaveBeenCalledOnce()
    expect(oldContext.signal.aborted).toBe(true)
    disposeOldLifecycle(); disposeOldLifecycle()
    expect(oldApp.listenerCount('before-quit')).toBe(0)

    const freshCoordinator = new TaskCoordinator({ now: clock() })
    attachIpc(freshCoordinator)
    const freshWindow = windowSurface(2), freshRenderer = observe(await preloadApi()), freshGate = deferred()
    expect(freshRenderer.latest()).toEqual([])
    freshCoordinator.enqueue({ id: 'reused-after-restart', type: 'analyze', totalUnits: 1, execute: async () => freshGate.promise })
    await flush()
    expect(freshRenderer.latest()[0]).toMatchObject({ state: 'running', completedUnits: 0 })
    const freshCalls = freshRenderer.listener.mock.calls.length
    oldGate.resolve(); await flush(); await vi.advanceTimersByTimeAsync(200)
    expect(oldCoordinator.get('reused-after-restart')).toMatchObject({ state: 'cancelled' })
    expect(oldRenderer.listener).toHaveBeenCalledTimes(oldCalls)
    expect(freshRenderer.listener).toHaveBeenCalledTimes(freshCalls)
    expect(freshRenderer.latest()).toEqual(freshCoordinator.list())
    expect(oldApp.quit).not.toHaveBeenCalled()
    expect(oldResources.closeTaskIpc).not.toHaveBeenCalled()
    expect(oldResources.closeRepositories).not.toHaveBeenCalled()
    expect(oldResources.closeStorage).not.toHaveBeenCalled()
    expect(freshWindow.contents.listenerCount('destroyed')).toBe(1)
    freshGate.resolve(); await flush()
    expect(freshRenderer.latest()[0]).toMatchObject({ state: 'succeeded', completedUnits: 1 })
    expect(electronMock.handlers.size).toBe(1)
    expect(listenerCount(electronMock.mainListeners)).toBe(2)
    expect(listenerCount(electronMock.rendererListeners)).toBe(1)
    freshRenderer.unsubscribe()
    expect(freshWindow.contents.eventNames()).toEqual([])
  })
})
