import { createDropBridge } from './drop'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { IPC_CHANNELS, type BatchProgress, type CongReadApi, type UpdateProgressInput } from '../shared/ipc-contract'
import {
  V1_IPC_CHANNELS,
  type AnnotationCreateRequest,
  type AnnotationCreateResponse,
  type AnnotationDeleteRequest,
  type AnnotationExportRequest,
  type AnnotationExportResponse,
  type AnnotationUpdateRequest,
  type AnnotationsListRequest,
  type AnnotationsListResponse,
  type BookmarkDeleteRequest,
  type BookmarkDeleteResponse,
  type BackupCreateRequest,
  type BackupCreateResponse,
  type BackupRestoreRequest,
  type BackupRestoreResponse,
  type BookCoverRequest,
  type BookCoverResponse,
  type BookMetadataRequest,
  type BookMetadataResponse,
  type CongReadV1Api,
  type LibraryImportRequest,
  type LibraryImportResponse,
  type LibraryListRequest,
  type LibraryListResponse,
  type DeleteTagRequest,
  type DeleteTagResponse,
  type OrganizeRequest,
  type OrganizeResponse,
  type PageRequest,
  type SaveTagRequest,
  type SaveTagResponse,
  type ShelfPageResponse,
  type TrashPageResponse,
  type RestoreBookRequest,
  type RestoreBookResponse,
  type PurgeBookRequest,
  type PurgeBookResponse,
  type EmptyTrashRequest,
  type EmptyTrashResponse,
  type EmptyTrashStatusRequest,
  type TagPageResponse,
  type ReaderOpenRequest,
  type ReaderOpenResponse,
  type ReaderUpdateProgressRequest,
  type ReaderUpdateProgressResponse,
  type ReadingActivityRequest,
  type ReadingActivityResponse,
  type ReadingSummaryRequest,
  type ReadingSummaryResponse,
  type ReadingClearRequest,
  type ReadingClearResponse,
  type TaskCancelRequest,
  type TaskCancelResponse,
  type UpdatesCheckRequest,
  type UpdatesCheckResponse,
  type UpdatesDecideRequest,
  type UpdatesPromptResponse,
  type UpdatesSettingsRequest,
  type UpdatesSettingsResponse,
  type SearchQueryRequest,
  type SearchQueryResponse,
  type SearchStatusRequest,
  type SearchStatusResponse,
  type SearchCancellableRequest, type SearchCancellableResponse, type SearchCancelRequest, type SearchCancelResponse,
  type ChapterHideRequest, type ChapterHiddenStatusResponse, type ChapterHiddenPageRequest, type ChapterHiddenPageResponse, type ChapterRestoreRequest, type ChapterMutationResponse,
  type ChapterLocateRequest,
  type ChapterLocateResponse,
  type ChapterPageRequest,
  type ChapterPageResponse,
  type ChapterStatusRequest,
  type ChapterStatusResponse,
} from '../shared/ipc'
import { copyTaskSnapshot, isTaskId, type TaskSnapshot } from '../shared/domain'
import { isUpdatePromptSnapshot, type UpdatePromptSnapshot } from '../shared/updates'
import {
  DEFAULT_LANGUAGE_MODE,
  isLanguageMode,
  isThemeMode,
  LOCALE_ARGUMENT,
  resolveLocale,
  SYSTEM_LOCALE_ARGUMENT,
  THEME_ARGUMENT,
  type ReaderSettingsUpdate,
  type SourceEncoding,
} from '../shared/models'
import type { BookPreferencesOverride } from '../shared/reader-preferences'
import {
  isTaskSnapshotsEvent,
  parseSearchIpcRequest,
  parseCancellableSearchRequest,
  type V1IpcChannel,
  validateV1IpcRequest,
  validateV1IpcResponse,
} from '../shared/validation'

