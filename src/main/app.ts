import { app, BrowserWindow, ipcMain, nativeTheme, powerMonitor, protocol, session } from 'electron'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { handleSquirrelStartup } from './squirrel-startup'
import { IPC_CHANNELS } from '../shared/ipc-contract'
import {
  DEFAULT_LANGUAGE_MODE,
  DEFAULT_THEME_MODE,
  LOCALE_ARGUMENT,
  SYSTEM_LOCALE_ARGUMENT,
  THEME_ARGUMENT,
} from '../shared/models'
import { registerIpcHandlers } from './ipc/register-ipc'
import { registerFullscreenIpc } from './ipc/register-fullscreen-ipc'
import { registerTaskIpc } from './ipc/register-task-ipc'
import { registerSearchIpc } from './ipc/register-search-ipc'
import { registerChapterIpc } from './ipc/register-chapter-ipc'
import { assertTrustedSender, trustIpcWebContents } from './ipc/trusted-sender'
import { TaskCoordinator } from './services/tasks/coordinator'
import { installTaskShutdownLifecycle } from './services/tasks/shutdown-lifecycle'
import { writeSqliteSmokeResult } from './db/sqlite-smoke'
import { createStorageLogger, prepareApplicationStorage } from './db/storage-startup'
import { recoverImports } from './services/import/recovery'
import { recoverPurgeTrash } from './services/trash/purge-service'
import { recoverEncodingSwitches, switchEncoding } from './services/encoding-switch'
import { LibraryRepository } from './services/library-repository'
import { SettingsRepository } from './services/settings-repository'
import type { SettingsRepositoryContract } from './services/repository-contracts'
import { PostImportQueue } from './services/import/post-processing-queue'
import { writeSearchSpikeResult } from './services/search/fts-spike'
import { createIndexProcessor } from './services/search/index-processor'
import { createSearchRuntime } from './services/search/runtime'
import { createChapterProcessor } from './services/chapters/processor'
import { ChapterMaintenance } from './services/chapters/maintenance'
import { ChapterNavigation } from './services/chapters/navigation'
import { createChapterSearchSourceReader } from './services/search/chapter-source-reader'
import { backgroundTestWindowOptions, backgroundTestWebPreferences, installBackgroundTestWindow } from './testing/background-window'
import { AppError } from './services/errors'
import { installUpdateChecks, scheduleStartupUpdateCheck } from './services/updates/check'
import { DEFAULT_UPDATE_SETTINGS } from '../shared/updates'
import { EPUB_ASSET_SCHEME, EpubBookStore, handleEpubAssetRequest } from './formats/epub'
import { applyAppIdentity, resolveAppIconPath, resolveAppIdentity } from './app-identity'
import { installSessionSecurity, installWebContentsSecurity } from './security/window-guards'
import { createWindowCloseCoordinator } from './window-close'

declare const MAIN_WINDOW_VITE_DEV_SERVER_URL: string | undefined
declare const MAIN_WINDOW_VITE_NAME: string

const squirrelStartup = handleSquirrelStartup({ onQuit: () => app.quit() })
if (squirrelStartup) app.quit()

protocol.registerSchemesAsPrivileged([{
  scheme: EPUB_ASSET_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false },
}])

const appIdentity = resolveAppIdentity({
  isPackaged: app.isPackaged,
  devServerUrl: typeof MAIN_WINDOW_VITE_DEV_SERVER_URL === 'undefined' ? undefined : MAIN_WINDOW_VITE_DEV_SERVER_URL,
  env: process.env,
})
applyAppIdentity(app, appIdentity, process.env)

const writeStorageLog = createStorageLogger()

function safeErrorCode(error: unknown): string {
  try {
    if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
      const candidate = error.code.toUpperCase()
      if (/^[A-Z0-9_]{1,64}$/.test(candidate)) return candidate
    }
  } catch { /* Never inspect hostile error objects. */ }
  return 'FAILED'
}

process.on('unhandledRejection', (reason) => {
  writeStorageLog({ event: 'process_error', result: 'failed', stage: 'unhandled_rejection', reason: safeErrorCode(reason) })
})
process.on('uncaughtException', (error) => {
  writeStorageLog({ event: 'process_error', result: 'failed', stage: 'uncaught_exception', reason: safeErrorCode(error) })
  process.exitCode = 1
  app.exit(1)
})

