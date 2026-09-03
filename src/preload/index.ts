import { contextBridge, ipcRenderer } from 'electron'
import { IPC_CHANNELS, type CongReadApi, type UpdateProgressInput } from '../shared/ipc-contract'
import {
  V1_IPC_CHANNELS,
  type AnnotationCreateRequest,
  type AnnotationCreateResponse,
  type AnnotationsListRequest,
  type AnnotationsListResponse,
  type BackupCreateRequest,
  type BackupCreateResponse,
  type BackupRestoreRequest,
  type BackupRestoreResponse,
  type CongReadV1Api,
  type LibraryImportRequest,
  type LibraryImportResponse,
  type LibraryListRequest,
  type LibraryListResponse,
  type ReaderOpenRequest,
  type ReaderOpenResponse,
  type ReaderUpdateProgressRequest,
  type ReaderUpdateProgressResponse,
  type UpdatesCheckRequest,
  type UpdatesCheckResponse,
} from '../shared/ipc'
import type { ReaderSettings } from '../shared/models'
import {
  type V1IpcChannel,
  validateV1IpcRequest,
  validateV1IpcResponse,
} from '../shared/validation'

function ipcFailure(code: 'INVALID_REQUEST' | 'INTERNAL_ERROR', message: string) {
  return { ok: false as const, error: { code, message } }
}

async function invokeV1<TResponse>(channel: V1IpcChannel, request: unknown): Promise<TResponse> {
  if (!validateV1IpcRequest(channel, request)) {
    return ipcFailure('INVALID_REQUEST', '请求参数无效。') as TResponse
  }
  try {
    const response: unknown = await ipcRenderer.invoke(channel, request)
    if (!validateV1IpcResponse(channel, response)) {
      return ipcFailure('INTERNAL_ERROR', '主进程返回了无效响应。') as TResponse
    }
    return response as TResponse
  } catch {
    return ipcFailure('INTERNAL_ERROR', '主进程通信失败。') as TResponse
  }
}

const v1Api: CongReadV1Api = Object.freeze({
  library: Object.freeze({
    list: (request: LibraryListRequest): Promise<LibraryListResponse> =>
      invokeV1<LibraryListResponse>(V1_IPC_CHANNELS.library.list, request),
    importFiles: (request: LibraryImportRequest): Promise<LibraryImportResponse> =>
      invokeV1<LibraryImportResponse>(V1_IPC_CHANNELS.library.importFiles, request),
  }),
  reader: Object.freeze({
    open: (request: ReaderOpenRequest): Promise<ReaderOpenResponse> =>
      invokeV1<ReaderOpenResponse>(V1_IPC_CHANNELS.reader.open, request),
    updateProgress: (request: ReaderUpdateProgressRequest): Promise<ReaderUpdateProgressResponse> =>
      invokeV1<ReaderUpdateProgressResponse>(V1_IPC_CHANNELS.reader.updateProgress, request),
  }),
  annotations: Object.freeze({
    list: (request: AnnotationsListRequest): Promise<AnnotationsListResponse> =>
      invokeV1<AnnotationsListResponse>(V1_IPC_CHANNELS.annotations.list, request),
    create: (request: AnnotationCreateRequest): Promise<AnnotationCreateResponse> =>
      invokeV1<AnnotationCreateResponse>(V1_IPC_CHANNELS.annotations.create, request),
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
  }),
})

const api: CongReadApi = Object.freeze({
  ...v1Api,
  listBooks: () => ipcRenderer.invoke(IPC_CHANNELS.listBooks),
  chooseAndImportBook: () => ipcRenderer.invoke(IPC_CHANNELS.chooseAndImportBook),
  readBook: (bookId: string) => ipcRenderer.invoke(IPC_CHANNELS.readBook, bookId),
  deleteBook: (bookId: string) => ipcRenderer.invoke(IPC_CHANNELS.deleteBook, bookId),
  updateProgress: (input: UpdateProgressInput) => ipcRenderer.invoke(IPC_CHANNELS.updateProgress, input),
  getSettings: () => ipcRenderer.invoke(IPC_CHANNELS.getSettings),
  updateSettings: (settings: ReaderSettings) => ipcRenderer.invoke(IPC_CHANNELS.updateSettings, settings),
  onBeforeClose: (callback: () => void) => {
    const listener = () => callback()
    ipcRenderer.on(IPC_CHANNELS.beforeClose, listener)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.beforeClose, listener)
  },
  confirmClose: () => ipcRenderer.send(IPC_CHANNELS.closeReady),
})

contextBridge.exposeInMainWorld('congRead', Object.freeze(api))
