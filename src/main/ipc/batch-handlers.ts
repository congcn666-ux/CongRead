import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { writeExport } from '../services/export/write'
import { clipboard, dialog, type IpcMainInvokeEvent } from 'electron'
import { IPC_CHANNELS, type BatchProgress } from '../../shared/ipc-contract'
import { MAX_IMPORT_PATHS } from '../../shared/validation'
import type { SqliteImportJobs } from '../db/import-jobs'
import type { BookImportService } from '../services/book-import-service'
import { AppError, asResult } from '../services/errors'
import { collectDrop, collectFolder } from '../services/import/scan'
import { importCandidates, importSelection, type BatchOptions } from '../services/import/selection'
import { assertTrustedSender } from './trusted-sender'

const MAX_DROP_PATH_LENGTH = 32_767

function parseDroppedPaths(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_IMPORT_PATHS) return undefined
  const result: string[] = []
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) return undefined
    const file = value[index]
    if (typeof file !== 'string' || file.length === 0 || file.length > MAX_DROP_PATH_LENGTH || file.includes('\0')) {
      return undefined
    }
    result.push(file)
  }
  return result
}

export function batchHandlers(books: BookImportService, userData: string, jobs?: SqliteImportJobs) {
  let active: { id: string; sender: Electron.WebContents; controller: AbortController; done: Promise<unknown> } | undefined
  let closed = false
  let report: { sender: Electron.WebContents; id: string; text: string } | undefined

  async function run(event: IpcMainInvokeEvent, folder: boolean, id: string, signal: AbortSignal, dropped?: string[]) {
    const { sender } = event
    const testPath = process.env.CONGREAD_E2E_IMPORT_PATH
    if (!dropped && !folder && process.env.CONGREAD_E2E_MODE === '1' && testPath) {
      return books.import(path.resolve(testPath), { signal })
    }
    const { canceled, filePaths } = dropped ? { canceled: false, filePaths: dropped } : await dialog.showOpenDialog(folder ? {
      title: '导入文件夹', properties: ['openDirectory'],
    } : {
      title: '导入电子书（可多选）', properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '支持的电子书（TXT / EPUB / PDF）', extensions: ['txt', 'epub', 'pdf'] },
        { name: 'TXT 文本', extensions: ['txt'] },
        { name: 'EPUB 电子书', extensions: ['epub'] },
        { name: 'PDF 文档', extensions: ['pdf'] },
      ],
    })
    assertTrustedSender(event)
    if (canceled || !filePaths[0] || signal.aborted) return null
    function progress(total: number | null, item?: BatchProgress['item']) {
      if (sender.isDestroyed()) return
      try { assertTrustedSender(event) } catch { return }
      sender.send(IPC_CHANNELS.batchProgress, { id, total, item })
    }
    if (!dropped && !folder && filePaths.length === 1) return importSelection(books, filePaths, jobs, { signal })
    if (folder || dropped) progress(null)
    const candidates = folder || dropped
      ? await (dropped ? collectDrop(dropped, books.formats, signal)
        : collectFolder(filePaths[0], books.formats, signal)).catch(error => {
        if (signal.aborted) return []
        throw error
      })
      : filePaths.map(filePath => ({ filePath }))
    if (signal.aborted) return null
    progress(candidates.length)
    const onResult: BatchOptions['onResult'] = (index, result) => progress(candidates.length, {
      index, name: path.basename(candidates[index]!.filePath), code: result.ok ? null : result.error.code,
    })
    const results = await importCandidates(books, candidates, { jobs, signal, onResult })
    const text = results.flatMap((item, index) => item.ok ? [] : [(index + 1) + '\t' + item.error.code]).join('\n')
    if (text) report = { sender, id, text }
    return results.map((item, index) => ({ ...item, batchId: id, name: path.basename(candidates[index]!.filePath) }))
  }

  return {
    choose(event: IpcMainInvokeEvent, source?: unknown, paths?: unknown) {
      assertTrustedSender(event)
      return asResult(async () => {
        const dropped = source === 'drop' ? parseDroppedPaths(paths) : undefined
        if (closed || active || (!dropped && source !== undefined && source !== 'folder')) {
          throw new AppError('INVALID_REQUEST', '当前无法发起导入。')
        }
        report = undefined
        const id = randomUUID(), controller = new AbortController()
        const abort = () => controller.abort()
        const { sender } = event
        sender.once('destroyed', abort)
        const done = run(event, source === 'folder', id, controller.signal, dropped)
        active = { id, sender, controller, done }
        try { return await done } finally {
          sender.removeListener('destroyed', abort)
          active = undefined
        }
      }, '导入失败，请稍后重试。')
    },
    report(event: IpcMainInvokeEvent, id: unknown, action: unknown) {
      assertTrustedSender(event)
      return asResult(async () => {
        const current = report
        if (!current || current.id !== id || current.sender !== event.sender || closed) return false
        if (action === 'copy') {
          clipboard.writeText(current.text)
          return true
        }
        if (action !== 'save') throw new AppError('INVALID_REQUEST', '未知的导出方式。')
        const { canceled, filePath } = await dialog.showSaveDialog({
          title: '导出错误码', defaultPath: '导入错误码.txt',
          filters: [{ name: 'TXT 文本', extensions: ['txt'] }],
          properties: ['showOverwriteConfirmation', 'dontAddToRecent'],
        })
        if (canceled) return false
        if (!path.isAbsolute(filePath) || path.extname(filePath).toLowerCase() !== '.txt' ||
          filePath.slice(path.parse(filePath).root.length).includes(':')) {
          throw new AppError('INVALID_REQUEST', '请保存为 TXT 文件。')
        }
        await writeExport(userData, filePath, current.text, () => {
          assertTrustedSender(event)
          if (closed || report !== current) throw new AppError('CANCELLED', '导入结果已过期。')
        })
        return true
      }, '无法输出错误码，请重试。')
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