const theme = process.argv.find((arg) => arg.startsWith(THEME_ARGUMENT))?.slice(THEME_ARGUMENT.length)
const localeArg = process.argv.find((arg) => arg.startsWith(LOCALE_ARGUMENT))?.slice(LOCALE_ARGUMENT.length)
const systemLocaleArg = process.argv.find((arg) => arg.startsWith(SYSTEM_LOCALE_ARGUMENT))?.slice(SYSTEM_LOCALE_ARGUMENT.length)

function applyStartupDocumentAttributes(root: HTMLElement): void {
  if (isThemeMode(theme) && theme !== 'system') root.dataset.theme = theme
  const language = isLanguageMode(localeArg) ? localeArg : DEFAULT_LANGUAGE_MODE
  root.dataset.language = language
  if (systemLocaleArg) root.dataset.systemLocale = systemLocaleArg
  root.lang = resolveLocale(language, systemLocaleArg ?? navigator.language)
}

if (typeof document !== 'undefined') {
  if (document.documentElement) applyStartupDocumentAttributes(document.documentElement)
  else if (typeof MutationObserver !== 'undefined') {
    const observer = new MutationObserver(() => {
      if (!document.documentElement) return
      applyStartupDocumentAttributes(document.documentElement)
      observer.disconnect()
    })
    observer.observe(document, { childList: true })
  }
}

function ipcFailure(code: 'INVALID_REQUEST' | 'INTERNAL_ERROR', message: string) {
  return { ok: false as const, error: { code, message } }
}

async function invokeV1<TResponse>(channel: V1IpcChannel, request: unknown): Promise<TResponse> {
  let validRequest = false
  try { validRequest = validateV1IpcRequest(channel, request) } catch { validRequest = false }
  if (!validRequest) {
    return ipcFailure('INVALID_REQUEST', '请求参数无效。') as TResponse
  }
  try {
    if (channel === V1_IPC_CHANNELS.search.query) {
      const { sort: _sort, ...normalized } = parseSearchIpcRequest(request)
      request = normalized
    } else if (channel === V1_IPC_CHANNELS.search.status) {
      const { bookId, retry } = request as SearchStatusRequest
      request = { schemaVersion: 1, bookId, ...(retry === true ? { retry } : {}) }
    } else if (channel === V1_IPC_CHANNELS.search.queryCancellable) {
      request = parseCancellableSearchRequest(request)
    } else if (channel === V1_IPC_CHANNELS.search.cancel) {
      const { clientId, requestId } = request as SearchCancelRequest
      request = { schemaVersion: 1, clientId, requestId }
    } else if (channel === V1_IPC_CHANNELS.chapters.locate) {
      const { bookId, revision, contentHash, locator } = request as ChapterLocateRequest
      request = { schemaVersion: 1, bookId, revision, contentHash,
        locator: { schemaVersion: 1, format: 'txt', offset: locator.offset } }
    }
    const response: unknown = await ipcRenderer.invoke(channel, request)
    if (!validateV1IpcResponse(channel, response, request)) {
      return ipcFailure('INTERNAL_ERROR', '主进程返回了无效响应。') as TResponse
    }
    return response as TResponse
  } catch {
    return ipcFailure('INTERNAL_ERROR', '主进程通信失败。') as TResponse
  }
}

type TaskListener = (snapshots: readonly TaskSnapshot[]) => void
const taskListeners = new Set<TaskListener>()
let taskSubscriptionSequence = 0
let lastTaskSnapshots: readonly TaskSnapshot[] | null = null
let activeTaskSubscription: {
  id: string
  listener: (event: Electron.IpcRendererEvent, payload: unknown) => void
} | null = null

