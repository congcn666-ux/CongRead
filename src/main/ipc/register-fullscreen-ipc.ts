import type { BrowserWindow } from 'electron'
import { IPC_CHANNELS } from '../../shared/ipc-contract'
import { assertTrustedSender } from './trusted-sender'

export function registerFullscreenIpc(window: BrowserWindow): void {
  const contents = window.webContents
  // Let the reader decide when F11 applies, including focus and key repeat rules.
  contents.on('before-input-event', (_event, input) => {
    contents.setIgnoreMenuShortcuts(input.type === 'keyDown' && input.key === 'F11')
  })
  function onCommand(channel: string, run: () => void) {
    contents.ipc.on(channel, (event, ...args) => {
      if (event.sender !== contents || args.length !== 0) return
      try { assertTrustedSender(event) } catch { return }
      run()
    })
  }
  onCommand(IPC_CHANNELS.toggleFullscreen, () => {
    window.setFullScreen(!window.isFullScreen())
  })
  onCommand(IPC_CHANNELS.exitFullscreen, () => {
    if (window.isFullScreen()) window.setFullScreen(false)
  })

  const reportState = (fullscreen: boolean) => {
    if (contents.isDestroyed()) return
    const frame = contents.mainFrame
    try { assertTrustedSender({ sender: contents, senderFrame: frame }) } catch { return }
    frame.send(IPC_CHANNELS.fullscreenChanged, fullscreen)
  }
  onCommand(IPC_CHANNELS.requestFullscreenState, () => reportState(window.isFullScreen()))
  // On Windows the native events precede the isFullScreen() property update.
  window.on('enter-full-screen', () => reportState(true))
  window.on('leave-full-screen', () => reportState(false))
}
