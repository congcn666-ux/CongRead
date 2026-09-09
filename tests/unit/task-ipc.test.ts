// @vitest-environment node
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electronMock = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  return {
    handlers, listeners,
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      if (handlers.has(channel)) throw new Error('duplicate handler')
      handlers.set(channel, handler)
    }),
    removeHandler: vi.fn((channel: string) => { handlers.delete(channel) }),
    on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      const channelListeners = listeners.get(channel) ?? new Set()
      channelListeners.add(listener); listeners.set(channel, channelListeners)
    }),
    removeListener: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      listeners.get(channel)?.delete(listener)
    }),
  }
})

vi.mock('electron', () => ({ ipcMain: {
  handle: electronMock.handle, removeHandler: electronMock.removeHandler,
  on: electronMock.on, removeListener: electronMock.removeListener,
} }))

import { V1_IPC_CHANNELS } from '../../src/shared/ipc'
import { isTaskSnapshotsEvent } from '../../src/shared/validation'
import { registerTaskIpc } from '../../src/main/ipc/register-task-ipc'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import { TaskCoordinator, type TaskExecutionContext } from '../../src/main/services/tasks/coordinator'

type FakeFrame = { url: string; send: ReturnType<typeof vi.fn>; isDestroyed: ReturnType<typeof vi.fn> }
type FakeContents = EventEmitter & { id: number; mainFrame: FakeFrame }
const revocations: Array<() => void> = []
const mainBundleDirectory = path.resolve('C:/congread/.vite/build')
const rendererName = 'main_window'
const rendererUrl = pathToFileURL(path.join(mainBundleDirectory,
  '../renderer/' + rendererName + '/index.html')).href

const clock = () => { let tick = 0; return () => new Date(Date.UTC(2026, 8, 3, 0, 0, tick++)).toISOString() }
const flush = async (turns = 8) => { for (let index = 0; index < turns; index += 1) await Promise.resolve() }
const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}
function surface(id: number, url = rendererUrl, trusted = true) {
  const frame: FakeFrame = { url, send: vi.fn(), isDestroyed: vi.fn(() => false) }
  const contents = Object.assign(new EventEmitter(), { id, mainFrame: frame }) as FakeContents
  if (trusted) revocations.push(trustIpcWebContents(contents as never, {
    mainBundleDirectory,
    rendererName,
  }))
  return { contents, frame, event: { sender: contents, senderFrame: frame } }
}
function emit(channel: string, ...args: unknown[]): void {
  for (const listener of [...(electronMock.listeners.get(channel) ?? [])]) listener(...args)
}

let dispose: (() => void) | null = null
beforeEach(() => {
  electronMock.handlers.clear(); electronMock.listeners.clear()
  electronMock.handle.mockClear(); electronMock.removeHandler.mockClear()
  electronMock.on.mockClear(); electronMock.removeListener.mockClear()
})
afterEach(() => { dispose?.(); dispose = null; for (const revoke of revocations.splice(0)) revoke(); vi.useRealTimers() })

