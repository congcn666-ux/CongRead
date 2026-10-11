import { _electron as electron, expect, test } from '@playwright/test'
import * as files from 'node:fs/promises'
import path from 'node:path'
import { DatabaseConnection } from '../../src/main/db/connection'
import { ReadOnlySearchConnection } from '../../src/main/services/search/read-only-connection'
import { SearchCacheFiles } from '../../src/main/services/search/cache-files'
import { SearchRepository } from '../../src/main/services/search/repository'
import { isIndexWorkerMessage, type IndexWorkerInput, type IndexWorkerMessage } from '../../src/main/services/search/worker-protocol'
import { isQueryWorkerMessage, type QueryWorkerInput, type QueryWorkerMessage } from '../../src/main/services/search/query-worker-protocol'

const projectRoot = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(projectRoot, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const fixturePath = path.join(projectRoot, 'tests', 'fixtures', '长夜样书.txt')
async function launch(userDataPath: string) {
  const app = await electron.launch({ executablePath, args: packaged ? [] : [projectRoot], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: userDataPath, CONGREAD_E2E_IMPORT_PATH: fixturePath } })
  expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
    .toEqual({ packaged, asar: packaged })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  return { app, page }
}

test('真实应用导入后由索引线程发布独立缓存，重启后仍可用', async ({}, info) => {
  const userData = info.outputPath('user-data')
  let { app, page } = await launch(userData)
  try {
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    await expect(page.getByRole('button', { name: '打开《长夜样书》' })).toBeVisible()
    await page.getByRole('button', { name: '打开《长夜样书》' }).click()
    const book = await page.evaluate(async () => {
      const result = await window.congRead.listBooks()
      if (!result.ok) throw new Error('Cannot read fixture library')
      return result.value[0]
    })
    const bookId = book.id
    const manifest = path.join(userData, 'books', bookId, 'processing.pending.json')
    await expect.poll(async () => JSON.parse(await files.readFile(manifest, 'utf8')).pending).toEqual(['analyze'])
    const filename = path.join(userData, 'search-cache', `${bookId}.sqlite`)
    const identity = await files.stat(filename)
    const database = new DatabaseConnection(filename, 1000, 'DELETE').open()
    try {
      expect(database.database.prepare('SELECT content_hash FROM search_books WHERE book_id=?').get(bookId)).toBeDefined()
      expect(database.database.prepare('SELECT count(*) AS n FROM search_chunks WHERE field=?').get('body')?.n).toBeGreaterThan(0)
    } finally { database.close() }
    const exact = await files.stat(filename, { bigint: true })
    const input: QueryWorkerInput = { schemaVersion: 1, filename, dev: String(exact.dev), ino: String(exact.ino),
      book: { id: book.id, contentHash: book.contentHash, format: 'txt', status: 'unread', deletedAt: null, tagIds: [] },
      query: { schemaVersion: 1, scope: { kind: 'book', bookId }, keyword: '第一章' } }
    // Exercise the actual Electron worker runtime and, in packaged mode, the actual ASAR entry.
    const messages = await app.evaluate(async ({ app }, payload: QueryWorkerInput) => {
      const { Worker } = process.getBuiltinModule('node:worker_threads')
      const workerPath = process.getBuiltinModule('node:path').join(app.getAppPath(), '.vite/build/query-worker.js')
      const execute = (data: QueryWorkerInput) => {
        const worker = new Worker(workerPath, { workerData: data })
        return new Promise<QueryWorkerMessage>((resolve, reject) => {
          let result: QueryWorkerMessage | undefined
          worker.on('message', (value: QueryWorkerMessage) => { result = value })
          worker.on('error', () => reject(new Error('Query worker failed')))
          worker.once('exit', (code) => { if (code === 0 && result) resolve(result); else reject(new Error('Query worker failed')) })
        })
      }
      return { query: await execute(payload), status: await execute({ schemaVersion: 1, filename: payload.filename,
        dev: payload.dev, ino: payload.ino, book: payload.book, mode: 'status' }) }
    }, input)
    const message = messages.query
    expect(isQueryWorkerMessage(message)).toBe(true)
    if (message.type !== 'result') throw new Error('Query worker failed')
    expect(message.status.state).toBe('ready')
    expect(message.page.items[0].snippet.text).toContain('第一章')
    expect(isQueryWorkerMessage(messages.status)).toBe(true)
    if (messages.status.type !== 'status') throw new Error('Status worker failed')
    expect(messages.status.status.state).toBe('ready')
    const ipc = await page.evaluate(async (id) => ({
      status: await window.congRead.search.status({ schemaVersion: 1, bookId: id }),
      page: await window.congRead.search.query({ schemaVersion: 1, scope: { kind: 'book', bookId: id }, keyword: '第一章', pageSize: 1 }),
      invalid: await window.congRead.search.query({ schemaVersion: 1, scope: { kind: 'library' }, keyword: '第一章' }),
    }), bookId)
    expect(ipc.status).toMatchObject({ ok: true, value: { bookId, state: 'ready' } })
    expect(ipc.page.ok).toBe(true)
    if (!ipc.page.ok) throw new Error('Search IPC failed')
    expect(ipc.page.value.items).toHaveLength(1)
    expect(ipc.page.value.items[0]!.bookId).toBe(bookId)
    expect(ipc.page.value.items[0]!.snippet.text).toContain('第一章')
    expect(ipc.invalid).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    // Exercise incremental mode in the real Electron/ASAR worker without mutating published cache or facts.
    const cache = await SearchCacheFiles.open(userData), previous = (await cache.inspectPublished(bookId))!
    const originalCache = await files.readFile(previous.filename)
    const working = await cache.create(bookId, book.contentHash)
    try {
      await working.seedFrom(previous)
      const readonly = new ReadOnlySearchConnection(working.filename)
      let generation: string
      try { generation = new SearchRepository(readonly, { readOnly: true }).getGeneration() } finally { readonly.close() }
      const reserved = await working.assertOwned()
      const delta: Omit<IndexWorkerInput, 'cancellation'> = { schemaVersion: 1, filename: working.filename,
        dev: String(reserved.dev), ino: String(reserved.ino), bookId, contentHash: book.contentHash,
        update: { bookId, contentHash: book.contentHash, expectedContentHash: book.contentHash, expectedGeneration: generation, fields: ['title'] },
        documents: [{ field: 'title', source: { id: 'title', bookId, text: '后台增量验证标题', locator: { schemaVersion: 1, format: 'txt', offset: 0 } } }] }
      const terminal = await app.evaluate(async ({ app }, payload) => {
        const { Worker } = process.getBuiltinModule('node:worker_threads')
        const entry = process.getBuiltinModule('node:path').join(app.getAppPath(), '.vite/build/search-worker.js')
        const terminals: IndexWorkerMessage[] = []
        for (const data of [payload, { ...payload, mode: 'integrity', update: undefined, documents: [] }]) {
          const worker = new Worker(entry, { workerData: { ...data, cancellation: new SharedArrayBuffer(4) } })
          terminals.push(await new Promise<IndexWorkerMessage>((resolve, reject) => {
            let last: IndexWorkerMessage | undefined
            worker.on('message', (value: IndexWorkerMessage) => { last = value })
            worker.on('error', () => reject(new Error('Index worker failed')))
            worker.once('exit', (code) => { if (code === 0 && last) resolve(last); else reject(new Error('Index worker failed')) })
          }))
        }
        return terminals
      }, delta)
      expect(terminal).toHaveLength(2)
      for (const result of terminal) { expect(isIndexWorkerMessage(result)).toBe(true); expect(result.type).toBe('complete') }
      const verify = new ReadOnlySearchConnection(working.filename)
      try {
        const repository = new SearchRepository(verify, { readOnly: true })
        expect(repository.getGeneration()).not.toBe(generation)
        expect(repository.queryBook(input.book, { schemaVersion: 1, scope: { kind: 'book', bookId }, keyword: '增量验证' }).total).toBe(1)
        expect(repository.queryBook(input.book, input.query).items[0]!.snippet.text).toContain('第一章')
      } finally { verify.close() }
      expect(await files.readFile(previous.filename)).toEqual(originalCache)
    } finally { expect(await working.cleanup()).toBe(true) }
    await app.close()
    ;({ app, page } = await launch(userData))
    await expect(page.getByRole('button', { name: '打开《长夜样书》' })).toBeVisible()
    const restored = await page.evaluate((id) => window.congRead.search.query({
      schemaVersion: 1, scope: { kind: 'book', bookId: id }, keyword: '第一章',
    }), bookId)
    expect(restored).toMatchObject({ ok: true, value: { state: 'ready', total: ipc.page.value.total } })
    expect((await files.stat(filename)).ino).toBe(identity.ino)
    expect(JSON.parse(await files.readFile(manifest, 'utf8')).pending).toEqual(['analyze'])
  } finally { await app.close() }
})

