import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { dialog, type IpcMainInvokeEvent } from 'electron'
import { IPC_CHANNELS, type BatchProgress } from '../../shared/ipc-contract'
import type { SqliteImportJobs } from '../db/import-jobs'
import type { BookImportService } from '../services/book-import-service'
import { AppError, asResult } from '../services/errors'
import { collectFolder } from '../services/import/scan'
import { importCandidates, importSelection, type BatchOptions } from '../services/import/selection'
import { assertTrustedSender } from './trusted-sender'

export function batchHandlers(books: BookImportService, jobs?: SqliteImportJobs) {
  let active: { id: string; sender: Electron.WebContents; controller: AbortController; done: Promise<unknown> } | undefined
  let closed = false

  async function run({ sender }: IpcMainInvokeEvent, folder: boolean, id: string, signal: AbortSignal) {
    const testPath = process.env.CONGREAD_E2E_IMPORT_PATH
    if (!folder && process.env.CONGREAD_E2E_MODE === '1' && testPath) {
      return books.import(path.resolve(testPath), { signal })
    }
    const { canceled, filePaths } = await dialog.showOpenDialog(folder ? {
      title: '导入文件夹', properties: ['openDirectory'],
    } : {
      title: '导入 TXT 书籍（可多选）', properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'TXT 文本', extensions: ['txt'] }],
    })
    if (canceled || !filePaths[0] || signal.aborted) return null
    function progress(total: number | null, item?: BatchProgress['item']) {
      if (!sender.isDestroyed()) sender.send(IPC_CHANNELS.batchProgress, { id, total, item })
    }
    if (!folder && filePaths.length === 1) return importSelection(books, filePaths, jobs, { signal })
    if (folder) progress(null)
    const candidates = folder
      ? await collectFolder(filePaths[0], books.formats, signal).catch(error => {
        if (signal.aborted) return []
        throw error
      })
      : filePaths.map(filePath => ({ filePath }))
    if (signal.aborted) return null
    progress(candidates.length)
    const onResult: BatchOptions['onResult'] = (index, result) => progress(candidates.length, {
      index, name: path.basename(candidates[index]!.filePath), code: result.ok ? null : result.error.code,
    })
    return importCandidates(books, candidates, { jobs, signal, onResult })
  }

  return {
    choose(event: IpcMainInvokeEvent, source?: unknown) {
      assertTrustedSender(event)
      return asResult(async () => {
        if (closed || active || (source !== undefined && source !== 'folder')) {
          throw new AppError('INVALID_REQUEST', '当前无法发起导入。')
        }
        const id = randomUUID(), controller = new AbortController()
        const abort = () => controller.abort()
        const { sender } = event
        sender.once('destroyed', abort)
        const done = run(event, source === 'folder', id, controller.signal)
        active = { id, sender, controller, done }
        try { return await done } finally {
          sender.removeListener('destroyed', abort)
          active = undefined
        }
      }, '导入失败，请稍后重试。')
    },
    cancel(event: IpcMainInvokeEvent, id: unknown) {
      assertTrustedSender(event)
      return asResult(async () => {
        if (!active || active.sender !== event.sender || active.id !== id) return false
        active.controller.abort()
        return true
      })
    },
    close() {
      closed = true
      active?.controller.abort()
      if (active) return Promise.allSettled([active.done])
    },
  }
}
