// @vitest-environment node
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { registerFullscreenIpc } from '../../src/main/ipc/register-fullscreen-ipc'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import { IPC_CHANNELS } from '../../src/shared/ipc-contract'

function fixture() {
  const mainFrame = { url: 'http://localhost:5173/', send: vi.fn() }
  const contents = Object.assign(new EventEmitter(), {
    mainFrame, ipc: new EventEmitter(), setIgnoreMenuShortcuts: vi.fn(), isDestroyed: vi.fn(() => false),
  })
  const isFullScreen = vi.fn(() => false)
  const setFullScreen = vi.fn()
  const window = Object.assign(new EventEmitter(), { webContents: contents, isFullScreen, setFullScreen }) as unknown as BrowserWindow
  const revoke = trustIpcWebContents(window.webContents, {
    mainBundleDirectory: process.cwd(), rendererName: 'main_window', devServerUrl: mainFrame.url,
  })
  registerFullscreenIpc(window)
  const event = { sender: contents, senderFrame: mainFrame }
  return { window, contents, event, revoke, isFullScreen, setFullScreen }
}

describe('当前窗口全屏命令', () => {
  it('依据发送窗口的实际状态切换', () => {
    const { contents, event, isFullScreen, setFullScreen } = fixture()
    contents.ipc.emit(IPC_CHANNELS.toggleFullscreen, event)
    isFullScreen.mockReturnValue(true)
    contents.ipc.emit(IPC_CHANNELS.toggleFullscreen, event)
    expect(setFullScreen.mock.calls).toEqual([[true], [false]])
  })

  it('退出只在全屏时生效，不预报尚未完成的窗口变化', () => {
    const { contents, event, isFullScreen, setFullScreen } = fixture()
    isFullScreen.mockReturnValueOnce(true)
    contents.ipc.emit(IPC_CHANNELS.exitFullscreen, event)
    contents.ipc.emit(IPC_CHANNELS.exitFullscreen, event)
    expect(setFullScreen.mock.calls).toEqual([[false]])
    expect(contents.mainFrame.send).not.toHaveBeenCalled()
  })

  it('订阅初值与系统进出全屏通过相同通道报告当前窗口的实际状态', () => {
    const { window, contents, event, isFullScreen } = fixture()
    isFullScreen.mockReturnValue(true)
    contents.ipc.emit(IPC_CHANNELS.requestFullscreenState, event)
    window.emit('leave-full-screen')
    isFullScreen.mockReturnValue(false)
    window.emit('enter-full-screen')
    expect(contents.mainFrame.send.mock.calls).toEqual([
      [IPC_CHANNELS.fullscreenChanged, true],
      [IPC_CHANNELS.fullscreenChanged, false],
      [IPC_CHANNELS.fullscreenChanged, true],
    ])
  })

  it('系统事件不向外部页面、被撤销的窗口或已销毁的页面发送状态', () => {
    const { window, contents, revoke } = fixture()
    const url = contents.mainFrame.url
    contents.mainFrame.url = 'https://example.org/'
    window.emit('enter-full-screen')
    contents.mainFrame.url = url
    contents.isDestroyed.mockReturnValueOnce(true)
    window.emit('leave-full-screen')
    revoke()
    window.emit('enter-full-screen')
    expect(contents.mainFrame.send).not.toHaveBeenCalled()
  })

  it.each([IPC_CHANNELS.toggleFullscreen, IPC_CHANNELS.exitFullscreen, IPC_CHANNELS.requestFullscreenState])(
    '%s 忽略其他窗口、带参数请求、子框架、外部地址和已撤销信任的主框架', (channel) => {
      const { contents, event, revoke, isFullScreen, setFullScreen } = fixture()
      isFullScreen.mockReturnValue(true)
      const url = contents.mainFrame.url
      contents.ipc.emit(channel, fixture().event)
      contents.ipc.emit(channel, event, 42)
      contents.ipc.emit(channel, { ...event, senderFrame: { url } })
      contents.mainFrame.url = 'https://example.org/'
      contents.ipc.emit(channel, event)
      contents.mainFrame.url = url
      revoke()
      contents.ipc.emit(channel, event)
      expect(setFullScreen).not.toHaveBeenCalled()
      expect(contents.mainFrame.send).not.toHaveBeenCalled()
    })

  it('仅在 F11 按下时屏蔽默认菜单快捷键，保留页面键盘事件', () => {
    const { contents } = fixture()
    const event = { preventDefault: vi.fn() }
    for (const [type, key] of [['keyDown', 'F11'], ['keyUp', 'F11'], ['keyDown', 'c']]) {
      contents.emit('before-input-event', event, { type, key })
    }
    expect(contents.setIgnoreMenuShortcuts.mock.calls).toEqual([[true], [false], [false]])
    expect(event.preventDefault).not.toHaveBeenCalled()
  })
})
