import { _electron as electron, expect, test } from '@playwright/test'
import { DatabaseSync } from 'node:sqlite'
import * as files from 'node:fs/promises'
import path from 'node:path'
import type { AnnotationRecord } from '../../src/shared/ipc/contracts'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const primary = '分页甲书', secondary = '分页乙书'
const labels = ['北岸🧭', '海港🚀', '山道', '潮汐', '日落']
const text = '导言\n' + labels.join('\n\n') + '\n后记'

test('真实书签分页隔离不同书籍，删除后可从旧游标继续且重复删除稳定', async ({}, info) => {
  test.setTimeout(60_000)
  const data = info.outputPath('data'), source = info.outputPath(`${primary}.txt`)
  const secondSource = info.outputPath(`${secondary}.txt`)
  await files.mkdir(info.outputDir, { recursive: true })
  await files.writeFile(source, text)
  await files.writeFile(secondSource, '乙书正文🧭。')
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: source } })
  let remainingIds: string[] = []
  try {
    const page = await app.firstWindow()
    expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
      .toEqual({ packaged, asar: packaged })
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    await page.getByRole('button', { name: `打开《${primary}》` }).waitFor()
    await app.evaluate((_electron, filename) => { process.env.CONGREAD_E2E_IMPORT_PATH = filename }, secondSource)
    await page.getByRole('button', { name: '导入 TXT' }).click()
    await page.getByRole('button', { name: `打开《${secondary}》` }).waitFor()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error('Expected test books')
    const a = books.value.find((book) => book.title === primary), b = books.value.find((book) => book.title === secondary)
    if (!a || !b) throw new Error('Expected two fixture books')
    const list = (bookId: string, cursor: string | null = null) => page.evaluate((request) => window.congRead.annotations.list(request),
      { bookId, cursor, pageSize: 2 })
    expect(await list(a.id)).toEqual({ ok: true, value: { items: [], nextCursor: null } })
    const add = async (book: { id: string; contentHash: string }, offset: number) => {
      const result = await page.evaluate((request) => window.congRead.annotations.create(request), {
        bookId: book.id, contentHash: book.contentHash, kind: 'bookmark' as const,
        start: { schemaVersion: 1 as const, format: 'txt' as const, offset }, end: null, quote: null, note: null,
      })
      if (!result.ok) throw new Error('Bookmark create failed: ' + result.error.code)
      return result.value
    }
    const own: AnnotationRecord[] = []
    for (const label of labels) own.push(await add(a, text.indexOf(label)))
    const foreign = await add(b, 0)
    own.sort((left, right) => left.createdAt !== right.createdAt
      ? (left.createdAt > right.createdAt ? -1 : 1)
      : (left.id < right.id ? -1 : 1))
    const collected: AnnotationRecord[] = []
    let firstPageCursor: string | null = null
    let cursor: string | null = null
    for (const expectedSize of [2, 2, 1]) {
      const result = await list(a.id, cursor)
      if (!result.ok) throw new Error('Bookmark list failed: ' + result.error.code)
      expect(result.value.items).toHaveLength(expectedSize)
      collected.push(...result.value.items)
      cursor = result.value.nextCursor
      if (expectedSize === 2) expect(typeof cursor).toBe('string')
      else expect(cursor).toBeNull()
      if (collected.length === 2) {
        firstPageCursor = cursor
        expect(await list(b.id, cursor)).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
      }
    }
    expect(collected.map(({ id, bookId, start }) => ({ id, bookId, start })))
      .toEqual(own.map(({ id, bookId, start }) => ({ id, bookId, start })))
    expect(new Set(collected.map(({ id }) => id)).size).toBe(labels.length)
    expect(await list(b.id)).toMatchObject({ ok: true, value: { items: [{ id: foreign.id, bookId: b.id }], nextCursor: null } })
    const remove = (bookId: string, annotationId: string) => page.evaluate((request) =>
      window.congRead.annotations.deleteBookmark(request), { bookId, annotationId })
    const noChange = { ok: true, value: { deleted: false } }
    expect(await remove(a.id, foreign.id)).toEqual(noChange)
    const anchor = collected[1]
    expect(await remove(a.id, anchor.id)).toEqual({ ok: true, value: { deleted: true } })
    expect(await remove(a.id, anchor.id)).toEqual(noChange)
    const resumed = await list(a.id, firstPageCursor)
    if (!resumed.ok) throw new Error('Expected a page after removing the cursor anchor')
    expect(resumed.value.items.map(({ id }) => id)).toEqual(collected.slice(2, 4).map(({ id }) => id))
    expect(await list(b.id)).toMatchObject({ ok: true, value: { items: [{ id: foreign.id, bookId: b.id }], nextCursor: null } })
    remainingIds = [...own.filter(({ id }) => id !== anchor.id).map(({ id }) => id), foreign.id].sort()
    expect(await files.readFile(source, 'utf8')).toBe(text)
    expect(await files.readFile(secondSource, 'utf8')).toBe('乙书正文🧭。')
  } finally { await app.close() }
  const db = new DatabaseSync(path.join(data, 'congread.sqlite'), { readOnly: true })
  try {
    expect(db.prepare("SELECT id FROM annotations WHERE kind = 'bookmark' ORDER BY id").all().map((row) => row.id)).toEqual(remainingIds)
  } finally { db.close() }
})