test('缓存目录不可用只使索引失败，窗口和书籍阅读仍正常', async ({}, info) => {
  const userData = info.outputPath('user-data')
  await files.mkdir(userData, { recursive: true })
  const blocked = path.join(userData, 'search-cache')
  await files.writeFile(blocked, 'preserve unknown file')
  const { app, page } = await launch(userData)
  try {
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    await page.getByRole('button', { name: '打开《长夜样书》' }).click()
    await expect(page.getByTestId('reader-scroll')).toBeVisible()
    const state = await page.evaluate(() => new Promise<string>((resolve) => {
      const dispose = window.congRead.tasks.subscribe((tasks) => {
        const failed = tasks.find((task) => task.type === 'index' && task.state === 'failed')
        if (failed) { queueMicrotask(() => dispose()); resolve(failed.state) }
      })
    }))
    expect(state).toBe('failed')
    const search = await page.evaluate(async () => {
      const books = await window.congRead.listBooks()
      if (!books.ok) throw new Error('Fixture unavailable')
      const bookId = books.value[0]!.id
      return {
        status: await window.congRead.search.status({ schemaVersion: 1, bookId }),
        page: await window.congRead.search.query({ schemaVersion: 1, scope: { kind: 'book', bookId }, keyword: '第一章' }),
      }
    })
    expect(search.status).toMatchObject({ ok: true, value: { state: 'failed' } })
    expect(search.page).toMatchObject({ ok: true, value: { state: 'unavailable', total: null, items: [], coverage: { failedBooks: 1 } } })
    await expect(page.getByTestId('reader-scroll')).toBeVisible()
    expect(await files.readFile(blocked, 'utf8')).toBe('preserve unknown file')
  } finally { await app.close() }
})
