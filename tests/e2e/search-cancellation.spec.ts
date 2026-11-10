import { _electron as electron, expect, test } from '@playwright/test'
import * as files from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { SearchQueryInput } from '../../src/shared/search'

const root = path.resolve(__dirname, '../..'), packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('真实可取消查询隔离旧请求与页面重载，取消后可继续搜索且不改变索引或正文', async ({}, info) => {
  test.setTimeout(60_000)
  const data = info.outputPath('data'), source = info.outputPath('可取消查询样书.txt')
  const text = '第一章 海风\n\n' + '阅读和航海，船帆向远方。\n'.repeat(100_000)
  await files.mkdir(path.dirname(source), { recursive: true }); await files.writeFile(source, text)
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: source } })
  try {
    const page = await app.firstWindow()
    expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
      .toEqual({ packaged, asar: packaged })
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    await page.getByRole('button', { name: '打开《可取消查询样书》' }).waitFor()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok || books.value.length !== 1) throw new Error('Expected one cancellation fixture book')
    const book = books.value[0]
    await expect.poll(() => page.evaluate((bookId) => window.congRead.search.status({ schemaVersion: 1, bookId }), book.id),
      { timeout: 20_000 }).toMatchObject({ ok: true, value: { state: 'ready' } })
    await expect.poll(async () => JSON.parse(await files.readFile(path.join(data, 'books', book.id, 'processing.pending.json'), 'utf8')).pending).toEqual([])
    const cache = path.join(data, 'search-cache', `${book.id}.sqlite`), cacheBefore = await files.readFile(cache)
    const query: SearchQueryInput = { schemaVersion: 1, scope: { kind: 'book', bookId: book.id },
      keyword: '阅', filters: { fields: ['body'] }, pageSize: 2 }
    const clientId = randomUUID()
    // Send cancellation immediately after the real query through the same
    // Renderer/Preload/Main transport. This does not assert which worker phase
    // was reached; real thread-exit/capacity ordering has separate integration coverage.
    const cancelled = await page.evaluate(async ({ query, clientId }) => {
      const request = { schemaVersion: 1 as const, clientId, requestId: 1 }
      const pending = window.congRead.search.queryCancellable({ ...request, query })
      const acknowledgement = await window.congRead.search.cancel(request)
      const result = await pending
      const repeated = await window.congRead.search.cancel(request)
      const replay = await window.congRead.search.queryCancellable({ ...request, query })
      return { acknowledgement, result, repeated, replay }
    }, { query, clientId })
    expect(cancelled.acknowledgement).toEqual({ ok: true, value: { schemaVersion: 1, clientId, requestId: 1, accepted: true } })
    expect(cancelled.result).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    expect(cancelled.repeated).toEqual({ ok: true, value: { schemaVersion: 1, clientId, requestId: 1, accepted: false } })
    expect(cancelled.replay).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })

    const continued = await page.evaluate(async ({ query, clientId }) => {
      const pending = window.congRead.search.queryCancellable({ schemaVersion: 1, clientId, requestId: 2, query })
      const oldCancel = await window.congRead.search.cancel({ schemaVersion: 1, clientId, requestId: 1 })
      return { oldCancel, result: await pending, original: await window.congRead.search.query(query) }
    }, { query, clientId })
    expect(continued.oldCancel).toMatchObject({ ok: true, value: { accepted: false } })
    expect(continued.result).toMatchObject({ ok: true, value: { schemaVersion: 1, clientId, requestId: 2,
      page: { state: 'ready', total: 100_000 } } })
    if (!continued.result.ok || !continued.original.ok) throw new Error('Queries did not return usable pages')
    expect(continued.result.value.page).toEqual(continued.original.value)
    expect(continued.result.value.page.items.map((item) => item.locator)).toEqual([0, 1].map((index) => ({
      schemaVersion: 1, format: 'txt', offset: text.indexOf('阅') + index * '阅读和航海，船帆向远方。\n'.length,
    })))

    await page.reload()
    await page.getByRole('heading', { name: 'CongRead', exact: true }).waitFor()
    const nextClient = randomUUID()
    const reloaded = await page.evaluate(async ({ query, oldClient, nextClient }) => {
      const pending = window.congRead.search.queryCancellable({ schemaVersion: 1, clientId: nextClient, requestId: 1, query })
      const oldCancel = await window.congRead.search.cancel({ schemaVersion: 1, clientId: oldClient, requestId: 1 })
      const result = await pending
      const retiredReplay = await window.congRead.search.queryCancellable({ schemaVersion: 1, clientId: oldClient, requestId: 3, query })
      return { oldCancel, result, retiredReplay }
    }, { query, oldClient: clientId, nextClient })
    expect(reloaded.oldCancel).toMatchObject({ ok: true, value: { clientId, requestId: 1, accepted: false } })
    expect(reloaded.result).toMatchObject({ ok: true, value: { clientId: nextClient, requestId: 1 } })
    expect(reloaded.retiredReplay).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    if (!reloaded.result.ok) throw new Error('Reloaded query did not return a page')
    expect(reloaded.result.value.page).toEqual(continued.original.value)
    expect((await files.readFile(cache)).equals(cacheBefore)).toBe(true)
    expect(await files.readFile(source, 'utf8')).toBe(text)
    expect(await files.readFile(path.join(data, 'books', book.id, 'content.txt'), 'utf8')).toBe(text)
  } finally { await app.close() }
})
