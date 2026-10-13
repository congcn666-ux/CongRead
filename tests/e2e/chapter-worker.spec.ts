import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { createHash } from 'node:crypto'
import * as files from 'node:fs/promises'
import path from 'node:path'
import { parseChapterWorkerMessage, type ChapterWorkerInput } from '../../src/main/services/chapters/worker-protocol'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import { DatabaseConnection } from '../../src/main/db/connection'

const root = path.resolve(__dirname, '../..'), packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const bookId = '11111111-1111-4111-8111-111111111111'
async function run(app: ElectronApplication, input: Omit<ChapterWorkerInput, 'cancellation'>, cancel: boolean) {
  return app.evaluate(async ({ app }, payload: { input: Omit<ChapterWorkerInput, 'cancellation'>; cancel: boolean }) => {
    const { Worker } = process.getBuiltinModule('node:worker_threads')
    const file = process.getBuiltinModule('node:path').join(app.getAppPath(), '.vite/build/chapter-worker.js')
    const cancellation = new SharedArrayBuffer(4), flag = new Int32Array(cancellation)
    const worker = new Worker(file, { workerData: { ...payload.input, cancellation },
      resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 } })
    return new Promise<{ code: number; messages: unknown[]; failed: boolean }>((resolve) => {
      const messages: unknown[] = []; let failed = false
      const timeout = setTimeout(() => { failed = true; void worker.terminate() }, 15000)
      worker.on('error', () => { failed = true })
      worker.on('message', (value: unknown) => {
        messages.push(value)
        if (payload.cancel && value && typeof value === 'object' && 'type' in value && value.type === 'progress' &&
          'completedUnits' in value && typeof value.completedUnits === 'number' &&
          value.completedUnits > payload.input.contentLength && value.completedUnits < payload.input.contentLength * 2) Atomics.store(flag, 0, 1)
      })
      worker.once('exit', (code) => { clearTimeout(timeout); resolve({ code, messages, failed }) })
    })
  }, { input, cancel })
}

for (const cancel of [false, true]) {
  test(`真实 Electron/ASAR 章节入口${cancel ? '计算期取消并退出' : '只读返回目录'}，独立验证线程`, async ({}, info) => {
    const userData = info.outputPath('application-data'), workerData = info.outputPath('isolated-worker-data')
    const text = cancel ? 'body\n'.repeat(1_000_000) : '第一卷 起点\n\n第一章 初见\n正文😀\n\n第二章 后续\n尾声'
    const directory = path.join(workerData, 'books', bookId), filename = path.join(directory, 'content.txt')
    await files.mkdir(directory, { recursive: true }); await files.writeFile(filename, text)
    const input = { schemaVersion: 1 as const, userData: workerData, bookId,
      contentHash: createHash('sha256').update(text).digest('hex'), contentLength: text.length }
    const before = await files.readFile(filename)
    const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
      CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: userData } })
    try {
      expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
        .toEqual({ packaged, asar: packaged })
      await (await app.firstWindow()).waitForLoadState('domcontentloaded')
      const result = await run(app, input, cancel), messages = result.messages.map(parseChapterWorkerMessage)
      expect(result.failed).toBe(false)
      if (cancel) {
        expect(result.code).not.toBe(0)
        expect(messages.some((message) => message.type === 'progress' && message.completedUnits > text.length && message.completedUnits < text.length * 2)).toBe(true)
        expect(messages.at(-1)).toEqual({ type: 'cancelled' })
        expect(messages.some((message) => message.type === 'complete')).toBe(false)
      } else {
        expect(result.code).toBe(0)
        const complete = messages.at(-1)
        expect(complete?.type).toBe('complete')
        if (complete?.type !== 'complete') throw new Error('Chapter worker did not complete')
        expect(complete.result.outline).toEqual(analyzeTxtChapters(text))
        expect(complete.result.contentHash).toBe(input.contentHash)
      }
      expect((await files.readFile(filename)).equals(before)).toBe(true)
      expect(await files.readdir(directory)).toEqual(['content.txt'])
    } finally { await app.close() }
  })
}