const windowCloseCoordinator = createWindowCloseCoordinator(ipcMain)
const trustedRendererLocation = {
  mainBundleDirectory: __dirname,
  rendererName: MAIN_WINDOW_VITE_NAME,
  ...(typeof MAIN_WINDOW_VITE_DEV_SERVER_URL === 'undefined'
    ? {}
    : { devServerUrl: MAIN_WINDOW_VITE_DEV_SERVER_URL }),
}

app.on('web-contents-created', (_event, contents) => {
  installWebContentsSecurity(contents, trustedRendererLocation)
})

function resolveAppIcon(): string | undefined {
  return resolveAppIconPath(appIdentity, {
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    mainDir: __dirname,
  }, existsSync)
}

function resolveSystemLocale(): string {
  if (process.env.CONGREAD_E2E_MODE === '1' && process.env.CONGREAD_SYSTEM_LOCALE?.trim()) {
    return process.env.CONGREAD_SYSTEM_LOCALE.trim()
  }
  try {
    const electronLocale = app.getLocale()
    if (electronLocale?.trim()) return electronLocale.trim()
  } catch { /* Fall back to Intl locale. */ }
  return Intl.DateTimeFormat().resolvedOptions().locale || 'en-US'
}

async function createWindow(settings: SettingsRepositoryContract, onFirstLoad?: () => void): Promise<void> {
  const reader = await settings.get().catch(() => null)
  const theme = reader?.themeMode ?? DEFAULT_THEME_MODE
  const language = reader?.language ?? DEFAULT_LANGUAGE_MODE
  const systemLocale = resolveSystemLocale()
  const palette = theme === 'system' ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light') : theme
  const canvas = { light: '#f4f3ef', sepia: '#ebe2ce', dark: '#15181a' }
  const rendererFile = path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`)
  const mainWindow = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 760,
    minHeight: 560,
    backgroundColor: canvas[palette],
    title: appIdentity.windowTitle,
    icon: resolveAppIcon(),
    autoHideMenuBar: true,
    ...backgroundTestWindowOptions(),
    webPreferences: {
      ...backgroundTestWebPreferences(),
      additionalArguments: [
        THEME_ARGUMENT + theme,
        LOCALE_ARGUMENT + language,
        SYSTEM_LOCALE_ARGUMENT + systemLocale,
      ],
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: false,
      webviewTag: false,
    },
  })
  mainWindow.on('page-title-updated', (event) => event.preventDefault())
  const revokeTrustedIpc = trustIpcWebContents(mainWindow.webContents, trustedRendererLocation)

  registerFullscreenIpc(mainWindow)
  installWebContentsSecurity(mainWindow.webContents, trustedRendererLocation)

  windowCloseCoordinator.register(mainWindow, () => {
    revokeTrustedIpc()
  })

  let mainFrameLoadFailed = false
  mainWindow.webContents.once('did-fail-load', (_event, _code, _description, _url, isMainFrame) => {
    if (isMainFrame) mainFrameLoadFailed = true
  })
  mainWindow.webContents.once('did-finish-load', () => {
    if (!mainFrameLoadFailed) onFirstLoad?.()
  })

  installBackgroundTestWindow(mainWindow, { onPrepared: () => {
    if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
      void mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL)
    } else {
      void mainWindow.loadFile(rendererFile)
    }
  } })
}

app.whenReady().then(async () => {
  if (squirrelStartup) return
  installSessionSecurity(session.defaultSession, trustedRendererLocation)
  const searchSpikeToken = process.env.CONGREAD_SEARCH_SPIKE_TOKEN
  if (process.env.CONGREAD_E2E_MODE === '1' && searchSpikeToken) {
    try {
      if (!writeSearchSpikeResult(app.getPath('temp'), searchSpikeToken, {
        isPackaged: app.isPackaged,
        asar: app.getAppPath().endsWith('app.asar'),
      })) process.exitCode = 1
    } catch { process.exitCode = 1 }
    app.quit()
    return
  }
  const sqliteSmokeToken = process.env.CONGREAD_SQLITE_SMOKE_TOKEN
  if (process.env.CONGREAD_E2E_MODE === '1' && sqliteSmokeToken) {
    try {
      writeSqliteSmokeResult(app.getPath('temp'), sqliteSmokeToken, {
        isPackaged: app.isPackaged,
        asar: app.getAppPath().endsWith('app.asar'),
      })
    } catch {
      process.exitCode = 1
    }
    app.quit()
    return
  }
  const storage = await prepareApplicationStorage(app.getPath('userData'), { logger: writeStorageLog })
  const repositories = storage.repositories ?? {
    library: new LibraryRepository(app.getPath('userData')),
    settings: new SettingsRepository(app.getPath('userData')),
    close: storage.close,
  }
  let disposeRepositories: ReturnType<typeof registerIpcHandlers>
  let disposeTasks: () => void
  let closeSearch = (): void => undefined
  let startSearchMaintenance = (): void => undefined
  let startChapterMaintenance = (): void => undefined
  let closeChapterMaintenance = (): void => undefined
  let startBackgroundRecovery = (): void => undefined
  const coordinator = new TaskCoordinator()
  const epubStore = new EpubBookStore(app.getPath('userData'))
  let failureStage: 'import_recovery' | 'ipc_registration' = 'import_recovery'
  try {
    const { library } = repositories
    if (storage.backend === 'sqlite') storage.repositories.recoverRestores(app.getPath('userData'))
    if (storage.backend === 'sqlite') await recoverPurgeTrash(app.getPath('userData'), storage.repositories.books)
    await recoverImports(app.getPath('userData'), library)
    if (storage.backend === 'sqlite') storage.repositories.importJobs.recover()
    if (storage.backend === 'sqlite') await recoverEncodingSwitches(app.getPath('userData'), storage.repositories)
    const postImportQueue = new PostImportQueue(app.getPath('userData'), library, coordinator)
    const chapters = storage.backend === 'sqlite' ? createChapterSearchSourceReader(storage.repositories.chapters,
      id => storage.repositories.annotations.searchMarks(id), id => storage.repositories.tags.searchTags(id),
      id => storage.repositories.annotations.searchBookmarks(id), id => storage.repositories.books.readAuthor(id)) : undefined
    let chaptersCommitted = (_bookId: string): void => undefined
    let bookTrashed = (_bookId: string): void => undefined
    postImportQueue.register('index', createIndexProcessor(app.getPath('userData'), library, path.join(__dirname, 'search-worker.js'), { chapters, epubStore }))
    if (storage.backend === 'sqlite') {
      const processor = createChapterProcessor(app.getPath('userData'), storage.repositories.chapters,
        path.join(__dirname, 'chapter-worker.js'), { onCommitted: (bookId) => chaptersCommitted(bookId) })
      postImportQueue.register('analyze', processor)
      const maintenance = new ChapterMaintenance(app.getPath('userData'), library, storage.repositories.chapters,
        processor, coordinator, postImportQueue)
      startChapterMaintenance = () => {
        try { void maintenance.startAll().done.catch(() => undefined) }
        catch { /* A rebuildable scan must not close the reader window. */ }
      }
      closeChapterMaintenance = () => maintenance.dispose()
    }
    // Import recovery above is the strict startup barrier. Rebuildable queue work
    // may wait for capacity and must not delay opening the reader window.
    startBackgroundRecovery = () => {
      void postImportQueue.resume().catch(() => undefined).then(() => {
        startChapterMaintenance()
        startSearchMaintenance()
      })
    }
    failureStage = 'ipc_registration'
    const userData = app.getPath('userData')
    disposeRepositories = registerIpcHandlers(userData, repositories, postImportQueue, storage.backend === 'sqlite'
      ? (id, encoding, signal, confirmedRevision) => switchEncoding(
        userData, storage.repositories, __dirname, id, encoding, signal, confirmedRevision,
      )
      : undefined, bookId => chaptersCommitted(bookId), bookId => bookTrashed(bookId), coordinator, epubStore)
    let disposeChapters = (): void => undefined
    try {
      disposeChapters = registerChapterIpc(new ChapterNavigation(library, coordinator,
        storage.backend === 'sqlite' ? storage.repositories.chapters : undefined, (bookId) => chaptersCommitted(bookId)))
      disposeTasks = registerTaskIpc(coordinator)
      try {
        const search = createSearchRuntime(app.getPath('userData'), library, __dirname, coordinator, postImportQueue, { chapters,
          supportedFormats: ['txt', 'epub'],
          epubStore,
          retryPendingIndex: async (bookId) => { await postImportQueue.dispatchIndex(await library.get(bookId)) },
        })
        chaptersCommitted = search.chaptersCommitted
        bookTrashed = bookId => { epubStore.evict(bookId); search.maintenance.cancelForTrash(bookId) }
        try {
          const disposeSearchIpc = registerSearchIpc(search.service, search.chaptersCommitted)
          session.defaultSession.protocol.handle(EPUB_ASSET_SCHEME, request =>
            handleEpubAssetRequest(request, async (bookId, manifestPath) => {
              const snapshot = await library.getSearchSnapshot(bookId)
              if (snapshot.book.format !== 'epub' || snapshot.book.deletedAt !== null) return null
              return epubStore.loadImageAsset(bookId, manifestPath)
            }))
          closeSearch = () => {
            session.defaultSession.protocol.unhandle(EPUB_ASSET_SCHEME)
            epubStore.clear()
            disposeChapters()
            closeChapterMaintenance()
            postImportQueue.dispose()
            search.dispose()
            disposeSearchIpc()
          }
          startSearchMaintenance = search.start
        } catch (error) { search.dispose(); throw error }
      } catch (error) { disposeTasks(); throw error }
    } catch (error) {
      disposeChapters()
      disposeRepositories()
      throw error
    }
  } catch {
    storage.close()
    writeStorageLog({ event: 'storage_startup', result: 'failed', reason: 'FAILED', stage: failureStage })
    app.quit()
    return
  }
  const updates = installUpdateChecks(ipcMain, app,
    () => !appIdentity.autoUpdateEnabledByDefault
      ? { checkOnStartup: false }
      : storage.backend === 'sqlite' ? storage.readUpdateSettings() : DEFAULT_UPDATE_SETTINGS,
    undefined, () => BrowserWindow.getAllWindows(),
    storage.backend === 'sqlite'
      ? signal => storage.prepareUpdateSnapshot(signal)
      : () => Promise.reject(new AppError('STORAGE_FAILED', '当前书库无法创建更新快照，已保留当前版本。')),
    storage.backend === 'sqlite'
      ? settings => storage.saveUpdateSettings(settings)
      : () => Promise.reject(new AppError('STORAGE_FAILED', '当前书库无法保存更新设置。')))
  const closeReader = closeSearch
  const notifyPowerState = (state: 'suspend' | 'resume') => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue
      const contents = win.webContents
      if (contents.isDestroyed()) continue
      try {
        assertTrustedSender({ sender: contents, senderFrame: contents.mainFrame })
        contents.send(IPC_CHANNELS.powerStateChanged, state)
      } catch { /* Ignore untrusted or closing frames. */ }
    }
  }
  const onPowerSuspend = () => notifyPowerState('suspend')
  const onPowerResume = () => notifyPowerState('resume')
  powerMonitor
    .on('suspend', onPowerSuspend)
    .on('lock-screen', onPowerSuspend)
    .on('resume', onPowerResume)
    .on('unlock-screen', onPowerResume)
  closeSearch = () => {
    powerMonitor
      .off('suspend', onPowerSuspend)
      .off('lock-screen', onPowerSuspend)
      .off('resume', onPowerResume)
      .off('unlock-screen', onPowerResume)
    updates.dispose()
    closeReader()
  }
  installTaskShutdownLifecycle(app, {
    beginShutdown: async () => {
      const pendingEncoding = disposeRepositories.quiesceEncoding()
      const [report] = await Promise.all([coordinator.beginShutdown(), pendingEncoding, disposeRepositories.quiesceImports()])
      return report
    },
  }, {
    flushWindows: () => windowCloseCoordinator.flushAllWindows(),
    closeSearch,
    closeTaskIpc: disposeTasks,
    closeRepositories: disposeRepositories,
    closeStorage: storage.close,
  })
  await createWindow(repositories.settings, () => {
    void storage.markStable().catch(() => undefined)
    startBackgroundRecovery()
    if (appIdentity.autoUpdateEnabledByDefault) {
      scheduleStartupUpdateCheck(() => updates.check({ initiatedBy: 'startup' }))
    }
  })
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow(repositories.settings)
  })
}).catch(() => {
  writeStorageLog({ event: 'storage_startup', result: 'failed', reason: 'FAILED', stage: 'inspect' })
  app.quit()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
