import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { writeExport } from '../services/export/write'
import { clipboard, dialog, type IpcMainInvokeEvent } from 'electron'
import { IPC_CHANNELS, type BatchProgress } from '../../shared/ipc-contract'
import { MAX_IMPORT_PATHS } from '../../shared/validation'
import type { SqliteImportJobs } from '../db/import-jobs'
import type { BookImportService } from '../services/book-import-service'
import { AppError, asResult } from '../services/errors'
import { collectDrop, collectFolder, type ImportCandidate } from '../services/import/scan'
import { importCandidates, importSelection, type BatchOptions } from '../services/import/selection'
import type { MainLocaleResolver } from './locale'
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

async function importSample(books: BookImportService, signal: AbortSignal) {
  const directory = await mkdtemp(path.join(tmpdir(), 'congread-sample-'))
  try {
    const file = path.join(directory, '过桥的风.txt')
    await writeFile(file, SAMPLE_TEXT, { flag: 'wx', signal })
    return await books.import(file, { signal })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const SAMPLE_TEXT = `第一章 桥上的铃

　　拆桥的前一天，阿澄去收最后一枚铜铃。它挂在桥洞里，得等退潮，才能踩着湿滑的石阶够到。

　　“别摘。”撑船的婆婆把竹篙抵住石壁，“再等一班船。”

　　河上早就没有渡船了。阿澄低头看表，四点五十七分。三分钟后，对岸小学放学，几十双鞋底先后跑上木桥，铃铛便在她手心里一个劲儿地跳。

第二章 放学以后

　　新桥通车那天，阿澄把铃挂在了自家修车铺的檐下。风从桥面过来，吹得门前的日历翻了两页，铜铃却一声不响。

　　五点刚过，一个背书包的孩子踮起脚，伸手拨了一下。

　　“婆婆，我回来啦！”

　　里屋有人应了一声。阿澄这才知道，那天她们等的是哪一班船。`

export function batchHandlers(books: BookImportService, userData: string, jobs?: SqliteImportJobs,
  getLocale?: MainLocaleResolver) {
  let active: { id: string; sender: Electron.WebContents; controller: AbortController; done: Promise<unknown> } | undefined
  let closed = false
  let report: { sender: Electron.WebContents; id: string; text: string; failed: ImportCandidate[] } | undefined

  async function run(event: IpcMainInvokeEvent, folder: boolean, id: string, signal: AbortSignal, dropped?: string[], retry?: ImportCandidate[]) {
    const { sender } = event
    function progress(total: number | null, item?: BatchProgress['item']) {
      if (sender.isDestroyed()) return
      try { assertTrustedSender(event) } catch { return }
      sender.send(IPC_CHANNELS.batchProgress, { id, total, item })
    }
    let candidates: ImportCandidate[]
    if (retry) {
      // Revalidate each original file under its original root, without replaying stale scan errors.
      candidates = retry.map(({ filePath, allowedRoot }) => ({ filePath, allowedRoot }))
    } else {
      const testPath = process.env.CONGREAD_E2E_IMPORT_PATH
      if (!dropped && !folder && process.env.CONGREAD_E2E_MODE === '1' && testPath) {
        return books.import(path.resolve(testPath), { signal })
      }
      const locale = !dropped && getLocale ? await getLocale() : 'zh-CN'
      const { canceled, filePaths } = dropped ? { canceled: false, filePaths: dropped } : await dialog.showOpenDialog(folder ? {
        title: locale === 'en' ? 'Import Folder' : '导入文件夹', properties: ['openDirectory'],
      } : {
        title: locale === 'en' ? 'Import Ebooks' : '导入电子书（可多选）', properties: ['openFile', 'multiSelections'],
        filters: locale === 'en' ? [
          { name: 'Supported Ebooks (TXT / EPUB / PDF)', extensions: ['txt', 'epub', 'pdf'] },
          { name: 'TXT Text', extensions: ['txt'] },
          { name: 'EPUB Ebook', extensions: ['epub'] },
          { name: 'PDF Document', extensions: ['pdf'] },
        ] : [
          { name: '支持的电子书（TXT / EPUB / PDF）', extensions: ['txt', 'epub', 'pdf'] },
          { name: 'TXT 文本', extensions: ['txt'] },
          { name: 'EPUB 电子书', extensions: ['epub'] },
          { name: 'PDF 文档', extensions: ['pdf'] },
        ],
      })
      assertTrustedSender(event)
      if (canceled || !filePaths[0] || signal.aborted) return null
      if (!dropped && !folder && filePaths.length === 1) return importSelection(books, filePaths, jobs, { signal })
      if (folder || dropped) progress(null)
      candidates = folder || dropped
        ? await (dropped ? collectDrop(dropped, books.formats, signal)
          : collectFolder(filePaths[0], books.formats, signal)).catch(error => {
          if (signal.aborted) return []
          throw error
        })
        : filePaths.map(filePath => ({ filePath }))
    }
    if (signal.aborted) return null
    progress(candidates.length)
    const onResult: BatchOptions['onResult'] = (index, result) => progress(candidates.length, {
      index, name: path.basename(candidates[index]!.filePath), code: result.ok ? null : result.error.code,
    })
    const results = await importCandidates(books, candidates, { jobs, signal, onResult })
    const text = results.flatMap((item, index) => item.ok ? [] : [(index + 1) + '\t' + item.error.code]).join('\n')
    if (text) {
      const failed = candidates.filter((_, index) => {
        const result = results[index]!
        return !result.ok && result.error.code !== 'DUPLICATE_BOOK' && result.error.code !== 'CANCELLED'
      })
      report = { sender, id, text, failed }
    }
    return results.map((item, index) => ({ ...item, batchId: id, name: path.basename(candidates[index]!.filePath) }))
  }

  return {
    choose(event: IpcMainInvokeEvent, source?: unknown, paths?: unknown) {
      assertTrustedSender(event)
      return asResult(async () => {
        const dropped = source === 'drop' ? parseDroppedPaths(paths) : undefined
        const retry = source === 'retry' && report && report.sender === event.sender && report.id === paths
          ? report.failed : undefined
        if (closed || active || (!retry?.length && !dropped && source !== undefined && source !== 'folder' && source !== 'sample')) {
          throw new AppError('INVALID_REQUEST', '当前无法发起导入。')
        }
        report = undefined
        const id = randomUUID(), controller = new AbortController()
        const abort = () => controller.abort()
        const { sender } = event
        sender.once('destroyed', abort)
        const done = source === 'sample' ? importSample(books, controller.signal) : run(event, source === 'folder', id, controller.signal, dropped, retry)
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
        const locale = getLocale ? await getLocale() : 'zh-CN'
        const { canceled, filePath } = await dialog.showSaveDialog({
          title: locale === 'en' ? 'Export Error Codes' : '导出错误码',
          defaultPath: locale === 'en' ? 'import-error-codes.txt' : '导入错误码.txt',
          filters: [{ name: locale === 'en' ? 'TXT Text' : 'TXT 文本', extensions: ['txt'] }],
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
