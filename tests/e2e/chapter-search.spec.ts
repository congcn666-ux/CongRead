import { _electron as electron, expect, test, type Page } from '@playwright/test'
import * as files from 'node:fs/promises'
import path from 'node:path'
import { DatabaseConnection } from '../../src/main/db/connection'
import type { TaskSnapshot } from '../../src/shared/domain'

const root = path.resolve(__dirname, '../..'), packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const text = Array.from({ length: 17 }, (_, index) => `第${index + 1}章 共同标题\n\n共同正文\n\n`).join('')
async function launch(userData: string, source: string) {
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: userData, CONGREAD_E2E_IMPORT_PATH: source } })
  expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
    .toEqual({ packaged, asar: packaged })
  const page = await app.firstWindow(); await page.waitForLoadState('domcontentloaded')
  return { app, page }
}
async function query(page: Page, bookId: string, pageSize = 100, cursor: string | null = null) {
  return page.evaluate(({ id, size, next }) => window.congRead.search.query({ schemaVersion: 1,
    scope: { kind: 'book', bookId: id }, keyword: '共同标题', pageSize: size, cursor: next,
    filters: { fields: ['chapter'] } }), { id: bookId, size: pageSize, next: cursor })
}
async function ready(page: Page, id: string, count: number) {
  await expect.poll(async () => { const value = await query(page, id); return value.ok ? value.value.total : null },
    { timeout: 20_000, intervals: [100, 250, 500] }).toBe(count)
}

test('实际导入与重启返回17章准确起点，隐藏后修复，删除后不返回旧命中', async ({}, info) => {
  test.setTimeout(90_000)
  const userData = info.outputPath('data'), source = info.outputPath('章节搜索样本.txt')
  await files.mkdir(path.dirname(source), { recursive: true }); await files.writeFile(source, text)
  let { app, page } = await launch(userData, source)
  try {
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    await expect(page.getByRole('button', { name: '打开《章节搜索样本》' })).toBeVisible()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error('Cannot read fixture book')
    const book = books.value[0]
    await ready(page, book.id, 17)
    const manifest = path.join(userData, 'books', book.id, 'processing.pending.json')
    await expect.poll(async () => JSON.parse(await files.readFile(manifest, 'utf8')).pending).toEqual([])
    const results = await query(page, book.id)
    if (!results.ok) throw new Error('Chapter query failed')
    const expectedOffsets = Array.from({ length: 17 }, (_, index) => text.indexOf(`第${index + 1}章 共同标题`))
    expect(results.value.items.map((hit) => hit.locator.format === 'txt' ? hit.locator.offset : -1).sort((a, b) => a - b))
      .toEqual(expectedOffsets)
    await app.close(); ({ app, page } = await launch(userData, source))
    await ready(page, book.id, 17)
    const first = await query(page, book.id, 1)
    if (!first.ok || !first.value.nextCursor) throw new Error('Missing chapter cursor')
    const writer = new DatabaseConnection(path.join(userData, 'congread.sqlite')).open()
    try { writer.database.prepare('UPDATE chapters SET hidden=1 WHERE book_id=? AND sort_order=0').run(book.id) }
    finally { writer.close() }
    expect(await query(page, book.id, 1, first.value.nextCursor)).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(await query(page, book.id)).toMatchObject({ ok: true, value: { state: 'unavailable', items: [] } })
    await app.close(); ({ app, page } = await launch(userData, source))
    await ready(page, book.id, 16)
    await page.getByRole('button', { name: '打开《章节搜索样本》' }).click()
    await expect(page.getByTestId('reader-scroll')).toBeVisible()
    await page.getByRole('button', { name: '书架', exact: true }).click()
    page.once('dialog', (dialog) => dialog.accept())
    await page.getByRole('button', { name: '删除《章节搜索样本》' }).click()
    await expect(page.getByRole('button', { name: '打开《章节搜索样本》' })).toHaveCount(0)
    expect(await query(page, book.id)).toMatchObject({ ok: true, value: { total: 0, items: [] } })
    const deleted = new DatabaseConnection(path.join(userData, 'congread.sqlite')).open()
    try { expect(deleted.database.prepare('SELECT count(*) AS n FROM chapters WHERE book_id=?').get(book.id)?.n).toBe(17) }
    finally { deleted.close() }
    await app.close(); ({ app, page } = await launch(userData, source))
    expect(await query(page, book.id)).toMatchObject({ ok: true, value: { total: 0, items: [] } })
    expect(await files.readFile(source, 'utf8')).toBe(text)
  } finally { await app.close() }
})