function subscribeToTasks(callback: TaskListener): () => void {
  if (typeof callback !== 'function') throw new TypeError('Invalid task listener')
  taskListeners.add(callback)
  if (activeTaskSubscription === null) {
    lastTaskSnapshots = null
    const id = `preload-tasks-${++taskSubscriptionSequence}`
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
      let snapshots: readonly TaskSnapshot[]
      try {
        if (!isTaskSnapshotsEvent(payload) || payload.subscriptionId !== id) return
        snapshots = Object.freeze(payload.snapshots.map((snapshot) => copyTaskSnapshot(snapshot)))
      } catch {
        return
      }
      lastTaskSnapshots = snapshots
      for (const taskListener of [...taskListeners]) {
        if (!taskListeners.has(taskListener)) continue
        try { taskListener(snapshots) } catch { /* Renderer listeners are isolated. */ }
      }
    }
    activeTaskSubscription = { id, listener }
    ipcRenderer.on(V1_IPC_CHANNELS.tasks.snapshots, listener)
    ipcRenderer.send(V1_IPC_CHANNELS.tasks.subscribe, { subscriptionId: id })
  } else if (lastTaskSnapshots !== null) {
    try { callback(lastTaskSnapshots) } catch { /* Renderer listeners are isolated. */ }
  }
  let subscribed = true
  return () => {
    if (!subscribed) return
    subscribed = false
    taskListeners.delete(callback)
    if (taskListeners.size !== 0 || activeTaskSubscription === null) return
    const { id, listener } = activeTaskSubscription
    activeTaskSubscription = null
    lastTaskSnapshots = null
    ipcRenderer.removeListener(V1_IPC_CHANNELS.tasks.snapshots, listener)
    ipcRenderer.send(V1_IPC_CHANNELS.tasks.unsubscribe, { subscriptionId: id })
  }
}

function subscribeToUpdatePrompt(callback: (snapshot: UpdatePromptSnapshot) => void): () => void {
  if (typeof callback !== 'function') throw new TypeError('Invalid update listener')
  const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
    if (!isUpdatePromptSnapshot(payload)) return
    try { callback(payload) } catch { /* Renderer listeners are isolated. */ }
  }
  ipcRenderer.on(V1_IPC_CHANNELS.updates.changed, listener)
  return () => { ipcRenderer.removeListener(V1_IPC_CHANNELS.updates.changed, listener) }
}

