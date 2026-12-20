import { _electron as electron, expect, test, type Page } from '@playwright/test'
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
async function waitForMaintenance(page: Page, state: 'succeeded' | 'failed') {
  return page.evaluate((expected) => new Promise<string>((resolve) => {
    const dispose = window.congRead.tasks.subscribe((tasks) => {
      const terminal = tasks.find((task) => task.type === 'index' && task.state === expected)
      if (terminal) { queueMicrotask(() => dispose()); resolve(terminal.id) }
    })
  }), state)
}

test('真实应用导入后由索引线程发布独立缓存，重启后仍可用', async ({}, info) => {
  const userData = info.outputPath('user-data')
  let { app, page } = await launch(userData)
  try {
    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByRole('button', { name: '打开《长夜样书》' })).toBeVisible()
    await page.getByRole('button', { name: '打开《长夜样书》' }).click()
    const book = await page.evaluate(async () => {
      const result = await window.congRead.listBooks()
      if (!result.ok) throw new Error('Cannot read fixture library')
      return result.value[0]
    })
    const bookId = book.id
    const manifest = path.join(userData, 'books', bookId, 'processing.pending.json')
    await expect.poll(async () => JSON.parse(await files.readFile(manifest, 'utf8')).pending).toEqual([])
    // The manifest records completed import work before the public index leaves its active state.
    await expect.poll(() => page.evaluate((id) => window.congRead.search.status({ schemaVersion: 1, bookId: id }), bookId))
      .toMatchObject({ ok: true, value: { bookId, state: 'ready' } })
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
      page: await window.congRead.search.query({ schemaVersion: 1, scope: { kind: 'book', bookId: id }, keyword: '第一章', pageSize: 1 }),
      library: await window.congRead.search.query({ schemaVersion: 1, scope: { kind: 'library' }, keyword: '第一章', pageSize: 5 }),
      invalid: await window.congRead.search.query({ schemaVersion: 1, scope: { kind: 'library' }, keyword: '第一章', navigation: true } as never),
    }), bookId)
    expect(ipc.page.ok).toBe(true)
    if (!ipc.page.ok) throw new Error('Search IPC failed')
    expect(ipc.page.value.items).toHaveLength(1)
    expect(ipc.page.value.items[0]!.bookId).toBe(bookId)
    expect(ipc.page.value.items[0]!.snippet.text).toContain('第一章')
    expect(ipc.library.ok).toBe(true)
    if (!ipc.library.ok) throw new Error('Library search IPC failed')
    expect(ipc.library.value.items.some(item => item.bookId === bookId)).toBe(true)
    expect(ipc.library.value.groups?.byBook).toEqual([{ bookId, count: ipc.library.value.total }])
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
    expect(JSON.parse(await files.readFile(manifest, 'utf8')).pending).toEqual([])
  } finally { await app.close() }
})

test('缓存目录不可用只使索引失败，窗口和书籍阅读仍正常', async ({}, info) => {
  const userData = info.outputPath('user-data')
  await files.mkdir(userData, { recursive: true })
  const blocked = path.join(userData, 'search-cache')
  await files.writeFile(blocked, 'preserve unknown file')
  const { app, page } = await launch(userData)
  try {
    await page.getByRole('button', { name: '选择电子书' }).click()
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
    const trigger = page.getByRole('button', { name: '搜索', exact: true })
    await trigger.press('Enter')
    const panel = page.getByRole('region', { name: '书内搜索' })
    const input = panel.getByLabel('搜索正文', { exact: true })
    await input.fill('第一章')
    await input.press('Enter')
    await expect(panel.getByRole('status', { name: '搜索状态' })).toContainText(/索引.*失败/)
    await expect(panel.getByRole('list')).toHaveCount(0)
    expect(await page.evaluate(() => ['congread-search-match', 'congread-search-current'].some((name) => CSS.highlights.has(name)))).toBe(false)
    await input.press('Escape')
    await expect(page.getByTestId('reader-scroll')).toBeFocused()
    await expect(page.getByTestId('reader-scroll')).toBeVisible()
    expect(await files.readFile(blocked, 'utf8')).toBe('preserve unknown file')
  } finally { await app.close() }
})

