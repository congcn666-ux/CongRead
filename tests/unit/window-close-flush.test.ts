// @vitest-environment node
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS } from '../../src/shared/ipc-contract'
import { createWindowCloseCoordinator } from '../../src/main/window-close'

function createFakeIpc() {
  const emitter = new EventEmitter()
  return {
    on: (channel: string, listener: (...args: unknown[]) => void) => emitter.on(channel, listener),
    removeListener: (channel: string, listener: (...args: unknown[]) => void) => emitter.removeListener(channel, listener),
    emitReady: (sender: unknown) => emitter.emit(IPC_CHANNELS.closeReady, { sender }),
    listenerCount: (channel: string) => emitter.listenerCount(channel),
  }
}

function createFakeWindow() {
  const win = new EventEmitter()
  const webContents = new EventEmitter()
  let destroyed = false
  const send = vi.fn()
  const close = vi.fn(() => {
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
    win.emit('close', event)
    if (!event.defaultPrevented) {
      destroyed = true
      win.emit('closed')
    }
  })
  const contents = Object.assign(webContents, {
    isDestroyed: () => destroyed,
    send,
  })
  const wrapped = Object.assign(win, {
    isDestroyed: () => destroyed,
    close,
  })
  Object.defineProperty(wrapped, 'webContents', {
    get() {
      if (destroyed) throw new TypeError('Object has been destroyed')
      return contents
    },
  })
  return {
    win: wrapped as typeof wrapped & { readonly webContents: typeof contents },
    send,
    close,
    destroy: () => { destroyed = true; win.emit('closed') },
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('窗口关闭与退出前进度落盘协调', () => {
  it('正常关窗阻止首次关闭、发送 beforeClose、收到 closeReady 后放行关闭并清理监听', () => {
    const ipc = createFakeIpc()
    const coordinator = createWindowCloseCoordinator(ipc as never)
    const { win, send, close } = createFakeWindow()
    const onClosed = vi.fn()

    coordinator.register(win as never, onClosed)
    close()
    expect(send).toHaveBeenCalledWith(IPC_CHANNELS.beforeClose)
    expect(onClosed).not.toHaveBeenCalled()

    ipc.emitReady(win.webContents)
    expect(onClosed).toHaveBeenCalledOnce()
    expect(ipc.listenerCount(IPC_CHANNELS.closeReady)).toBe(0)
  })

  it('应用退出前 flushAllWindows 等待活跃窗口落盘完成，随后关窗直接放行不再二次发送 beforeClose', async () => {
    const ipc = createFakeIpc()
    const coordinator = createWindowCloseCoordinator(ipc as never)
    const { win, send, close } = createFakeWindow()
    const onClosed = vi.fn()

    coordinator.register(win as never, onClosed)
    const flushing = coordinator.flushAllWindows()
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(IPC_CHANNELS.beforeClose)

    // Concurrent flush reuses the same in-flight promise.
    const second = coordinator.flushAllWindows()
    expect(send).toHaveBeenCalledTimes(1)

    ipc.emitReady(win.webContents)
    await Promise.all([flushing, second])

    // Subsequent window close proceeds immediately without re-sending beforeClose.
    close()
    expect(send).toHaveBeenCalledTimes(1)
    expect(onClosed).toHaveBeenCalledOnce()
  })

  it('渲染层无响应时在超时后兜底放行，窗口提前关闭时清理定时器不挂起', async () => {
    vi.useFakeTimers()
    const ipc = createFakeIpc()
    const coordinator = createWindowCloseCoordinator(ipc as never, 200)
    const { win, send } = createFakeWindow()

    coordinator.register(win as never, vi.fn())
    const flushing = coordinator.flushAllWindows()
    expect(send).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(200)
    await flushing

    // A second window destroyed before reply settles immediately without waiting for timeout.
    const second = createFakeWindow()
    coordinator.register(second.win as never, vi.fn())
    const flushing2 = coordinator.flushAllWindows()
    second.destroy()
    await flushing2
    expect(vi.getTimerCount()).toBe(0)
  })
})