const v1Api: CongReadV1Api = Object.freeze({
  library: Object.freeze({
    list: (request: LibraryListRequest): Promise<LibraryListResponse> =>
      invokeV1<LibraryListResponse>(V1_IPC_CHANNELS.library.list, request),
    importFiles: (request: LibraryImportRequest): Promise<LibraryImportResponse> =>
      invokeV1<LibraryImportResponse>(V1_IPC_CHANNELS.library.importFiles, request),
    shelfPage: (request: PageRequest) => invokeV1<ShelfPageResponse>(V1_IPC_CHANNELS.library.shelfPage, request),
    trashPage: (request: PageRequest) => invokeV1<TrashPageResponse>(V1_IPC_CHANNELS.library.trashPage, request),
    restoreBook: (request: RestoreBookRequest) => invokeV1<RestoreBookResponse>(V1_IPC_CHANNELS.library.restoreBook, request),
    purgeBook: (request: PurgeBookRequest) => invokeV1<PurgeBookResponse>(V1_IPC_CHANNELS.library.purgeBook, request),
    emptyTrash: (request: EmptyTrashRequest) => invokeV1<EmptyTrashResponse>(V1_IPC_CHANNELS.library.emptyTrash, request),
    emptyTrashStatus: (request: EmptyTrashStatusRequest) => invokeV1<EmptyTrashResponse>(V1_IPC_CHANNELS.library.emptyTrashStatus, request),
    tagPage: (request: PageRequest) => invokeV1<TagPageResponse>(V1_IPC_CHANNELS.library.tagPage, request),
    organize: (request: OrganizeRequest) => invokeV1<OrganizeResponse>(V1_IPC_CHANNELS.library.organize, request),
    saveTag: (request: SaveTagRequest) => invokeV1<SaveTagResponse>(V1_IPC_CHANNELS.library.saveTag, request),
    deleteTag: (request: DeleteTagRequest) => invokeV1<DeleteTagResponse>(V1_IPC_CHANNELS.library.deleteTag, request),
    metadata: (request: BookMetadataRequest) => invokeV1<BookMetadataResponse>(V1_IPC_CHANNELS.library.metadata, request),
    cover: (request: BookCoverRequest) => invokeV1<BookCoverResponse>(V1_IPC_CHANNELS.library.cover, request),
  }),
  reader: Object.freeze({
    open: (request: ReaderOpenRequest): Promise<ReaderOpenResponse> =>
      invokeV1<ReaderOpenResponse>(V1_IPC_CHANNELS.reader.open, request),
    updateProgress: (request: ReaderUpdateProgressRequest): Promise<ReaderUpdateProgressResponse> =>
      invokeV1<ReaderUpdateProgressResponse>(V1_IPC_CHANNELS.reader.updateProgress, request),
  }),
  stats: Object.freeze({
    activity: (request: ReadingActivityRequest) => invokeV1<ReadingActivityResponse>(V1_IPC_CHANNELS.stats.activity, request),
    summary: (request: ReadingSummaryRequest) => invokeV1<ReadingSummaryResponse>(V1_IPC_CHANNELS.stats.summary, request),
    clear: (request: ReadingClearRequest) => invokeV1<ReadingClearResponse>(V1_IPC_CHANNELS.stats.clear, request),
  }),
  annotations: Object.freeze({
    list: (request: AnnotationsListRequest): Promise<AnnotationsListResponse> =>
      invokeV1<AnnotationsListResponse>(V1_IPC_CHANNELS.annotations.list, request),
    create: (request: AnnotationCreateRequest): Promise<AnnotationCreateResponse> =>
      invokeV1<AnnotationCreateResponse>(V1_IPC_CHANNELS.annotations.create, request),
    deleteBookmark: (request: BookmarkDeleteRequest): Promise<BookmarkDeleteResponse> =>
      invokeV1<BookmarkDeleteResponse>(V1_IPC_CHANNELS.annotations.deleteBookmark, request),
    listMarks: (request: AnnotationsListRequest): Promise<AnnotationsListResponse> =>
      invokeV1<AnnotationsListResponse>(V1_IPC_CHANNELS.annotations.listMarks, request),
    update: (request: AnnotationUpdateRequest): Promise<AnnotationCreateResponse> =>
      invokeV1<AnnotationCreateResponse>(V1_IPC_CHANNELS.annotations.update, request),
    deleteMark: (request: AnnotationDeleteRequest): Promise<BookmarkDeleteResponse> =>
      invokeV1<BookmarkDeleteResponse>(V1_IPC_CHANNELS.annotations.deleteMark, request),
    exportBook: (request: AnnotationExportRequest): Promise<AnnotationExportResponse> =>
      invokeV1<AnnotationExportResponse>(V1_IPC_CHANNELS.annotations.exportBook, request),
  }),
  backup: Object.freeze({
    create: (request: BackupCreateRequest): Promise<BackupCreateResponse> =>
      invokeV1<BackupCreateResponse>(V1_IPC_CHANNELS.backup.create, request),
    restore: (request: BackupRestoreRequest): Promise<BackupRestoreResponse> =>
      invokeV1<BackupRestoreResponse>(V1_IPC_CHANNELS.backup.restore, request),
  }),
  updates: Object.freeze({
    check: (request: UpdatesCheckRequest): Promise<UpdatesCheckResponse> =>
      invokeV1<UpdatesCheckResponse>(V1_IPC_CHANNELS.updates.check, request),
    prompt: (): Promise<UpdatesPromptResponse> =>
      invokeV1<UpdatesPromptResponse>(V1_IPC_CHANNELS.updates.prompt, {}),
    decide: (request: UpdatesDecideRequest): Promise<UpdatesPromptResponse> =>
      invokeV1<UpdatesPromptResponse>(V1_IPC_CHANNELS.updates.decide, request),
    settings: (request: UpdatesSettingsRequest): Promise<UpdatesSettingsResponse> =>
      invokeV1<UpdatesSettingsResponse>(V1_IPC_CHANNELS.updates.settings, request),
    subscribe: subscribeToUpdatePrompt,
  }),
  tasks: Object.freeze({
    cancel: (request: TaskCancelRequest): Promise<TaskCancelResponse> =>
      invokeV1<TaskCancelResponse>(V1_IPC_CHANNELS.tasks.cancel, request),
    subscribe: subscribeToTasks,
  }),
  search: Object.freeze({
    query: (request: SearchQueryRequest): Promise<SearchQueryResponse> =>
      invokeV1<SearchQueryResponse>(V1_IPC_CHANNELS.search.query, request),
    status: (request: SearchStatusRequest): Promise<SearchStatusResponse> =>
      invokeV1<SearchStatusResponse>(V1_IPC_CHANNELS.search.status, request),
    queryCancellable: (request: SearchCancellableRequest): Promise<SearchCancellableResponse> =>
      invokeV1<SearchCancellableResponse>(V1_IPC_CHANNELS.search.queryCancellable, request),
    cancel: (request: SearchCancelRequest): Promise<SearchCancelResponse> =>
      invokeV1<SearchCancelResponse>(V1_IPC_CHANNELS.search.cancel, request),
  }),
  chapters: Object.freeze({
    hide: (request: ChapterHideRequest) => invokeV1<ChapterMutationResponse>(V1_IPC_CHANNELS.chapters.hide, request),
    hiddenStatus: (request: ChapterStatusRequest) => invokeV1<ChapterHiddenStatusResponse>(V1_IPC_CHANNELS.chapters.hiddenStatus, request),
    hiddenPage: (request: ChapterHiddenPageRequest) => invokeV1<ChapterHiddenPageResponse>(V1_IPC_CHANNELS.chapters.hiddenPage, request),
    restore: (request: ChapterRestoreRequest) => invokeV1<ChapterMutationResponse>(V1_IPC_CHANNELS.chapters.restore, request),
    status: (request: ChapterStatusRequest) => invokeV1<ChapterStatusResponse>(V1_IPC_CHANNELS.chapters.status, request),
    page: (request: ChapterPageRequest) => invokeV1<ChapterPageResponse>(V1_IPC_CHANNELS.chapters.page, request),
    locate: (request: ChapterLocateRequest) => invokeV1<ChapterLocateResponse>(V1_IPC_CHANNELS.chapters.locate, request),
  }),
})

