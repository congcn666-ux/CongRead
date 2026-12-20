// @vitest-environment node
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS } from '../../src/shared/ipc-contract'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import { createWindowCloseCoordinator } from '../../src/main/window-close'

const MAIN_DIR = path.resolve('dist/main')
const RENDERER_URL = pathToFileURL(path.join(MAIN_DIR, '../renderer/main_window/index.html')).href

function createFakeIpc() {
  const emitter = new EventEmitter()
  return {
    on: (channel: string, listener: (...args: unknown[]) => void) => emitter.on(channel, listener),
    removeListener: (channel: string, listener: (...args: unknown[]) => void) => emitter.removeListener(channel, listener),
    emitReady: (event: unknown, ...args: unknown[]) => emitter.emit(IPC_CHANNELS.closeReady, event, ...args),
    listenerCount: (channel: string) => emitter.listenerCount(channel),
  }
}

function createFakeWindow(trusted = true) {
  const win = new EventEmitter()
  const webContents = new EventEmitter()
  let destroyed = false
  const mainFrame = { url: RENDERER_URL }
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
    mainFrame,
    send,
  })
  const revoke = trusted
    ? trustIpcWebContents(contents as never, { mainBundleDirectory: MAIN_DIR, rendererName: 'main_window' })
    : () => undefined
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
    mainFrame,
    trustedEvent: () => ({ sender: contents, senderFrame: mainFrame }),
    revoke,
    send,
    close,
    destroy: () => { destroyed = true; win.emit('closed') },
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('窗口关闭与退出前进度落盘协调', () => {
  it('正常关窗阻止首次关闭、发送 beforeClose、收到可信主帧 closeReady 后放行关闭并清理监听', () => {
    const ipc = createFakeIpc()
    const coordinator = createWindowCloseCoordinator(ipc as never)
    const { win, trustedEvent, send, close } = createFakeWindow()
    const onClosed = vi.fn()

    coordinator.register(win as never, onClosed)
    close()
    expect(send).toHaveBeenCalledWith(IPC_CHANNELS.beforeClose)
    expect(onClosed).not.toHaveBeenCalled()

    ipc.emitReady(trustedEvent())
    expect(onClosed).toHaveBeenCalledOnce()
    expect(ipc.listenerCount(IPC_CHANNELS.closeReady)).toBe(0)
  })

  it('应用退出前 flushAllWindows 等待活跃窗口落盘完成，随后关窗直接放行不再二次发送 beforeClose', async () => {
    const ipc = createFakeIpc()
    const coordinator = createWindowCloseCoordinator(ipc as never)
    const { win, trustedEvent, send, close } = createFakeWindow()
    const onClosed = vi.fn()

    coordinator.register(win as never, onClosed)
    const flushing = coordinator.flushAllWindows()
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(IPC_CHANNELS.beforeClose)

    // Concurrent flush reuses the same in-flight promise.
    const second = coordinator.flushAllWindows()
    expect(send).toHaveBeenCalledTimes(1)

    ipc.emitReady(trustedEvent())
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

  it('Q07-01 拒绝子 iframe、外站页面、撤销信任、带额外参数及提前伪造的 closeReady，且不向失信窗口发送 beforeClose', () => {
    const ipc = createFakeIpc()
    const coordinator = createWindowCloseCoordinator(ipc as never)
    const { win, mainFrame, trustedEvent, revoke, send, close } = createFakeWindow()
    const other = createFakeWindow()
    const onClosed = vi.fn()

    coordinator.register(win as never, onClosed)

    // 尚未发起关窗前的提前 closeReady 不可解除后续落盘保护
    ipc.emitReady(trustedEvent())
    close()
    expect(send).toHaveBeenCalledTimes(1)
    expect(onClosed).not.toHaveBeenCalled()

    // 子 iframe、带多余参数、其他窗口、导航到外站、已撤销信任的 closeReady 全部被忽略
    ipc.emitReady({ sender: win.webContents, senderFrame: { url: RENDERER_URL } })
    ipc.emitReady(trustedEvent(), 'extra-payload')
    ipc.emitReady(other.trustedEvent())
    mainFrame.url = 'https://evil.example/index.html'
    ipc.emitReady(trustedEvent())
    expect(onClosed).not.toHaveBeenCalled()

    mainFrame.url = RENDERER_URL
    revoke()
    ipc.emitReady(trustedEvent())
    expect(onClosed).not.toHaveBeenCalled()

    // 未建立信任的窗口关闭时不会收到 beforeClose 推送
    const untrusted = createFakeWindow(false)
    const untrustedClosed = vi.fn()
    coordinator.register(untrusted.win as never, untrustedClosed)
    untrusted.close()
    expect(untrusted.send).not.toHaveBeenCalled()
    expect(untrustedClosed).toHaveBeenCalledOnce()
  })
})
