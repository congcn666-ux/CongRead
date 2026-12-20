import type { App } from 'electron'
import type { TaskShutdownReport } from './coordinator'

type ShutdownApp = Pick<App, 'on' | 'removeListener' | 'quit'>

export interface TaskShutdownSource {
  beginShutdown(): Promise<TaskShutdownReport>
}

export interface ApplicationResources {
  readonly flushWindows?: () => Promise<void>
  readonly closeSearch?: () => void
  readonly closeTaskIpc: () => void
  readonly closeRepositories: () => void
  readonly closeStorage: () => void
}

export function installTaskShutdownLifecycle(app: ShutdownApp, coordinator: TaskShutdownSource,
  resources: ApplicationResources): () => void {
  let shutdownStarted = false
  let resourcesClosed = false
  let quitRequested = false
  let disposed = false
  let searchClosed = false

  const closeResources = (): void => {
    if (resourcesClosed) return
    resourcesClosed = true
    for (const close of [resources.closeTaskIpc, resources.closeRepositories, resources.closeStorage]) {
      try { close() } catch { /* Continue closing later resources without exposing implementation errors. */ }
    }
  }

  const runShutdown = (): void => {
    if (disposed) return
    if (!searchClosed) {
      searchClosed = true
      try { resources.closeSearch?.() } catch { /* Read-only search cannot block durable shutdown. */ }
    }
    let shutdown: Promise<TaskShutdownReport>
    try {
      shutdown = coordinator.beginShutdown()
    } catch {
      shutdownStarted = false
      return
    }
    void shutdown.then(() => {
      if (disposed) return
      closeResources()
      quitRequested = true
      app.removeListener('before-quit', beforeQuit)
      app.quit()
    }, () => {
      shutdownStarted = false
    })
  }

  const beforeQuit = (event: Electron.Event): void => {
    if (quitRequested || disposed) return
    event.preventDefault()
    if (shutdownStarted) return
    shutdownStarted = true
    if (resources.flushWindows) {
      let flushing: Promise<void>
      try {
        flushing = Promise.resolve(resources.flushWindows())
      } catch {
        flushing = Promise.resolve()
      }
      void flushing.catch(() => undefined).then(() => runShutdown())
      return
    }
    runShutdown()
  }

  app.on('before-quit', beforeQuit)
  return () => {
    if (disposed) return
    disposed = true
    app.removeListener('before-quit', beforeQuit)
  }
}
