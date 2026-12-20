// @vitest-environment node
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { TaskShutdownReport } from '../../src/main/services/tasks/coordinator'
import { installTaskShutdownLifecycle } from '../../src/main/services/tasks/shutdown-lifecycle'

const flush = async (turns = 8) => { for (let index = 0; index < turns; index += 1) await Promise.resolve() }

function deferredShutdown() {
  let resolve!: (report: TaskShutdownReport) => void
  const promise = new Promise<TaskShutdownReport>((done) => { resolve = done })
  return { promise, resolve }
}

function fakeApp() {
  const emitter = new EventEmitter()
  return Object.assign(emitter, { quit: vi.fn() })
}

function beforeQuit(app: ReturnType<typeof fakeApp>) {
  const event = { preventDefault: vi.fn() }
  app.emit('before-quit', event)
  return event
}

describe('Task shutdown application lifecycle', () => {
  it('首次退出同步阻止并共享 shutdown，安全完成后按序关闭且只真正退出一次', async () => {
    const app = fakeApp(), gate = deferredShutdown(), order: string[] = []
    const coordinator = { beginShutdown: vi.fn(() => { order.push('shutdown'); return gate.promise }) }
    const closeSearch = vi.fn(() => { order.push('search') })
    installTaskShutdownLifecycle(app as never, coordinator, {
      closeSearch,
      closeTaskIpc: vi.fn(() => { order.push('task-ipc') }),
      closeRepositories: vi.fn(() => { order.push('repositories') }),
      closeStorage: vi.fn(() => { order.push('storage') }),
    })

    const first = beforeQuit(app), concurrent = beforeQuit(app)
    expect(first.preventDefault).toHaveBeenCalledOnce()
    expect(concurrent.preventDefault).toHaveBeenCalledOnce()
    expect(coordinator.beginShutdown).toHaveBeenCalledOnce()
    expect(closeSearch).toHaveBeenCalledOnce()
    expect(order).toEqual(['search', 'shutdown'])
    expect(app.quit).not.toHaveBeenCalled()

    gate.resolve({ status: 'completed', snapshots: [] })
    await flush()
    expect(order).toEqual(['search', 'shutdown', 'task-ipc', 'repositories', 'storage'])
    expect(app.quit).toHaveBeenCalledOnce()
    expect(app.listenerCount('before-quit')).toBe(0)

    const reentry = beforeQuit(app)
    expect(reentry.preventDefault).not.toHaveBeenCalled()
    expect(order).toEqual(['search', 'shutdown', 'task-ipc', 'repositories', 'storage'])
    expect(coordinator.beginShutdown).toHaveBeenCalledOnce()
  })

  it('资源关闭异常彼此隔离且不会阻止后续关闭或最终退出', async () => {
    const app = fakeApp(), order: string[] = []
    const coordinator = { beginShutdown: vi.fn(() => Promise.resolve({
      status: 'completed' as const, snapshots: [],
    })) }
    installTaskShutdownLifecycle(app as never, coordinator, {
      closeSearch: vi.fn(() => { order.push('search'); throw new Error('private search failure') }),
      closeTaskIpc: vi.fn(() => { order.push('task-ipc'); throw new Error('private ipc failure') }),
      closeRepositories: vi.fn(() => { order.push('repositories'); throw new Error('private db failure') }),
      closeStorage: vi.fn(() => { order.push('storage') }),
    })
    beforeQuit(app); await flush()
    expect(order).toEqual(['search', 'task-ipc', 'repositories', 'storage'])
    expect(app.quit).toHaveBeenCalledOnce()
    expect(app.listenerCount('before-quit')).toBe(0)
  })

  it('显式卸载移除 before-quit 监听且不关闭仍在使用的资源', () => {
    const app = fakeApp(), closeTaskIpc = vi.fn(), closeRepositories = vi.fn(), closeStorage = vi.fn()
    const coordinator = { beginShutdown: vi.fn(() => Promise.resolve({
      status: 'completed' as const, snapshots: [],
    })) }
    const dispose = installTaskShutdownLifecycle(app as never, coordinator, {
      closeTaskIpc, closeRepositories, closeStorage,
    })
    expect(app.listenerCount('before-quit')).toBe(1)
    dispose(); dispose()
    expect(app.listenerCount('before-quit')).toBe(0)
    beforeQuit(app)
    expect(coordinator.beginShutdown).not.toHaveBeenCalled()
    expect(closeTaskIpc).not.toHaveBeenCalled()
    expect(closeRepositories).not.toHaveBeenCalled()
    expect(closeStorage).not.toHaveBeenCalled()
  })

  it('同步异常或拒绝会安全阻止本次退出且允许后续事件重试', async () => {
    const app = fakeApp(), gate = deferredShutdown(), closeTaskIpc = vi.fn()
    const closeRepositories = vi.fn(), closeStorage = vi.fn()
    const privateFailure = new Error('C:\\private\\shutdown.txt')
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const coordinator = { beginShutdown: vi.fn<() => Promise<TaskShutdownReport>>()
        .mockImplementationOnce(() => { throw privateFailure })
        .mockRejectedValueOnce(privateFailure)
        .mockReturnValueOnce(gate.promise) }
      installTaskShutdownLifecycle(app as never, coordinator, {
        closeTaskIpc, closeRepositories, closeStorage,
      })

      expect(() => beforeQuit(app)).not.toThrow()
      expect(() => beforeQuit(app)).not.toThrow()
      await flush()
      expect(unhandled).not.toHaveBeenCalled()
      expect(app.quit).not.toHaveBeenCalled()
      expect(closeTaskIpc).not.toHaveBeenCalled()

      const retry = beforeQuit(app)
      expect(retry.preventDefault).toHaveBeenCalledOnce()
      expect(coordinator.beginShutdown).toHaveBeenCalledTimes(3)
      gate.resolve({ status: 'completed', snapshots: [] })
      await flush()
      expect(closeTaskIpc).toHaveBeenCalledOnce()
      expect(closeRepositories).toHaveBeenCalledOnce()
      expect(closeStorage).toHaveBeenCalledOnce()
      expect(app.quit).toHaveBeenCalledOnce()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('在关闭搜索、任务与数据库之前先等待窗口完成进度落盘，且窗口 flush 异常不阻止退出', async () => {
    const app = fakeApp(), order: string[] = []
    let releaseFlush!: () => void
    const flushGate = new Promise<void>((resolve) => { releaseFlush = resolve })
    const flushWindows = vi.fn(() => { order.push('flush-windows'); return flushGate })
    const coordinator = { beginShutdown: vi.fn(() => { order.push('shutdown'); return Promise.resolve({ status: 'completed' as const, snapshots: [] }) }) }
    installTaskShutdownLifecycle(app as never, coordinator, {
      flushWindows,
      closeSearch: vi.fn(() => { order.push('search') }),
      closeTaskIpc: vi.fn(() => { order.push('task-ipc') }),
      closeRepositories: vi.fn(() => { order.push('repositories') }),
      closeStorage: vi.fn(() => { order.push('storage') }),
    })

    beforeQuit(app)
    expect(order).toEqual(['flush-windows'])
    expect(coordinator.beginShutdown).not.toHaveBeenCalled()

    releaseFlush()
    await flush()
    expect(order).toEqual(['flush-windows', 'search', 'shutdown', 'task-ipc', 'repositories', 'storage'])
    expect(app.quit).toHaveBeenCalledOnce()
  })
})
