import { _electron as electron, expect, test, type Page } from '@playwright/test'
import * as files from 'node:fs/promises'
import path from 'node:path'
import { DatabaseConnection } from '../../src/main/db/connection'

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
    expect(await query(page, book.id)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    const deleted = new DatabaseConnection(path.join(userData, 'congread.sqlite')).open()
    try { expect(deleted.database.prepare('SELECT count(*) AS n FROM chapters WHERE book_id=?').get(book.id)?.n).toBe(0) }
    finally { deleted.close() }
    await app.close(); ({ app, page } = await launch(userData, source))
    expect(await query(page, book.id)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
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
    await ready(page, book.id, 17)
    const retained = (await files.readdir(cacheRoot)).filter((name) => name.endsWith('.retained') && !existing.has(name))
    expect(retained.length).toBeGreaterThan(0)
    expect((await Promise.all(retained.map(async (name) => (await files.readFile(path.join(cacheRoot, name, 'index.sqlite'))).equals(damaged)))).some(Boolean)).toBe(true)
    const current = new DatabaseConnection(path.join(userData, 'congread.sqlite')).open()
    try { expect(current.database.prepare('SELECT generation FROM chapter_analyses WHERE book_id=?').get(book.id)?.generation).toBe(generation) }
    finally { current.close() }
    expect(await files.readFile(source, 'utf8')).toBe(text)
  } finally { await app.close() }
})
