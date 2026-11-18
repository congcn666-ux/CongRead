import { _electron as electron, expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import * as files from 'node:fs/promises'
import path from 'node:path'
import type { SearchQueryInput } from '../../src/shared/search'

const root = path.resolve(__dirname, '../..'), packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('公开导航查询直接取得91716处密集命中的末页及上一页，保持旧页契约', async ({}, info) => {
  test.setTimeout(60_000)
  const data = info.outputPath('data'), source = info.outputPath('导航接口样书.txt')
  const prefix = '前言🧭\n', count = 91_716, text = prefix + 'AbC '.repeat(count)
  await files.mkdir(path.dirname(source), { recursive: true })
  await files.writeFile(source, text)
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: source } })
  try {
    const page = await app.firstWindow()
    expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
      .toEqual({ packaged, asar: packaged })
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    await page.getByRole('button', { name: '打开《导航接口样书》' }).waitFor()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok || books.value.length !== 1) throw new Error('Expected one navigation fixture book')
    const book = books.value[0]
    await expect.poll(async () => JSON.parse(await files.readFile(path.join(data, 'books', book.id, 'processing.pending.json'), 'utf8')).pending,
      { timeout: 20_000 }).toEqual([])
    await expect.poll(() => page.evaluate((bookId) => window.congRead.search.status({ schemaVersion: 1, bookId }), book.id),
      { timeout: 20_000 }).toMatchObject({ ok: true, value: { state: 'ready' } })
    const cache = path.join(data, 'search-cache', `${book.id}.sqlite`), cacheBefore = await files.readFile(cache)
    const input: SearchQueryInput = { schemaVersion: 1, scope: { kind: 'book', bookId: book.id },
      keyword: 'abc', pageSize: 20, filters: { fields: ['body'] } }
    const clientId = randomUUID()
    const result = await page.evaluate(async ({ input, clientId }) => {
      let id = 0
      const query = async (cursor: string | null, extra: Partial<SearchQueryInput> = {}) => {
        const response = await window.congRead.search.queryCancellable({ schemaVersion: 1, clientId, requestId: ++id,
          query: { ...input, navigation: true, cursor, ...extra } })
        if (!response.ok) throw new Error('Navigation fixture query failed')
        return response.value.page
      }
      const original = await window.congRead.search.query(input)
      const first = await query(null)
      if (!first.navigation || !first.nextCursor || !first.navigation.lastCursor) throw new Error('Expected navigation tokens')
      // Five bounded requests, independent of the 4586-page result set.
      const second = await query(first.nextCursor, { keyword: 'ABC' })
      const last = await query(first.navigation.lastCursor)
      if (!last.navigation?.previousCursor) throw new Error('Expected previous page token')
      const previous = await query(last.navigation.previousCursor)
      const backToFirst = await query(null)
      const empty = await query(null, { keyword: '不存在的独特关键词' })
      const excluded = await query(null, { filters: { fields: ['body'], formats: ['pdf'] } })
      const wrongKeyword = await window.congRead.search.query({ ...input, navigation: true,
        cursor: first.nextCursor, keyword: 'def' })
      const invalidMode = await window.congRead.search.query({ ...input, navigation: false } as unknown as SearchQueryInput)
      return { original, pages: [first, second, last, previous, backToFirst], empty, excluded, wrongKeyword, invalidMode, queries: id }
    }, { input, clientId })
    expect(result.original.ok).toBe(true)
    const first = result.pages[0]
    const { navigation, ...originalShape } = first
    if (!result.original.ok || !navigation) throw new Error('Expected usable first pages')
    expect(originalShape).toEqual(result.original.value)
    expect(Object.hasOwn(result.original.value, 'navigation')).toBe(false)
    expect(navigation).toMatchObject({ startIndex: 0, previousCursor: null, contentHash: book.contentHash })
    expect(navigation.snapshotId).toMatch(/^[0-9a-f]{64}$/)
    const starts = [0, 20, 91_700, 91_680, 0]
    for (const [index, current] of result.pages.entries()) {
      const start = starts[index], length = Math.min(20, count - start)
      expect(current).toMatchObject({ state: 'ready', total: count, indexGeneration: first.indexGeneration,
        navigation: { startIndex: start, snapshotId: navigation.snapshotId, contentHash: book.contentHash, lastCursor: navigation.lastCursor } })
      expect(current.items).toHaveLength(length)
      expect(current.items.map((hit) => hit.locator)).toEqual(Array.from({ length }, (_, offset) => ({
        schemaVersion: 1, format: 'txt', offset: prefix.length + (start + offset) * 4,
      })))
    }
    expect(result.pages[1].navigation?.previousCursor).toBeNull()
    expect(result.pages[2].nextCursor).toBeNull()
    expect(result.pages[4]).toEqual(first)
    for (const empty of [result.empty, result.excluded]) {
      expect(empty).toMatchObject({ state: 'ready', total: 0, items: [], nextCursor: null,
        navigation: { startIndex: 0, previousCursor: null, lastCursor: null, contentHash: book.contentHash } })
      expect(empty.navigation?.snapshotId).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(result.empty.navigation?.snapshotId).not.toBe(navigation.snapshotId)
    expect(result.wrongKeyword).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(result.invalidMode).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(result.queries).toBe(7)
    expect(await page.evaluate(() => window.congRead.listBooks())).toEqual(books)
    expect(await files.readFile(cache)).toEqual(cacheBefore)
    for (const filename of [source, path.join(data, 'books', book.id, 'content.txt'), path.join(data, 'books', book.id, 'source.bin')]) {
      expect(await files.readFile(filename, 'utf8')).toBe(text)
    }
    await files.writeFile(info.outputPath('navigation-page-evidence.json'), JSON.stringify({ count, starts,
      pageLengths: result.pages.map((item) => item.items.length), cancellableQueries: result.queries,
      legacyShapePreserved: true, contentIdentityVerified: true }, null, 2))
  } finally { await app.close() }
})
