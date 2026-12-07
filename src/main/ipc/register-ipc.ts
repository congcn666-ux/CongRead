import path from 'node:path'
import { dialog, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { IPC_CHANNELS, type UpdateProgressInput } from '../../shared/ipc-contract'
import type { ReaderSettings } from '../../shared/models'
import { MAX_FONT_SIZE, MIN_FONT_SIZE } from '../../shared/models'
import { asResult } from '../services/errors'
import { BookImportService } from '../services/book-import-service'
import { LibraryRepository } from '../services/library-repository'
import { SettingsRepository } from '../services/settings-repository'
import type { RepositoryContext } from '../services/repository-contracts'
import { assertTrustedSender } from './trusted-sender'
import type { PostImportQueue } from '../services/import/post-processing-queue'
import { V1_IPC_CHANNELS } from '../../shared/ipc'
import { annotationCreateHandler } from './create-annotation'
import { bookmarkDeleteHandler } from './delete-bookmark'
import { annotationsListHandler } from './list-annotations'

function assertBookId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) {
    throw new Error('Invalid book id')
  }
}

function assertProgress(value: unknown): asserts value is UpdateProgressInput {
  if (!value || typeof value !== 'object') throw new Error('Invalid progress')
  const progress = value as Record<string, unknown>
  assertBookId(progress.bookId)
  if (typeof progress.anchorOffset !== 'number' || !Number.isFinite(progress.anchorOffset)) {
    throw new Error('Invalid anchor offset')
  }
}

function assertSettings(value: unknown): asserts value is ReaderSettings {
  if (!value || typeof value !== 'object') throw new Error('Invalid settings')
  const settings = value as Record<string, unknown>
  if (
    typeof settings.fontSize !== 'number' ||
    !Number.isFinite(settings.fontSize) ||
    settings.fontSize < MIN_FONT_SIZE ||
    settings.fontSize > MAX_FONT_SIZE
  ) {
    throw new Error('Invalid font size')
  }
}

export function registerIpcHandlers(userDataPath: string, repositories?: RepositoryContext, postImportQueue?: PostImportQueue): () => void {
  const library = repositories?.library ?? new LibraryRepository(userDataPath)
  const settings = repositories?.settings ?? new SettingsRepository(userDataPath)
  const books = new BookImportService(userDataPath, library, postImportQueue)
  const registeredChannels: string[] = []
  let disposed = false
  const register = (channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, listener)
    registeredChannels.push(channel)
  }

  try {
  register(IPC_CHANNELS.listBooks, (event) => {
    assertTrustedSender(event)
    return asResult(() => library.list(), '无法读取书架，请稍后重试。')
  })

  register(IPC_CHANNELS.chooseAndImportBook, (event) => {
    assertTrustedSender(event)
    return asResult(async () => {
      const e2ePath = process.env.CONGREAD_E2E_IMPORT_PATH
      if (process.env.CONGREAD_E2E_MODE === '1' && e2ePath) {
        return books.import(path.resolve(e2ePath))
      }
      const result = await dialog.showOpenDialog({
        title: '导入 TXT 书籍',
        properties: ['openFile'],
        filters: [{ name: 'TXT 文本', extensions: ['txt'] }],
      })
      if (result.canceled || !result.filePaths[0]) return null
      return books.import(result.filePaths[0])
    }, '导入失败，请稍后重试。')
  })

  register(IPC_CHANNELS.readBook, (event, bookId: unknown) => {
    assertTrustedSender(event)
    return asResult(async () => {
      assertBookId(bookId)
      return books.read(bookId)
    }, '无法打开书籍，请稍后重试。')
  })

  register(IPC_CHANNELS.deleteBook, (event, bookId: unknown) => {
    assertTrustedSender(event)
    return asResult(async () => {
      assertBookId(bookId)
      await books.delete(bookId)
      return true as const
    }, '无法删除书籍，请稍后重试。')
  })

  register(IPC_CHANNELS.updateProgress, (event, input: unknown) => {
    assertTrustedSender(event)
    return asResult(async () => {
      assertProgress(input)
      return library.updateProgress(input.bookId, input.anchorOffset)
    }, '阅读进度保存失败。')
  })

  register(IPC_CHANNELS.getSettings, (event) => {
    assertTrustedSender(event)
    return asResult(() => settings.get(), '无法读取阅读设置。')
  })

  register(IPC_CHANNELS.updateSettings, (event, input: unknown) => {
    assertTrustedSender(event)
    return asResult(async () => {
      assertSettings(input)
      return settings.update(input)
    }, '阅读设置保存失败。')
  })

  register(V1_IPC_CHANNELS.annotations.create, annotationCreateHandler(userDataPath, repositories?.annotations, () => disposed))
  register(V1_IPC_CHANNELS.annotations.list, annotationsListHandler(repositories?.annotations, () => disposed))
  register(V1_IPC_CHANNELS.annotations.deleteBookmark, bookmarkDeleteHandler(repositories?.annotations, () => disposed))

  } catch (error) {
    disposed = true
    for (const channel of registeredChannels.reverse()) ipcMain.removeHandler(channel)
    repositories?.close()
    throw error
  }

  return () => {
    if (disposed) return
    disposed = true
    for (const channel of registeredChannels.reverse()) ipcMain.removeHandler(channel)
    repositories?.close()
  }
}
