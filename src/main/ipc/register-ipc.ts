import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { IPC_CHANNELS, type UpdateProgressInput } from '../../shared/ipc-contract'
import type { ReaderSettingsUpdate } from '../../shared/models'
import { MAX_CANONICAL_TEXT_UNITS, MAX_FONT_SIZE, MIN_FONT_SIZE, isLanguageMode, isReadingMode, isThemeMode } from '../../shared/models'
import { DEFAULT_READER_TYPOGRAPHY, isReaderTypography } from '../../shared/reader-typography'
import { isBookPreferencesOverride, type BookPreferencesOverride } from '../../shared/reader-preferences'
import { isBoundedLocator, validateV1IpcRequest } from '../../shared/validation'
import { EpubBookStore, PdfBookStore } from '../formats'
import { extractEpubCover } from '../services/covers/epub-cover'
import { AppError, asResult } from '../services/errors'
import { BookImportService } from '../services/book-import-service'
import { LibraryRepository } from '../services/library-repository'
import { SettingsRepository } from '../services/settings-repository'
import type { RepositoryContext, SettingsRepositoryContract } from '../services/repository-contracts'
import { assertTrustedSender } from './trusted-sender'
import type { PostImportQueue } from '../services/import/post-processing-queue'
import type { TaskCoordinator } from '../services/tasks/coordinator'
import { V1_IPC_CHANNELS } from '../../shared/ipc'
import { annotationHandlers } from './annotation-handlers'
import { exportBookHandler } from './export-book'
import { backupCreateHandler } from './backup-create'
import { restoreHandlers } from './backup-restore'
import { writeExport } from '../services/export/write'
import { bookmarkDeleteHandler } from './delete-bookmark'
import { annotationsListHandler } from './list-annotations'
import { createEncodingSwitchHandlers, type RunEncodingSwitch } from './encoding-switch-handlers'
import { libraryOrganizationHandlers } from './library-organization-handlers'
import { trashPurgeHandlers } from './trash-purge-handlers'
import { readingActivityHandler } from './reading-activity'
import { coverHandler } from './cover-handler'
import { metadataHandler } from './metadata-handler'
import { batchHandlers } from './batch-handlers'
import { resolveMainLocale } from './locale'

const PROGRESS_ALLOWED_KEYS = new Set(['bookId', 'anchorOffset', 'locator', 'percentage'])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function assertBookId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error('Invalid book id')
  }
}

function assertProgress(value: unknown): asserts value is UpdateProgressInput {
  if (!isPlainRecord(value)) throw new Error('Invalid progress')
  if (Object.keys(value).some(key => !PROGRESS_ALLOWED_KEYS.has(key))) throw new Error('Invalid progress')
  assertBookId(value.bookId)
  if (typeof value.anchorOffset !== 'number' || !Number.isSafeInteger(value.anchorOffset) ||
    value.anchorOffset < 0 || value.anchorOffset > MAX_CANONICAL_TEXT_UNITS) {
    throw new Error('Invalid anchor offset')
  }
  if (value.locator !== undefined && !isBoundedLocator(value.locator)) {
    throw new Error('Invalid locator')
  }
  if (value.percentage !== undefined &&
    (typeof value.percentage !== 'number' || !Number.isFinite(value.percentage) || value.percentage < 0 || value.percentage > 100)) {
    throw new Error('Invalid percentage')
  }
}

function assertSettings(value: unknown): asserts value is ReaderSettingsUpdate {
  if (!isPlainRecord(value)) {
    throw new AppError('INVALID_REQUEST', '阅读设置无效。')
  }
  const { fontSize, themeMode, readingMode, language, ...typography } = value as Record<string, unknown>
  const fields = Object.entries(typography)
  const suppliedFields = fields.filter(([, field]) => field !== undefined)
  if (
    (fontSize === undefined && themeMode === undefined && readingMode === undefined && language === undefined && suppliedFields.length === 0) ||
    fields.some(([key]) => !Object.hasOwn(DEFAULT_READER_TYPOGRAPHY, key)) ||
    !isReaderTypography({ ...DEFAULT_READER_TYPOGRAPHY, ...Object.fromEntries(suppliedFields) }) ||
    (fontSize !== undefined &&
      (typeof fontSize !== 'number' || !Number.isFinite(fontSize) || fontSize < MIN_FONT_SIZE || fontSize > MAX_FONT_SIZE)) ||
    (themeMode !== undefined && !isThemeMode(themeMode)) ||
    (readingMode !== undefined && !isReadingMode(readingMode)) ||
    (language !== undefined && !isLanguageMode(language))
  ) {
    throw new AppError('INVALID_REQUEST', '阅读设置无效。')
  }
}