describe('任务订阅式 IPC', () => {
  it('只接受可信主 frame，初始快照定向发送且同 frame 重订阅不叠加', async () => {
    const coordinator = new TaskCoordinator({ now: clock() })
    coordinator.enqueue({ id: 'existing', type: 'import', execute: () => undefined })
    dispose = registerTaskIpc(coordinator)
    const trusted = surface(1)
    const forgedFrame = { ...trusted.frame, send: vi.fn() }
    emit(V1_IPC_CHANNELS.tasks.subscribe, { sender: trusted.contents, senderFrame: forgedFrame },
      { subscriptionId: 'forged' })
    const evilFile = surface(2, 'file:///C:/evil/index.html', false)
    emit(V1_IPC_CHANNELS.tasks.subscribe, evilFile.event, { subscriptionId: 'evil-file' })
    expect(forgedFrame.send).not.toHaveBeenCalled(); expect(evilFile.frame.send).not.toHaveBeenCalled()

    emit(V1_IPC_CHANNELS.tasks.subscribe, trusted.event, { subscriptionId: 'sub-1' })
    expect(trusted.frame.send).toHaveBeenCalledTimes(1)
    const firstEvent = trusted.frame.send.mock.calls[0]![1]
    expect(isTaskSnapshotsEvent(firstEvent)).toBe(true)
    expect(firstEvent).toMatchObject({ subscriptionId: 'sub-1', snapshots: [{ id: 'existing', state: 'queued' }] })
    emit(V1_IPC_CHANNELS.tasks.subscribe, trusted.event, { subscriptionId: 'sub-2' })
    expect(trusted.frame.send).toHaveBeenCalledTimes(2)
    await flush()
    const laterEvents = trusted.frame.send.mock.calls.slice(2)
    expect(laterEvents.length).toBeGreaterThan(0)
    expect(laterEvents.every(([, payload]) => payload.subscriptionId === 'sub-2')).toBe(true)
  })

  it('开发模式只信任配置的 HTTP(S) origin，并拒绝非法开发协议', () => {
    const coordinator = new TaskCoordinator({ now: clock() })
    dispose = registerTaskIpc(coordinator)
    const development = surface(1, 'http://127.0.0.1:5173/reader', false)
    revocations.push(trustIpcWebContents(development.contents as never, {
      mainBundleDirectory,
      rendererName,
      devServerUrl: 'http://127.0.0.1:5173/',
    }))
    emit(V1_IPC_CHANNELS.tasks.subscribe, development.event, { subscriptionId: 'development' })
    expect(development.frame.send).toHaveBeenCalledTimes(1)

    const invalid = surface(2, 'file:///C:/evil/index.html', false)
    expect(() => trustIpcWebContents(invalid.contents as never, {
      mainBundleDirectory,
      rendererName,
      devServerUrl: 'file:///C:/evil/index.html',
    })).toThrow('Invalid trusted IPC location')
    emit(V1_IPC_CHANNELS.tasks.subscribe, invalid.event, { subscriptionId: 'invalid' })
    expect(invalid.frame.send).not.toHaveBeenCalled()
  })

  it('多个 Renderer 相互隔离，send 失败仅清理对应订阅', () => {
    const coordinator = new TaskCoordinator({ now: clock() })
    dispose = registerTaskIpc(coordinator)
    const first = surface(1), second = surface(2)
    emit(V1_IPC_CHANNELS.tasks.subscribe, first.event, { subscriptionId: 'first' })
    emit(V1_IPC_CHANNELS.tasks.subscribe, second.event, { subscriptionId: 'second' })
    first.frame.send.mockImplementationOnce(() => { throw new Error('renderer gone') })
    coordinator.enqueue({ id: 'task-1', type: 'backup', execute: () => undefined })
    expect(first.frame.send).toHaveBeenCalledTimes(2)
    expect(second.frame.send).toHaveBeenCalledTimes(2)
    coordinator.enqueue({ id: 'task-2', type: 'restore', execute: () => undefined })
    expect(first.frame.send).toHaveBeenCalledTimes(2)
    expect(second.frame.send).toHaveBeenCalledTimes(3)
  })

  it.each(['destroyed', 'render-process-gone', 'did-start-navigation'])(
    '%s 自动清理订阅和待发送 timer',
    async (lifecycleEvent) => {
      vi.useFakeTimers(); vi.setSystemTime(0)
      const coordinator = new TaskCoordinator({ now: clock() })
      dispose = registerTaskIpc(coordinator)
      const target = surface(1)
      emit(V1_IPC_CHANNELS.tasks.subscribe, target.event, { subscriptionId: 'lifecycle' })
      target.contents.emit(lifecycleEvent)
      const calls = target.frame.send.mock.calls.length
      coordinator.enqueue({ id: `after-${lifecycleEvent}`, type: 'backup', execute: () => undefined })
      await flush(); await vi.advanceTimersByTimeAsync(200)
      expect(target.frame.send).toHaveBeenCalledTimes(calls)
      expect(target.contents.listenerCount('destroyed')).toBe(0)
      expect(target.contents.listenerCount('render-process-gone')).toBe(0)
      expect(target.contents.listenerCount('did-start-navigation')).toBe(0)
    },
  )

  it('普通进度至少 100ms 合并为最新全量，阶段与终态立即旁路并清除旧 pending', async () => {
    vi.useFakeTimers(); vi.setSystemTime(0)
    const coordinator = new TaskCoordinator({ now: clock() }), gate = deferred()
    let context!: TaskExecutionContext
    dispose = registerTaskIpc(coordinator, { throttleMs: 100, now: Date.now })
    const target = surface(1)
    emit(V1_IPC_CHANNELS.tasks.subscribe, target.event, { subscriptionId: 'throttle' })
    coordinator.enqueue({ id: 'progress', type: 'index', totalUnits: 3, execute: async (runnerContext) => {
      context = runnerContext; await gate.promise
    } })
    await flush()
    const afterRunning = target.frame.send.mock.calls.length
    expect(context.reportProgress({ completedUnits: 1 })).toBe(true)
    expect(context.reportProgress({ completedUnits: 2 })).toBe(true)
    expect(target.frame.send).toHaveBeenCalledTimes(afterRunning)
    await vi.advanceTimersByTimeAsync(99); expect(target.frame.send).toHaveBeenCalledTimes(afterRunning)
    await vi.advanceTimersByTimeAsync(1)
    expect(target.frame.send.mock.lastCall?.[1].snapshots[0]).toMatchObject({ state: 'running', completedUnits: 2 })
    expect(context.reportProgress({ completedUnits: 3 })).toBe(true)
    const beforePhase = target.frame.send.mock.calls.length
    expect(context.enterCommit()).toBe(true)
    expect(target.frame.send).toHaveBeenCalledTimes(beforePhase + 1)
    gate.resolve(); await flush()
    expect(target.frame.send.mock.lastCall?.[1].snapshots[0]).toMatchObject({ state: 'succeeded', phase: 'finished' })
    const afterTerminal = target.frame.send.mock.calls.length
    await vi.advanceTimersByTimeAsync(200)
    expect(target.frame.send).toHaveBeenCalledTimes(afterTerminal)
  })

  it('cancel invoke 严格区分非法、未知、不可取消、成功及不可信来源', () => {
    const coordinator = new TaskCoordinator({ now: clock() })
    dispose = registerTaskIpc(coordinator)
    const target = surface(1)
    const handler = electronMock.handlers.get(V1_IPC_CHANNELS.tasks.cancel)!
    expect(handler(target.event, { taskId: 'task', extra: true })).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(handler(target.event, { taskId: 'missing' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    coordinator.enqueue({ id: 'queued', type: 'import', execute: () => undefined })
    expect(handler(target.event, { taskId: 'queued' })).toEqual({ ok: true, value: { accepted: true } })
    expect(handler(target.event, { taskId: 'queued' })).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    coordinator.enqueue({ id: 'internal', type: 'import', execute: () => undefined })
    vi.spyOn(coordinator, 'cancel').mockImplementationOnce(() => { throw new Error('C:\\secret.txt') })
    const internal = handler(target.event, { taskId: 'internal' })
    expect(internal).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    expect(JSON.stringify(internal)).not.toContain('secret')
    const subframe = { ...target.frame }
    expect(() => handler({ sender: target.contents, senderFrame: subframe }, { taskId: 'queued' }))
      .toThrow('Rejected untrusted IPC sender')
  })

  it('可信来源的恶意 payload 校验异常被隔离且无协调器或发送副作用', () => {
    const coordinator = new TaskCoordinator({ now: clock() })
    const list = vi.spyOn(coordinator, 'list')
    const get = vi.spyOn(coordinator, 'get')
    const cancel = vi.spyOn(coordinator, 'cancel')
    dispose = registerTaskIpc(coordinator)
    list.mockClear(); get.mockClear(); cancel.mockClear()
    const target = surface(1)
    const throwingProxy = new Proxy({}, {
      ownKeys: () => { throw new Error('C:\\secret.txt') },
    })
    const poisonedSubscription = Object.defineProperty({}, 'subscriptionId', {
      enumerable: true,
      get: () => { throw new Error('C:\\secret.txt') },
    })

    emit(V1_IPC_CHANNELS.tasks.subscribe, target.event, throwingProxy)
    emit(V1_IPC_CHANNELS.tasks.subscribe, target.event, poisonedSubscription)
    emit(V1_IPC_CHANNELS.tasks.unsubscribe, target.event, throwingProxy)
    emit(V1_IPC_CHANNELS.tasks.unsubscribe, target.event, poisonedSubscription)
    expect(list).not.toHaveBeenCalled()
    expect(target.frame.send).not.toHaveBeenCalled()

    const handler = electronMock.handlers.get(V1_IPC_CHANNELS.tasks.cancel)!
    expect(handler(target.event, throwingProxy)).toMatchObject({
      ok: false, error: { code: 'INVALID_REQUEST' },
    })
    const poisonedCancel = Object.defineProperty({}, 'taskId', {
      enumerable: true,
      get: () => { throw new Error('C:\\secret.txt') },
    })
    expect(handler(target.event, poisonedCancel)).toMatchObject({
      ok: false, error: { code: 'INVALID_REQUEST' },
    })
    expect(get).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
  })

  it('显式退订精确匹配且 disposer 幂等，重复注册失败后可重新注册', () => {
    const coordinator = new TaskCoordinator({ now: clock() }), target = surface(1)
    dispose = registerTaskIpc(coordinator)
    expect(() => registerTaskIpc(coordinator)).toThrow('Task IPC already registered')
    emit(V1_IPC_CHANNELS.tasks.subscribe, target.event, { subscriptionId: 'current' })
    emit(V1_IPC_CHANNELS.tasks.unsubscribe, target.event, { subscriptionId: 'stale' })
    coordinator.enqueue({ id: 'still-subscribed', type: 'backup', execute: () => undefined })
    expect(target.frame.send).toHaveBeenCalledTimes(2)
    emit(V1_IPC_CHANNELS.tasks.unsubscribe, target.event, { subscriptionId: 'current' })
    const calls = target.frame.send.mock.calls.length
    coordinator.enqueue({ id: 'unsubscribed', type: 'backup', execute: () => undefined })
    expect(target.frame.send).toHaveBeenCalledTimes(calls)
    dispose(); dispose(); dispose = null
    expect(electronMock.handlers.has(V1_IPC_CHANNELS.tasks.cancel)).toBe(false)
    const disposeAgain = registerTaskIpc(new TaskCoordinator({ now: clock() }))
    disposeAgain()
  })

  it('注册首个 handler 冲突时保留他人 handler，清理冲突后可重试', () => {
    const existingHandler = vi.fn()
    electronMock.handlers.set(V1_IPC_CHANNELS.tasks.cancel, existingHandler)
    expect(() => registerTaskIpc(new TaskCoordinator({ now: clock() })))
      .toThrow('duplicate handler')
    expect(electronMock.handlers.get(V1_IPC_CHANNELS.tasks.cancel)).toBe(existingHandler)
    expect(electronMock.removeHandler).not.toHaveBeenCalled()

    electronMock.handlers.delete(V1_IPC_CHANNELS.tasks.cancel)
    const retryDispose = registerTaskIpc(new TaskCoordinator({ now: clock() }))
    expect(electronMock.handlers.has(V1_IPC_CHANNELS.tasks.cancel)).toBe(true)
    retryDispose()
  })
})