test('重启精确修复自洽损坏章节缓存并保留原字节与目录事实', async ({}, info) => {
  test.setTimeout(90_000)
  const userData = info.outputPath('data'), source = info.outputPath('章节搜索样本.txt')
  await files.mkdir(path.dirname(source), { recursive: true }); await files.writeFile(source, text)
  let { app, page } = await launch(userData, source)
  try {
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    await expect(page.getByRole('button', { name: '打开《章节搜索样本》' })).toBeVisible()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error('Cannot read fixture book')
    const book = books.value[0]
    await ready(page, book.id, 17)
    await app.close()
    const cacheRoot = path.join(userData, 'search-cache'), filename = path.join(cacheRoot, `${book.id}.sqlite`)
    const existing = new Set(await files.readdir(cacheRoot))
    const writer = new DatabaseConnection(filename, 1000, 'DELETE').open()
    try { writer.database.exec("UPDATE search_chunks SET body='损坏章节' WHERE field='chapter'; INSERT INTO search_fts(search_fts) VALUES('rebuild')") }
    finally { writer.close() }
    const damaged = await files.readFile(filename)
    const facts = new DatabaseConnection(path.join(userData, 'congread.sqlite')).open()
    let generation: unknown
    try { generation = facts.database.prepare('SELECT generation FROM chapter_analyses WHERE book_id=?').get(book.id)?.generation }
    finally { facts.close() }
    ;({ app, page } = await launch(userData, source))
    // Keep both public read paths active while startup maintenance repairs the
    // cache. On Windows a live read-only SQLite handle can block replacement.
    const recovery = await page.evaluate(async (bookId) => {
      let tasks: readonly TaskSnapshot[] = [], attempts = 0
      let observedMaintenance = false
      const dispose = window.congRead.tasks.subscribe((snapshots) => { tasks = snapshots })
      const deadline = performance.now() + 20_000
      try {
        while (performance.now() < deadline) {
          ++attempts
          const [response, status] = await Promise.all([
            window.congRead.search.query({ schemaVersion: 1, scope: { kind: 'book', bookId }, keyword: '共同标题',
              pageSize: 100, filters: { fields: ['chapter'] } }),
            window.congRead.search.status({ schemaVersion: 1, bookId }),
          ])
          const maintenance = tasks.find((task) => task.type === 'index')
          observedMaintenance ||= maintenance?.finishedAt === null
          if (maintenance?.state === 'failed' || maintenance?.state === 'cancelled' ||
            maintenance?.state === 'succeeded' && response.ok && response.value.total === 17 && status.ok && status.value.state === 'ready') {
            return { response, status, maintenance, observedMaintenance, attempts }
          }
        }
        return { maintenance: tasks.find((task) => task.type === 'index'), observedMaintenance, attempts }
      } finally { dispose() }
    }, book.id)
    await files.writeFile(info.outputPath('concurrent-cache-repair.json'), JSON.stringify(recovery, null, 2))
    expect(recovery).toMatchObject({ maintenance: { state: 'succeeded', errorCode: null },
      response: { ok: true, value: { state: 'ready', total: 17 } }, status: { ok: true, value: { state: 'ready' } } })
    if (!recovery.response?.ok) throw new Error('Expected recovered chapter hits')
    const expectedOffsets = Array.from({ length: 17 }, (_, index) => text.indexOf(`第${index + 1}章 共同标题`))
    expect(recovery.response.value.items.map((hit) => hit.locator.format === 'txt' ? hit.locator.offset : -1).sort((a, b) => a - b))
      .toEqual(expectedOffsets)
    const retained = (await files.readdir(cacheRoot)).filter((name) => name.endsWith('.retained') && !existing.has(name))
    expect(retained.length).toBeGreaterThan(0)
    expect((await Promise.all(retained.map(async (name) => (await files.readFile(path.join(cacheRoot, name, 'index.sqlite'))).equals(damaged)))).some(Boolean)).toBe(true)
    const current = new DatabaseConnection(path.join(userData, 'congread.sqlite')).open()
    try { expect(current.database.prepare('SELECT generation FROM chapter_analyses WHERE book_id=?').get(book.id)?.generation).toBe(generation) }
    finally { current.close() }
    expect(await files.readFile(source, 'utf8')).toBe(text)
  } finally { await app.close() }
})