test('真实应用导入自动确认章节待办，目录事务与重启后阅读均保持一致', async ({}, info) => {
  const userData = info.outputPath('integrated-user-data')
  const fixture = path.join(root, 'tests', 'fixtures', '长夜样书.txt')
  const launch = async () => {
    const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
      CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: userData, CONGREAD_E2E_IMPORT_PATH: fixture } })
    const page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    return { app, page }
  }
  let { app, page } = await launch()
  try {
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    await expect(page.getByRole('button', { name: '打开《长夜样书》' })).toBeVisible()
    const books = await page.evaluate(() => window.congRead.listBooks())
    expect(books.ok).toBe(true)
    if (!books.ok) throw new Error('书籍导入失败')
    const book = books.value[0]!
    const manifest = path.join(userData, 'books', book.id, 'processing.pending.json')
    await expect.poll(async () => JSON.parse(await files.readFile(manifest, 'utf8')).pending).toEqual([])
    const readChapters = () => {
      const connection = new DatabaseConnection(path.join(userData, 'congread.sqlite')).open()
      try {
        const analysis = connection.database.prepare('SELECT content_hash AS hash, content_length AS length, rule_version AS rule, generation, chapter_count AS count FROM chapter_analyses WHERE book_id=?').get(book.id)
        const chapters = connection.database.prepare('SELECT title, sort_order AS position, start_locator_json AS start FROM chapters WHERE book_id=? ORDER BY sort_order').all(book.id)
        return { analysis, chapters }
      } finally { connection.close() }
    }
    const before = readChapters()
    expect(before.analysis).toMatchObject({ hash: book.contentHash, length: book.contentLength,
      rule: 1, count: before.chapters.length })
    expect(before.chapters.length).toBeGreaterThanOrEqual(6)
    expect(before.chapters[0]).toMatchObject({ title: '第一章 早晨', position: 0 })
    await page.getByRole('button', { name: '打开《长夜样书》' }).click()
    await expect(page.getByTestId('reader-scroll')).toBeVisible()
    await app.close()
    ;({ app, page } = await launch())
    await expect(page.getByRole('button', { name: '打开《长夜样书》' })).toBeVisible()
    expect(readChapters()).toEqual(before)
    expect(JSON.parse(await files.readFile(manifest, 'utf8')).pending).toEqual([])
  } finally { await app.close() }
})

test('真实应用重启补建无待办清单的旧书目录，不阻断阅读', async ({}, info) => {
  const userData = info.outputPath('old-book-user-data')
  const fixture = path.join(root, 'tests', 'fixtures', '长夜样书.txt')
  const launch = async () => {
    const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
      CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: userData, CONGREAD_E2E_IMPORT_PATH: fixture } })
    const page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    return { app, page }
  }
  let { app, page } = await launch()
  try {
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    await expect(page.getByRole('button', { name: '打开《长夜样书》' })).toBeVisible()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error('书籍导入失败')
    const book = books.value[0]!
    const manifest = path.join(userData, 'books', book.id, 'processing.pending.json')
    await expect.poll(async () => JSON.parse(await files.readFile(manifest, 'utf8')).pending).toEqual([])
    await app.close()
    await files.unlink(manifest)
    const filename = path.join(userData, 'congread.sqlite')
    const writer = new DatabaseConnection(filename).open()
    try {
      writer.transaction((db) => {
        db.prepare('DELETE FROM chapters WHERE book_id=?').run(book.id)
        db.prepare('DELETE FROM chapter_analyses WHERE book_id=?').run(book.id)
      })
    } finally { writer.close() }
    ;({ app, page } = await launch())
    await expect(page.getByRole('button', { name: '打开《长夜样书》' })).toBeVisible()
    await expect.poll(() => {
      const reader = new DatabaseConnection(filename).open()
      try { return reader.database.prepare('SELECT chapter_count AS n FROM chapter_analyses WHERE book_id=?').get(book.id)?.n ?? null }
      finally { reader.close() }
    }).toBeGreaterThanOrEqual(6)
    expect(await files.stat(manifest).catch(() => null)).toBeNull()
    await page.getByRole('button', { name: '打开《长夜样书》' }).click()
    await expect(page.getByTestId('reader-scroll')).toBeVisible()
  } finally { await app.close() }
})
