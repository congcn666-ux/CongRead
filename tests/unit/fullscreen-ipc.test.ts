// @vitest-environment node
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { registerFullscreenIpc } from '../../src/main/ipc/register-fullscreen-ipc'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import { IPC_CHANNELS } from '../../src/shared/ipc-contract'

function fixture() {
  const mainFrame = { url: 'http://localhost:5173/' }
  const contents = Object.assign(new EventEmitter(), {
    mainFrame, ipc: new EventEmitter(), setIgnoreMenuShortcuts: vi.fn(),
  })
  const isFullScreen = vi.fn(() => false)
  const setFullScreen = vi.fn()
  const window = { webContents: contents, isFullScreen, setFullScreen } as unknown as BrowserWindow
  const revoke = trustIpcWebContents(window.webContents, {
    mainBundleDirectory: process.cwd(), rendererName: 'main_window', devServerUrl: mainFrame.url,
  })
  registerFullscreenIpc(window)
  const event = { sender: contents, senderFrame: mainFrame }
  return { contents, event, revoke, isFullScreen, setFullScreen }
}

describe('当前窗口全屏命令', () => {
  it('依据发送窗口的实际状态切换，仅接受本窗口无参请求', () => {
    const first = fixture(), second = fixture()
    const ipc = first.contents.ipc
    ipc.emit(IPC_CHANNELS.toggleFullscreen, second.event)
    ipc.emit(IPC_CHANNELS.toggleFullscreen, first.event, 42)
    expect(first.setFullScreen).not.toHaveBeenCalled()
    ipc.emit(IPC_CHANNELS.toggleFullscreen, first.event)
    first.isFullScreen.mockReturnValue(true)
    ipc.emit(IPC_CHANNELS.toggleFullscreen, first.event)
    expect(first.setFullScreen.mock.calls).toEqual([[true], [false]])
    expect(second.setFullScreen).not.toHaveBeenCalled()
  })

  it('忽略同源子框架、外部地址和已撤销信任的主框架', () => {
    const { contents, event, revoke, setFullScreen } = fixture()
    const url = contents.mainFrame.url
    contents.ipc.emit(IPC_CHANNELS.toggleFullscreen, { ...event, senderFrame: { url } })
    contents.mainFrame.url = 'https://example.org/'
    contents.ipc.emit(IPC_CHANNELS.toggleFullscreen, event)
    contents.mainFrame.url = url
    revoke()
    contents.ipc.emit(IPC_CHANNELS.toggleFullscreen, event)
    expect(setFullScreen).not.toHaveBeenCalled()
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
