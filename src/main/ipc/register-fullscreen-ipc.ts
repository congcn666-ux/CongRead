import type { BrowserWindow } from 'electron'
import { IPC_CHANNELS } from '../../shared/ipc-contract'
import { assertTrustedSender } from './trusted-sender'

export function registerFullscreenIpc(window: BrowserWindow): void {
  const contents = window.webContents
  // Let the reader decide when F11 applies, including focus and key repeat rules.
  contents.on('before-input-event', (_event, input) => {
    contents.setIgnoreMenuShortcuts(input.type === 'keyDown' && input.key === 'F11')
  })
  contents.ipc.on(IPC_CHANNELS.toggleFullscreen, (event, ...args) => {
    if (event.sender !== contents || args.length !== 0) return
    try { assertTrustedSender(event) } catch { return }
    window.setFullScreen(!window.isFullScreen())
  })
}