for (const state of ['missing', 'garbage', 'postings', 'stale-title'] as const) {
  test(`真实重启后台自动修复 ${state}，保留旧字节且不修改事实或正文`, async ({}, info) => {
    const userData = info.outputPath('maintenance-user-data')
    let { app, page } = await launch(userData)
    try {
      await page.getByRole('button', { name: '选择电子书' }).click()
      await expect(page.getByRole('button', { name: '打开《长夜样书》' })).toBeVisible()
      const book = await page.evaluate(async () => {
        const books = await window.congRead.listBooks()
        if (!books.ok) throw new Error('Fixture unavailable')
        return books.value[0]!
      })
      const manifest = path.join(userData, 'books', book.id, 'processing.pending.json')
      await expect.poll(async () => JSON.parse(await files.readFile(manifest, 'utf8')).pending).toEqual([])
      await app.close()
      const filename = path.join(userData, 'search-cache', `${book.id}.sqlite`), factFile = path.join(userData, 'congread.sqlite')
      const canonical = path.join(userData, 'books', book.id, 'content.txt'), beforeContent = await files.readFile(canonical)
      if (state === 'missing') await files.unlink(filename)
      else if (state === 'garbage') await files.writeFile(filename, '旧损坏缓存字节，必须保留')
      else {
        // Preserve each database's production journal mode; the fault is a title edit, not a mode migration.
        const writable = new DatabaseConnection(state === 'postings' ? filename : factFile, 1000, state === 'postings' ? 'DELETE' : 'WAL').open()
        try {
          if (state === 'postings') writable.database.exec("INSERT INTO search_fts(search_fts,rowid,body) SELECT 'delete',id,body FROM search_chunks")
          else writable.database.prepare('UPDATE books SET title=? WHERE id=?').run('更新后的样书', book.id)
        } finally { writable.close() }
      }
      const before = await files.readFile(filename).catch(() => null), facts = await files.readFile(factFile)
      ;({ app, page } = await launch(userData))
      const title = state === 'stale-title' ? '更新后的样书' : book.title
      await expect(page.getByRole('button', { name: `打开《${title}》` })).toBeVisible()
      await waitForMaintenance(page, 'succeeded')
      const result = await page.evaluate(async (id) => ({
        status: await window.congRead.search.status({ schemaVersion: 1, bookId: id }),
        query: await window.congRead.search.query({ schemaVersion: 1, scope: { kind: 'book', bookId: id }, keyword: '第一章' }),
      }), book.id)
      expect(result.status).toMatchObject({ ok: true, value: { state: 'ready' } })
      expect(result.query).toMatchObject({ ok: true, value: { state: 'ready' } })
      if (!result.query.ok) throw new Error('Search unavailable')
      expect(result.query.value.total).toBeGreaterThan(0)
      expect(result.query.value.items[0]!.snippet.text).toContain('第一章')
      const cache = path.dirname(filename), retained = (await files.readdir(cache)).filter((name) => name.endsWith('.retained'))
      expect(retained).toHaveLength(state === 'missing' ? 0 : 1)
      if (before) expect(await files.readFile(path.join(cache, retained[0]!, 'index.sqlite'))).toEqual(before)
      expect((await files.readdir(cache)).filter((name) => name.endsWith('.tmp'))).toEqual([])
      expect(await files.readFile(factFile)).toEqual(facts)
      expect(await files.readFile(canonical)).toEqual(beforeContent)
      expect(JSON.parse(await files.readFile(manifest, 'utf8')).pending).toEqual([])
      await page.getByRole('button', { name: `打开《${title}》` }).click()
      await expect(page.getByTestId('reader-scroll')).toBeVisible()
    } finally { await app.close() }
  })
}

test('真实重启遇到未知 sidecar 保留失败而不退出，书籍仍可阅读', async ({}, info) => {
  const userData = info.outputPath('sidecar-user-data')
  let { app, page } = await launch(userData)
  try {
    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByRole('button', { name: '打开《长夜样书》' })).toBeVisible()
    const bookId = await page.evaluate(async () => {
      const books = await window.congRead.listBooks()
      if (!books.ok) throw new Error('Fixture unavailable')
      return books.value[0]!.id
    })
    const manifest = path.join(userData, 'books', bookId, 'processing.pending.json')
    await expect.poll(async () => JSON.parse(await files.readFile(manifest, 'utf8')).pending).toEqual([])
    await app.close()
    const filename = path.join(userData, 'search-cache', `${bookId}.sqlite`), before = await files.readFile(filename)
    await files.writeFile(filename + '-wal', '未知日志不可删除')
    ;({ app, page } = await launch(userData))
    await expect(page.getByRole('button', { name: '打开《长夜样书》' })).toBeVisible()
    await waitForMaintenance(page, 'failed')
    expect(await page.evaluate((id) => window.congRead.search.status({ schemaVersion: 1, bookId: id }), bookId))
      .toMatchObject({ ok: true, value: { state: 'failed' } })
    expect(await files.readFile(filename)).toEqual(before)
    expect(await files.readFile(filename + '-wal', 'utf8')).toBe('未知日志不可删除')
    await page.getByRole('button', { name: '打开《长夜样书》' }).click()
    await expect(page.getByTestId('reader-scroll')).toBeVisible()
  } finally { await app.close() }
})

