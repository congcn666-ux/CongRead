// @vitest-environment node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createStorageLogger, type StorageLogRecord } from '../../src/main/db/storage-startup'
import { mapDatabaseError } from '../../src/main/db/connection'
import { annotationHandlers } from '../../src/main/ipc/annotation-handlers'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import { pathToFileURL } from 'node:url'
import type { IpcMainInvokeEvent } from 'electron'
import { createTxtLocator } from '../../src/shared/locator'
import { productError } from '../../src/main/services/errors'

const BODY_SENTINEL = 'SECRET_BOOK_BODY_9F3A'
const NOTE_SENTINEL = 'SECRET_READER_NOTE_7C2E'
const QUOTE_SENTINEL = 'SECRET_BOOKMARK_QUOTE_4B8D'
const PATH_SENTINEL = 'C:\\Users\\secret-user-8e1a\\private-books\\diary.txt'

describe('Q07-04 日志与错误脱敏边界', () => {
  it('createStorageLogger 在运行期强制按白名单过滤字段和值，阻断正文、笔记、路径和堆栈进入日志', () => {
    const lines: string[] = []
    const logger = createStorageLogger(line => lines.push(line))

    logger({
      event: 'storage_startup',
      result: 'failed',
      stage: 'inspect',
      reason: `SQLITE_CORRUPT: ${PATH_SENTINEL} ${BODY_SENTINEL}`,
      runId: `../../${PATH_SENTINEL}`,
      text: BODY_SENTINEL,
      note: NOTE_SENTINEL,
      quote: QUOTE_SENTINEL,
      path: PATH_SENTINEL,
      stack: `Error at ${PATH_SENTINEL}:1:1`,
    } as unknown as StorageLogRecord)

    expect(lines).toHaveLength(1)
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>
    expect(Object.keys(parsed).sort()).toEqual(['event', 'reason', 'result', 'stage'])
    expect(parsed).toEqual({
      event: 'storage_startup',
      result: 'failed',
      stage: 'inspect',
      reason: 'FAILED',
    })
    for (const secret of [BODY_SENTINEL, NOTE_SENTINEL, QUOTE_SENTINEL, 'secret-user-8e1a', 'SQLITE_']) {
      expect(lines[0]).not.toContain(secret)
    }

    // 合法白名单值保留
    logger({
      event: 'storage_stable',
      result: 'ready',
      stage: 'stable_marker',
      reason: 'MARKER_VERIFIED',
      runId: 'a'.repeat(32),
    })
    expect(JSON.parse(lines[1]!)).toEqual({
      event: 'storage_stable',
      result: 'ready',
      stage: 'stable_marker',
      reason: 'MARKER_VERIFIED',
      runId: 'a'.repeat(32),
    })
  })

  it('SQLite 原生错误与批注/笔记 IPC 异常路径不泄露正文、笔记、摘录、真实路径或 SQLITE 原生文案', async () => {
    const nativeSqliteErr = Object.assign(
      new Error(`SQLITE_CANTOPEN: unable to open database file ${PATH_SENTINEL} (${NOTE_SENTINEL})`),
      { errcode: 14, errstr: `cannot open ${PATH_SENTINEL}` },
    )
    const mapped = mapDatabaseError(nativeSqliteErr)
    const serializedDbErr = JSON.stringify(productError(mapped))
    for (const secret of [PATH_SENTINEL, 'secret-user-8e1a', NOTE_SENTINEL, 'SQLITE_']) {
      expect(serializedDbErr).not.toContain(secret)
    }

    const mainDir = path.resolve('dist/main')
    const url = pathToFileURL(path.join(mainDir, '../renderer/main_window/index.html')).href
    const frame = { url }
    const sender = { mainFrame: frame }
    const revoke = trustIpcWebContents(sender as never, { mainBundleDirectory: mainDir, rendererName: 'main_window' })
    const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent
    const bookId = '11111111-1111-4111-8111-111111111111'

    const failingRepo = {
      create: vi.fn().mockRejectedValue(new Error(`failed ${PATH_SENTINEL} ${NOTE_SENTINEL} ${QUOTE_SENTINEL} ${BODY_SENTINEL}`)),
      listMarks: vi.fn().mockRejectedValue(new Error(`SQLITE_IOERR ${PATH_SENTINEL}`)),
      update: vi.fn().mockRejectedValue(new Error(`update failed ${NOTE_SENTINEL} ${PATH_SENTINEL}`)),
      deleteMark: vi.fn().mockRejectedValue(new Error(`delete failed ${PATH_SENTINEL}`)),
    }
    const handlers = annotationHandlers(path.resolve('tmp-profile'), failingRepo as never, () => false)

    try {
      const locator = createTxtLocator(0, 100, { exact: QUOTE_SENTINEL })
      const createRes = await handlers.create(event, {
        bookId,
        kind: 'note',
        start: locator,
        end: createTxtLocator(QUOTE_SENTINEL.length, 100, { exact: QUOTE_SENTINEL }),
        quote: QUOTE_SENTINEL,
        note: NOTE_SENTINEL,
      })
      const updateRes = await handlers.update(event, {
        bookId,
        annotationId: '22222222-2222-4222-8222-222222222222',
        kind: 'note',
        note: NOTE_SENTINEL,
        expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
      })
      const listRes = await handlers.listMarks(event, { bookId, cursor: null, pageSize: 20 })
      const deleteRes = await handlers.deleteMark(event, {
        bookId,
        annotationId: '22222222-2222-4222-8222-222222222222',
        expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
      })

      for (const response of [createRes, updateRes, listRes, deleteRes]) {
        expect(response.ok).toBe(false)
        const text = JSON.stringify(response)
        for (const secret of [BODY_SENTINEL, NOTE_SENTINEL, QUOTE_SENTINEL, 'secret-user-8e1a', 'SQLITE_']) {
          expect(text).not.toContain(secret)
        }
      }
    } finally {
      revoke()
    }
  })

  it('源码配置关闭 PDF.js WARNINGS 控制台输出、捕获编码 Worker 顶层异常并安装主进程脱敏异常兜底', () => {
    const pdfEngine = readFileSync(path.resolve('src/renderer/features/pdf/engine.ts'), 'utf8')
    expect(pdfEngine).toContain('VerbosityLevel.ERRORS')

    const encodingWorkerEntry = readFileSync(path.resolve('src/main/services/encoding-worker-entry.ts'), 'utf8')
    expect(encodingWorkerEntry).toContain('try {')
    expect(encodingWorkerEntry).toContain('catch')

    const appTs = readFileSync(path.resolve('src/main/app.ts'), 'utf8')
    expect(appTs).toContain("process.on('unhandledRejection'")
    expect(appTs).toContain("process.on('uncaughtException'")

    const snapshotCollector = readFileSync(path.resolve('src/main/services/backup/snapshot-collector.ts'), 'utf8')
    expect(snapshotCollector).not.toContain("throw new AppError('STORAGE_FAILED', match.reason)")
  })
})
