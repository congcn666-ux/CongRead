import type { BrowserWindow, IpcMain, IpcMainEvent } from 'electron'
import { IPC_CHANNELS } from '../shared/ipc-contract'
import { assertTrustedSender } from './ipc/trusted-sender'

type CloseIpc = Pick<IpcMain, 'on' | 'removeListener'>
type ManagedWindow = Pick<BrowserWindow, 'isDestroyed' | 'close' | 'on'> & {
  readonly webContents: Pick<BrowserWindow['webContents'], 'isDestroyed' | 'mainFrame' | 'send' | 'once' | 'removeListener'>
}

interface ManagedEntry {
  readonly window: ManagedWindow
  flush(): Promise<void>
}

export interface WindowCloseCoordinator {
  register(window: ManagedWindow, onClosed?: () => void): void
  flushAllWindows(): Promise<void>
}

export function createWindowCloseCoordinator(ipc: CloseIpc, timeoutMs = 2_000): WindowCloseCoordinator {
  const entries = new Set<ManagedEntry>()

  const register = (window: ManagedWindow, onClosed?: () => void): void => {
    const contents = window.webContents
    let closeAllowed = false
    let closeFallback: ReturnType<typeof setTimeout> | null = null
    let inFlightFlush: Promise<void> | null = null
    let settleFlush: (() => void) | null = null
    let closeAfterFlush = false

    const clearFallback = () => {
      if (closeFallback) {
        clearTimeout(closeFallback)
        closeFallback = null
      }
    }

    const completeFlush = () => {
      clearFallback()
      closeAllowed = true
      const resolve = settleFlush
      settleFlush = null
      inFlightFlush = null
      resolve?.()
      if (closeAfterFlush && !window.isDestroyed()) {
        closeAfterFlush = false
        window.close()
      }
    }

    const handleCloseReady = (event: IpcMainEvent, ...args: unknown[]) => {
      if (event.sender !== contents || args.length !== 0 || !inFlightFlush) return
      try {
        assertTrustedSender(event)
      } catch {
        return
      }
      completeFlush()
    }

    const handleRenderGone = () => {
      completeFlush()
    }

    const flush = (): Promise<void> => {
      if (closeAllowed || window.isDestroyed() || contents.isDestroyed()) {
        closeAllowed = true
        return Promise.resolve()
      }
      try {
        assertTrustedSender({ sender: contents as IpcMainEvent['sender'], senderFrame: contents.mainFrame })
      } catch {
        completeFlush()
        return Promise.resolve()
      }
      if (inFlightFlush) return inFlightFlush
      inFlightFlush = new Promise<void>((resolve) => {
        settleFlush = resolve
        try {
          contents.send(IPC_CHANNELS.beforeClose)
        } catch {
          completeFlush()
          return
        }
        if (!closeFallback) {
          closeFallback = setTimeout(completeFlush, timeoutMs)
        }
      })
      return inFlightFlush
    }

    const entry: ManagedEntry = { window, flush }
    entries.add(entry)
    ipc.on(IPC_CHANNELS.closeReady, handleCloseReady)
    contents.once('render-process-gone', handleRenderGone)

    window.on('close', (event) => {
      if (closeAllowed) return
      event.preventDefault()
      closeAfterFlush = true
      void flush()
    })

    window.on('closed', () => {
      entries.delete(entry)
      clearFallback()
      ipc.removeListener(IPC_CHANNELS.closeReady, handleCloseReady)
      try {
        if (!contents.isDestroyed()) contents.removeListener('render-process-gone', handleRenderGone)
      } catch { /* WebContents is already destroyed during window teardown. */ }
      closeAllowed = true
      const resolve = settleFlush
      settleFlush = null
      inFlightFlush = null
      resolve?.()
      onClosed?.()
    })
  }

  const flushAllWindows = async (): Promise<void> => {
    const active = Array.from(entries)
    await Promise.all(active.map((entry) => entry.flush().catch(() => undefined)))
  }

  return { register, flushAllWindows }
}