function copyBatchProgress(payload: unknown): BatchProgress | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const { id, total, item } = payload as Record<string, unknown>
  if (!isTaskId(id) || (total !== null && (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0))) return null
  if (item === undefined) return { id, total }
  if (total === null || !item || typeof item !== 'object' || Array.isArray(item)) return null
  const { index, name, code } = item as Record<string, unknown>
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= total ||
    typeof name !== 'string' || !name || /[/\\\0]/u.test(name) ||
    (code !== null && (typeof code !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/u.test(code)))) return null
  return { id, total, item: { index, name, code } }
}

const drop = createDropBridge(file => webUtils.getPathForFile(file))

const api: CongReadApi = Object.freeze({
  ...v1Api,
  onFileDrop: drop.subscribe,
  listBooks: () => ipcRenderer.invoke(IPC_CHANNELS.listBooks),
  chooseAndImportBook: async (source?: 'folder' | 'drop' | 'sample' | { retryBatchId: string }) => {
    if (source && typeof source === 'object' && typeof source.retryBatchId === 'string') {
      return ipcRenderer.invoke(IPC_CHANNELS.chooseAndImportBook, 'retry', source.retryBatchId)
    }
    if (source === 'drop') {
      const paths = drop.consume()
      if (paths?.length) return ipcRenderer.invoke(IPC_CHANNELS.chooseAndImportBook, 'drop', paths)
      return { ok: false, error: { code: 'INVALID_REQUEST', message: '没有可导入的拖放文件。' } }
    }
    if (source === undefined) return ipcRenderer.invoke(IPC_CHANNELS.chooseAndImportBook)
    if (source === 'folder' || source === 'sample') return ipcRenderer.invoke(IPC_CHANNELS.chooseAndImportBook, source)
    return { ok: false, error: { code: 'INVALID_REQUEST', message: '导入来源无效。' } }
  },
  batchReport: (id: string, action: 'copy' | 'save') => ipcRenderer.invoke(IPC_CHANNELS.batchReport, id, action),
  onBatchProgress: (callback: (progress: BatchProgress) => void) => {
    if (typeof callback !== 'function') throw new TypeError('Invalid batch progress listener')
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
      const progress = copyBatchProgress(payload)
      if (progress) callback(progress)
    }
    ipcRenderer.on(IPC_CHANNELS.batchProgress, listener)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.batchProgress, listener)
  },
  cancelBatch: async (id: string) => {
    if (!isTaskId(id)) return { ok: false, error: { code: 'INVALID_REQUEST', message: '导入批次标识无效。' } }
    return ipcRenderer.invoke(IPC_CHANNELS.cancelBatch, id)
  },
  readBook: (bookId: string) => ipcRenderer.invoke(IPC_CHANNELS.readBook, bookId),
  previewEncoding: (bookId: string, encoding: SourceEncoding, limit?: number) =>
    ipcRenderer.invoke(IPC_CHANNELS.previewEncoding, bookId, encoding, limit),
  switchEncoding: (bookId: string, encoding: SourceEncoding, confirmedRevision?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.switchEncoding, bookId, encoding, confirmedRevision),
  cancelEncoding: (bookId: string) => ipcRenderer.invoke(IPC_CHANNELS.cancelEncoding, bookId),
  deleteBook: (bookId: string) => ipcRenderer.invoke(IPC_CHANNELS.deleteBook, bookId),
  updateProgress: (input: UpdateProgressInput) => ipcRenderer.invoke(IPC_CHANNELS.updateProgress, input),
  getSettings: () => ipcRenderer.invoke(IPC_CHANNELS.getSettings),
  updateSettings: (settings: ReaderSettingsUpdate) => ipcRenderer.invoke(IPC_CHANNELS.updateSettings, settings),
  getBookPreferences: (bookId: string) => ipcRenderer.invoke(IPC_CHANNELS.getBookPreferences, bookId),
  updateBookPreferences: (bookId: string, override: BookPreferencesOverride | null) =>
    ipcRenderer.invoke(IPC_CHANNELS.updateBookPreferences, bookId, override),
  toggleFullscreen: () => ipcRenderer.send(IPC_CHANNELS.toggleFullscreen),
  exitFullscreen: () => ipcRenderer.send(IPC_CHANNELS.exitFullscreen),
  onFullscreenChanged: (callback: (fullscreen: boolean) => void) => {
    if (typeof callback !== 'function') throw new TypeError('Invalid fullscreen listener')
    const listener = (_event: Electron.IpcRendererEvent, fullscreen: unknown) => {
      if (typeof fullscreen === 'boolean') callback(fullscreen)
    }
    ipcRenderer.on(IPC_CHANNELS.fullscreenChanged, listener)
    ipcRenderer.send(IPC_CHANNELS.requestFullscreenState)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.fullscreenChanged, listener)
  },
  onBeforeClose: (callback: () => void) => {
    const listener = () => callback()
    ipcRenderer.on(IPC_CHANNELS.beforeClose, listener)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.beforeClose, listener)
  },
  onPowerStateChanged: (callback: (state: 'suspend' | 'resume') => void) => {
    if (typeof callback !== 'function') throw new TypeError('Invalid power state listener')
    const listener = (_event: Electron.IpcRendererEvent, state: unknown) => {
      if (state === 'suspend' || state === 'resume') callback(state)
    }
    ipcRenderer.on(IPC_CHANNELS.powerStateChanged, listener)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.powerStateChanged, listener)
  },
  confirmClose: () => ipcRenderer.send(IPC_CHANNELS.closeReady),
})

contextBridge.exposeInMainWorld('congRead', Object.freeze(api))