test('真实重启逐书隔离：一书未知日志失败，另一书仍自动修复', async ({}, info) => {
  const userData = info.outputPath('mixed-user-data'), secondSource = info.outputPath('第二本书.txt')
  await files.writeFile(secondSource, '第二本书的独立正文。离线阅读测试。')
  let { app, page } = await launch(userData)
  try {
    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByRole('button', { name: '打开《长夜样书》' })).toBeVisible()
    // Change only the existing explicit E2E dialog fixture, not a production filesystem capability.
    await app.evaluate((_main, filename) => { process.env.CONGREAD_E2E_IMPORT_PATH = filename }, secondSource)
    await page.getByRole('button', { name: '导入电子书' }).click()
    await expect(page.getByRole('button', { name: '打开《第二本书》' })).toBeVisible()
    const books = await page.evaluate(async () => {
      const result = await window.congRead.listBooks()
      if (!result.ok) throw new Error('Fixture unavailable')
      return result.value
    })
    const bad = books.find((book) => book.title === '长夜样书')!, repair = books.find((book) => book.title === '第二本书')!
    for (const book of books) await expect.poll(async () => JSON.parse(await files.readFile(
      path.join(userData, 'books', book.id, 'processing.pending.json'), 'utf8')).pending).toEqual([])
    await app.close()
    const cache = path.join(userData, 'search-cache'), badFile = path.join(cache, `${bad.id}.sqlite`), repairFile = path.join(cache, `${repair.id}.sqlite`)
    const badBytes = await files.readFile(badFile)
    await files.writeFile(badFile + '-wal', '不能删除未知日志')
    await files.writeFile(repairFile, '第二本旧缓存损坏')
    const factBytes = await files.readFile(path.join(userData, 'congread.sqlite'))
    ;({ app, page } = await launch(userData))
    await expect(page.getByRole('button', { name: '打开《长夜样书》' })).toBeVisible()
    await expect(page.getByRole('button', { name: '打开《第二本书》' })).toBeVisible()
    await page.evaluate(() => new Promise<void>((resolve) => {
      const dispose = window.congRead.tasks.subscribe((tasks) => {
        const index = tasks.filter((task) => task.type === 'index')
        if (index.length === 2 && index.every((task) => task.finishedAt !== null)) { queueMicrotask(() => dispose()); resolve() }
      })
    }))
    const result = await page.evaluate(async ({ badId, repairId }) => ({
      bad: await window.congRead.search.status({ schemaVersion: 1, bookId: badId }),
      repair: await window.congRead.search.status({ schemaVersion: 1, bookId: repairId }),
      query: await window.congRead.search.query({ schemaVersion: 1, scope: { kind: 'book', bookId: repairId }, keyword: '独立正文' }),
    }), { badId: bad.id, repairId: repair.id })
    expect(result.bad).toMatchObject({ ok: true, value: { state: 'failed' } })
    expect(result.repair).toMatchObject({ ok: true, value: { state: 'ready' } })
    expect(result.query).toMatchObject({ ok: true, value: { state: 'ready', total: 1 } })
    expect(await files.readFile(badFile)).toEqual(badBytes)
    expect(await files.readFile(badFile + '-wal', 'utf8')).toBe('不能删除未知日志')
    expect(await files.readFile(path.join(userData, 'congread.sqlite'))).toEqual(factBytes)
    const retained = (await files.readdir(cache)).filter((name) => name.endsWith('.retained'))
    expect(retained).toHaveLength(1)
    expect(retained[0]!.startsWith(repair.id)).toBe(true)
    expect(await files.readFile(path.join(cache, retained[0]!, 'index.sqlite'), 'utf8')).toBe('第二本旧缓存损坏')
    await page.getByRole('button', { name: '打开《长夜样书》' }).click()
    await expect(page.getByTestId('reader-scroll')).toBeVisible()
  } finally { await app.close() }
})