export function registerIpcHandlers(userDataPath: string, repositories?: RepositoryContext, postImportQueue?: PostImportQueue,
  runEncodingSwitch?: RunEncodingSwitch, onSearchSourceCommitted?: (bookId: string) => void,
  onTrashed?: (bookId: string) => void, coordinator?: TaskCoordinator, epubStore?: EpubBookStore) {
  const library = repositories?.library ?? new LibraryRepository(userDataPath)
  const settings: SettingsRepositoryContract = repositories?.settings ?? new SettingsRepository(userDataPath)
  const resolvedEpubStore = epubStore ?? new EpubBookStore(userDataPath)
  const resolvedPdfStore = new PdfBookStore(userDataPath)
  const books = new BookImportService(userDataPath, library, postImportQueue, {
    epubStore: resolvedEpubStore,
    pdfStore: resolvedPdfStore,
    covers: repositories?.covers,
    prepareEpubCover: extractEpubCover,
  })
  const getLocale = () => resolveMainLocale(settings)
  const encodingSwitch = createEncodingSwitchHandlers(runEncodingSwitch)
  const batch = batchHandlers(books, userDataPath, repositories?.importJobs, getLocale)
  const stats = readingActivityHandler(repositories)
  const registeredChannels: string[] = []
  let disposed = false
  const restores = restoreHandlers(userDataPath, repositories?.prepareRestore, () => disposed, coordinator, onSearchSourceCommitted, getLocale)
  const trashPurge = trashPurgeHandlers(userDataPath, repositories, () => disposed,
    (bookId, action) => encodingSwitch.runBookDeletion(bookId, action), postImportQueue, onTrashed, coordinator)
  const register = (channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, listener)
    registeredChannels.push(channel)
  }

  try {
  register(IPC_CHANNELS.listBooks, (event) => {
    assertTrustedSender(event)
    return asResult(() => library.list(), '无法读取书架，请稍后重试。')
  })

  register(IPC_CHANNELS.chooseAndImportBook, batch.choose)
  register(V1_IPC_CHANNELS.backup.create, backupCreateHandler(userDataPath, repositories?.saveBackup, () => disposed, coordinator, getLocale))
  register(V1_IPC_CHANNELS.backup.restore, restores.restore)
  register(IPC_CHANNELS.batchReport, batch.report)
  register(IPC_CHANNELS.cancelBatch, batch.cancel)

  register(IPC_CHANNELS.readBook, (event, bookId: unknown) => {
    assertTrustedSender(event)
    return asResult(async () => {
      assertBookId(bookId)
      return books.read(bookId)
    }, '无法打开书籍，请稍后重试。')
  })

  register(IPC_CHANNELS.previewEncoding, (event, bookId: unknown, encoding: unknown, limit: unknown) => {
    assertTrustedSender(event)
    return asResult(async () => {
      assertBookId(bookId)
      return books.previewEncoding(bookId, encoding, limit)
    }, '无法预览书籍编码，请稍后重试。')
  })

  register(IPC_CHANNELS.switchEncoding, encodingSwitch.switchEncoding)
  register(IPC_CHANNELS.cancelEncoding, encodingSwitch.cancelEncoding)

  register(IPC_CHANNELS.deleteBook, (event, bookId: unknown) => {
    assertTrustedSender(event)
    return asResult(async () => {
      assertBookId(bookId)
      return encodingSwitch.runBookDeletion(bookId, async () => {
        const receipt = await books.delete(bookId)
        if (receipt !== true) {
          postImportQueue?.cancelForTrash(bookId)
          onTrashed?.(bookId)
        }
        return receipt
      })
    }, '无法删除书籍，请稍后重试。')
  })

  register(IPC_CHANNELS.updateProgress, (event, input: unknown) => {
    assertTrustedSender(event)
    return asResult(async () => {
      assertProgress(input)
      encodingSwitch.assertBookIdle(input.bookId)
      return library.updateProgress(input.bookId, input.anchorOffset, input.locator, input.percentage)
    }, '阅读进度保存失败。')
  })

  register(V1_IPC_CHANNELS.reader.updateProgress, (event, input: unknown) => {
    assertTrustedSender(event)
    return asResult(async () => {
      if (!validateV1IpcRequest(V1_IPC_CHANNELS.reader.updateProgress, input)) {
        throw new AppError('INVALID_REQUEST', '阅读位置无效。')
      }
      const { bookId, locator } = input as { bookId: string; locator: import('../../shared/locator').Locator }
      encodingSwitch.assertBookIdle(bookId)
      const offset = locator.format === 'txt' ? locator.offset : 0
      const updated = await library.updateProgress(bookId, offset, locator)
      return { locator: updated.progress.locator ?? locator, updatedAt: updated.progress.updatedAt ?? new Date().toISOString() }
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

  register(IPC_CHANNELS.getBookPreferences, (event, bookId: unknown) => {
    assertTrustedSender(event)
    return asResult(async () => {
      assertBookId(bookId)
      return settings.getBookPreferences ? settings.getBookPreferences(bookId) : null
    }, '无法读取单书阅读偏好。')
  })

  register(IPC_CHANNELS.updateBookPreferences, (event, bookId: unknown, input: unknown) => {
    assertTrustedSender(event)
    return asResult(async () => {
      assertBookId(bookId)
      if (input !== null && !isBookPreferencesOverride(input)) {
        throw new AppError('INVALID_REQUEST', '单书阅读偏好无效。')
      }
      return settings.updateBookPreferences ? settings.updateBookPreferences(bookId, input as BookPreferencesOverride | null) : null
    }, '单书阅读偏好保存失败。')
  })

  const annotations = annotationHandlers(userDataPath, repositories?.annotations, () => disposed, onSearchSourceCommitted, resolvedEpubStore, resolvedPdfStore)
  register(V1_IPC_CHANNELS.annotations.create, annotations.create)
  register(V1_IPC_CHANNELS.annotations.listMarks, annotations.listMarks)
  register(V1_IPC_CHANNELS.annotations.update, annotations.update)
  register(V1_IPC_CHANNELS.annotations.deleteMark, annotations.deleteMark)
  register(V1_IPC_CHANNELS.annotations.exportBook, exportBookHandler(
    repositories?.annotations?.exportBook?.bind(repositories.annotations),
    (destination, text, check) => writeExport(userDataPath, destination, text, check), () => disposed, getLocale))
  register(V1_IPC_CHANNELS.annotations.list, annotationsListHandler(repositories?.annotations, () => disposed))
  register(V1_IPC_CHANNELS.annotations.deleteBookmark, bookmarkDeleteHandler(repositories?.annotations, () => disposed, onSearchSourceCommitted))

  const organization = libraryOrganizationHandlers(repositories?.libraryOrganization, () => disposed, onSearchSourceCommitted,
    bookId => { void postImportQueue?.resumeAnalysis(bookId).catch(() => undefined) })
  register(V1_IPC_CHANNELS.library.cover, coverHandler(userDataPath, repositories, () => disposed, onSearchSourceCommitted, getLocale))
  register(V1_IPC_CHANNELS.library.metadata, metadataHandler(repositories?.books, () => disposed, onSearchSourceCommitted))
  register(V1_IPC_CHANNELS.library.shelfPage, organization.shelfPage)
  register(V1_IPC_CHANNELS.library.trashPage, organization.trashPage)
  register(V1_IPC_CHANNELS.library.restoreBook, organization.restoreBook)
  register(V1_IPC_CHANNELS.library.purgeBook, trashPurge.purgeBook)
  register(V1_IPC_CHANNELS.library.emptyTrash, trashPurge.emptyTrash)
  register(V1_IPC_CHANNELS.library.emptyTrashStatus, trashPurge.emptyTrashStatus)
  register(V1_IPC_CHANNELS.library.tagPage, organization.tagPage)
  register(V1_IPC_CHANNELS.library.organize, organization.organize)
  register(V1_IPC_CHANNELS.library.saveTag, organization.saveTag)
  register(V1_IPC_CHANNELS.library.deleteTag, organization.deleteTag)
  register(V1_IPC_CHANNELS.stats.activity, stats.activity)
  register(V1_IPC_CHANNELS.stats.summary, stats.summary)
  register(V1_IPC_CHANNELS.stats.clear, stats.clear)

  } catch (error) {
    disposed = true
    for (const channel of registeredChannels.reverse()) ipcMain.removeHandler(channel)
    repositories?.close()
    throw error
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    const imports = batch.close()
    stats.dispose()
    for (const channel of registeredChannels.reverse()) ipcMain.removeHandler(channel)
    const pending = encodingSwitch.close()
    const purgeShutdown = trashPurge.dispose()
    const restoreShutdown = restores.dispose()
    if (pending || imports || purgeShutdown || restoreShutdown) {
      return Promise.all([pending, imports, purgeShutdown, restoreShutdown]).then(() => repositories?.close())
    }
    repositories?.close()
  }
  return Object.assign(dispose, { quiesceEncoding: encodingSwitch.close, quiesceImports: batch.close })
}
