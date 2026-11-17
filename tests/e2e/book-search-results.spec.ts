import { _electron as electron, expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import * as files from 'node:fs/promises'
import path from 'node:path'
import type { SearchHit, SearchQueryInput } from '../../src/shared/search'

const root = path.resolve(__dirname, '../..'), packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('公开可取消查询保留正文精确总数、分页、原文片段和 UTF-16 位置', async ({}, info) => {
  test.setTimeout(60_000)
  const data = info.outputPath('data'), source = info.outputPath('AbC 结果验收.txt')
  const prefix = '前言🧭 AbC abc ABC AbCd\n重叠 aaaa\n'
  // Put one match across the production 4096-unit index ownership boundary.
  const text = prefix + '前'.repeat(4094 - prefix.length) + 'CrOsS🚀\n' +
    '🚀'.repeat(200) + '<img src=x onerror=evil()>' + '🚀'.repeat(200) + '\n尾声 abc\n'
  await files.mkdir(path.dirname(source), { recursive: true })
  await files.writeFile(source, text)
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: source } })
  try {
    const page = await app.firstWindow()
    expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
      .toEqual({ packaged, asar: packaged })
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    await page.getByRole('button', { name: '打开《AbC 结果验收》' }).waitFor()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok || books.value.length !== 1) throw new Error('Expected one result fixture book')
    const book = books.value[0]
    await expect.poll(() => page.evaluate((bookId) => window.congRead.search.status({ schemaVersion: 1, bookId }), book.id),
      { timeout: 20_000 }).toMatchObject({ ok: true, value: { state: 'ready' } })
    await expect.poll(async () => JSON.parse(await files.readFile(path.join(data, 'books', book.id, 'processing.pending.json'), 'utf8')).pending).toEqual([])
    const cache = path.join(data, 'search-cache', `${book.id}.sqlite`), cacheBefore = await files.readFile(cache)
    const clientId = randomUUID()
    let requestId = 0
    const fold = (value: string) => value.replace(/[A-Z]/g, (character) => String.fromCharCode(character.charCodeAt(0) + 32))
    for (const keyword of ['aBc', 'aa', 'cross🚀', '<img src=x onerror=evil()>', '不存在的正文']) {
      const expected: number[] = [], haystack = fold(text), needle = fold(keyword)
      for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + 1)) expected.push(at)
      const hits: SearchHit[] = [], cursors = new Set<string>()
      let cursor: string | null = null, generation: string | null = null
      do {
        const query: SearchQueryInput = { schemaVersion: 1, scope: { kind: 'book', bookId: book.id },
          keyword: hits.length ? keyword.replace(/[a-z]/g, (letter) => letter.toUpperCase()) : keyword,
          pageSize: 2, cursor, filters: { fields: ['body'] } }
        const id = ++requestId
        const result = await page.evaluate((input) => window.congRead.search.queryCancellable(input),
          { schemaVersion: 1 as const, clientId, requestId: id, query })
        expect(result).toMatchObject({ ok: true, value: { schemaVersion: 1, clientId, requestId: id,
          page: { state: 'ready', total: expected.length } } })
        if (!result.ok) throw new Error('Public result query failed')
        const value = result.value.page
        expect(value.items.length).toBeLessThanOrEqual(2)
        expect(value.items.length).toBe(Math.min(2, expected.length - hits.length))
        if (generation === null) generation = value.indexGeneration
        expect(value.indexGeneration).toBe(generation)
        for (const hit of value.items) {
          expect(hit).toMatchObject({ bookId: book.id, field: 'body', matchLength: keyword.length,
            locator: { schemaVersion: 1, format: 'txt', offset: expected[hits.length] } })
          expect(hit.matchOffset).toBe(expected[hits.length])
          expect(hit.snippet.text.length).toBeLessThanOrEqual(320)
          expect(Buffer.from(hit.snippet.text, 'utf8').toString('utf8')).toBe(hit.snippet.text)
          const { start, end } = hit.snippet.highlight
          expect(hit.snippet.text.slice(start, end)).toBe(text.slice(hit.matchOffset, hit.matchOffset + keyword.length))
          const snippetStart = hit.matchOffset - start
          expect(text.slice(snippetStart, snippetStart + hit.snippet.text.length)).toBe(hit.snippet.text)
          hits.push(hit)
        }
        cursor = value.nextCursor
        if (cursor !== null) {
          expect(hits.length).toBeLessThan(expected.length)
          expect(cursors.has(cursor)).toBe(false)
          cursors.add(cursor)
        }
      } while (cursor !== null)
      expect(hits.map((hit) => hit.matchOffset)).toEqual(expected)
      expect(new Set(hits.map((hit) => hit.id)).size).toBe(expected.length)
      if (keyword === 'aBc') expect(hits).toHaveLength(5) // The book title is deliberately excluded.
      if (keyword === 'aa') expect(hits.map((hit) => hit.matchOffset)).toEqual([0, 1, 2].map((n) => text.indexOf('aaaa') + n))
      if (keyword === 'cross🚀') expect(hits[0]?.matchOffset).toBe(4094)
    }
    expect(await page.evaluate(() => window.congRead.listBooks())).toEqual(books)
    expect(await files.readFile(cache)).toEqual(cacheBefore)
    for (const filename of [source, path.join(data, 'books', book.id, 'content.txt'), path.join(data, 'books', book.id, 'source.bin')]) {
      expect(await files.readFile(filename, 'utf8')).toBe(text)
    }
  } finally { await app.close() }
})