test('目录重建提交失败保留旧代次及全部目录行，修复后重启恢复精确搜索', async ({}, info) => {
  test.setTimeout(90_000)
  const userData = info.outputPath('data'), source = info.outputPath('章节搜索样本.txt')
  await files.mkdir(path.dirname(source), { recursive: true }); await files.writeFile(source, text)
  const filename = path.join(userData, 'congread.sqlite')
  let { app, page } = await launch(userData, source)
  try {
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    await expect(page.getByRole('button', { name: '打开《章节搜索样本》' })).toBeVisible()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error('Cannot read fixture book')
    const book = books.value[0]!
    const canonical = path.join(userData, 'books', book.id, 'content.txt')
    const manifest = path.join(userData, 'books', book.id, 'processing.pending.json')
    await ready(page, book.id, 17)
    await expect.poll(async () => JSON.parse(await files.readFile(manifest, 'utf8')).pending).toEqual([])
    const expected = await query(page, book.id)
    if (!expected.ok) throw new Error('Initial chapter query failed')
    const originalBytes = await files.readFile(canonical)
    await app.close()

    const readDirectory = () => {
      const reader = new DatabaseConnection(filename).open()
      try { return {
        analysis: reader.database.prepare('SELECT * FROM chapter_analyses WHERE book_id=?').get(book.id),
        rows: reader.database.prepare('SELECT * FROM chapters WHERE book_id=? ORDER BY sort_order').all(book.id),
      } } finally { reader.close() }
    }
    const updateDatabase = (update: (db: DatabaseConnection['database']) => void) => {
      const connection = new DatabaseConnection(filename).open()
      try { connection.transaction(update) } finally { connection.close() }
    }
    const original = readDirectory()
    expect(original.rows).toHaveLength(17)
    expect(original.analysis?.content_hash).toBe(book.contentHash)
    updateDatabase((db) => {
      db.prepare('UPDATE chapter_analyses SET content_hash=? WHERE book_id=?').run('0'.repeat(64), book.id)
      db.exec(`CREATE TRIGGER fail_chapter_commit BEFORE UPDATE ON chapter_analyses
        BEGIN SELECT RAISE(ABORT, 'injected chapter commit failure'); END`)
    })
    const stale = readDirectory()
    expect(stale.rows).toEqual(original.rows)
    expect(stale.analysis?.generation).toBe(original.analysis?.generation)

    ;({ app, page } = await launch(userData, source))
    const terminal = await page.evaluate(() => new Promise<Pick<TaskSnapshot, 'state' | 'errorCode' | 'completedUnits'>>((resolve, reject) => {
      const timeout = setTimeout(() => { dispose(); reject(new Error('Chapter analysis did not finish')) }, 15_000)
      const dispose = window.congRead.tasks.subscribe((tasks) => {
        const analysis = tasks.find((task) => task.type === 'analyze' && task.finishedAt !== null)
        if (analysis) {
          clearTimeout(timeout)
          queueMicrotask(() => dispose())
          resolve({ state: analysis.state, errorCode: analysis.errorCode, completedUnits: analysis.completedUnits })
        }
      })
    }))
    expect(terminal).toMatchObject({ state: 'failed', errorCode: 'WORKER_FAILED' })
    expect(terminal.completedUnits).toBeGreaterThan(0)
    expect(readDirectory()).toEqual(stale)
    expect(await query(page, book.id)).toMatchObject({ ok: true, value: { items: [] } })
    await page.getByRole('button', { name: '打开《章节搜索样本》' }).click()
    await expect(page.getByTestId('reader-scroll')).toBeVisible()
    expect(await files.readFile(canonical)).toEqual(originalBytes)
    await app.close()

    updateDatabase((db) => db.exec('DROP TRIGGER fail_chapter_commit'))
    ;({ app, page } = await launch(userData, source))
    await ready(page, book.id, 17)
    const rebuilt = readDirectory()
    expect(rebuilt.analysis).toMatchObject({ content_hash: book.contentHash, chapter_count: 17 })
    expect(rebuilt.analysis?.generation).not.toBe(original.analysis?.generation)
    expect(rebuilt.rows).toEqual(original.rows)
    expect(await query(page, book.id)).toMatchObject({ ok: true, value: { items: expected.value.items, total: 17 } })
    expect(await files.readFile(canonical)).toEqual(originalBytes)
    expect(await files.readFile(source, 'utf8')).toBe(text)
  } finally { await app.close() }
})
