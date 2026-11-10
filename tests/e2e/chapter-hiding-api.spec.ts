import { _electron as electron, expect, test, type Page } from '@playwright/test'
import * as files from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseConnection } from '../../src/main/db/connection'
import { SqliteChaptersRepository } from '../../src/main/db/chapters-repository'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import type { IpcResult } from '../../src/shared/ipc/result'

const root = path.resolve(__dirname, '../..'), packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const volume = '第一卷 测试卷', title = '隐藏接口样书'
const headings = Array.from({ length: 17 }, (_, index) => `第${index + 1}章 标记`)
const text = `目录之前的前言。\n\n${volume}\n\n${headings.map((heading) => `　　${heading}\n\n这里是本章正文。\n\n`).join('')}`
function value<T>(response: IpcResult<T>): T {
  if (!response.ok) throw new Error(`Expected successful chapter operation, got ${response.error.code}`)
  return response.value
}
async function launch(data: string, source: string) {
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: source } })
  try {
    const page = await app.firstWindow()
    await page.getByRole('heading', { name: 'CongRead', exact: true }).waitFor()
    expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
      .toEqual({ packaged, asar: packaged })
    return { app, page }
  } catch (error) { await app.close(); throw error }
}
const status = (page: Page, bookId: string) => page.evaluate((id) => window.congRead.chapters.status({ schemaVersion: 1, bookId: id }), bookId)
const hiddenStatus = (page: Page, bookId: string) => page.evaluate((id) => window.congRead.chapters.hiddenStatus({ schemaVersion: 1, bookId: id }), bookId)
async function revision(page: Page, bookId: string) {
  const facts = value(await status(page, bookId)).facts
  if (facts.state !== 'ready') throw new Error('Expected ready chapter facts')
  return facts.revision
}
const catalog = async (page: Page, bookId: string) => value(await page.evaluate((request) =>
  window.congRead.chapters.page(request), { schemaVersion: 1 as const, bookId, revision: await revision(page, bookId), cursor: null, pageSize: 128 }))
const hiddenPage = async (page: Page, bookId: string, expected?: string) => value(await page.evaluate((request) =>
  window.congRead.chapters.hiddenPage(request), { schemaVersion: 1 as const, bookId,
    revision: expected ?? value(await hiddenStatus(page, bookId)).revision, cursor: null, pageSize: 128 }))
const query = (page: Page, bookId: string, field: 'chapter' | 'body' | 'title' = 'chapter', cursor?: string) =>
  page.evaluate((input) => window.congRead.search.query(input), { schemaVersion: 1 as const, scope: { kind: 'book' as const, bookId },
    keyword: field === 'title' ? '接口' : '标记', filters: { fields: [field] }, pageSize: 1, ...(cursor ? { cursor } : {}) })
async function count(page: Page, bookId: string, expected: number, field: 'chapter' | 'body' | 'title' = 'chapter') {
  await expect.poll(async () => {
    const response = await query(page, bookId, field)
    return response.ok && response.value.state === 'ready' ? response.value.total : -1
  }, { timeout: 20_000 }).toBe(expected)
}
async function importFixture(page: Page) {
  await page.getByRole('button', { name: '选择 TXT 文件' }).click()
  await page.getByRole('button', { name: `打开《${title}》` }).waitFor()
  const response = await page.evaluate(() => window.congRead.listBooks())
  if (!response.ok || response.value.length !== 1) throw new Error('Expected one imported fixture book')
  const [book] = response.value
  await expect.poll(() => status(page, book.id)).toMatchObject({ ok: true, value: { facts: { state: 'ready', visibleCount: 18 } } })
  await count(page, book.id, 17)
  return book
}
async function hide(page: Page, book: { id: string; contentHash: string }, chapterId: string) {
  return value(await page.evaluate((request) => window.congRead.chapters.hide(request), { schemaVersion: 1 as const,
    bookId: book.id, contentHash: book.contentHash, chapterId, revision: await revision(page, book.id),
    hiddenRevision: value(await hiddenStatus(page, book.id)).revision }))
}
async function restore(page: Page, bookId: string, startOffset: number) {
  return value(await page.evaluate((request) => window.congRead.chapters.restore(request), { schemaVersion: 1 as const, bookId,
    revision: value(await hiddenStatus(page, bookId)).revision, startOffset }))
}

test('真实隐藏/恢复 IPC 拒绝旧请求和 ABA，搜索、层级与重启保持一致', async ({}, info) => {
  test.setTimeout(60_000)
  const data = info.outputPath('data'), source = info.outputPath(`${title}.txt`)
  await files.mkdir(path.dirname(source), { recursive: true }); await files.writeFile(source, text)
  let { app, page } = await launch(data, source)
  try {
    const book = await importFixture(page), initial = await catalog(page, book.id)
    const [parent, child] = initial.items
    const initialHidden = value(await hiddenStatus(page, book.id))
    expect(initialHidden).toMatchObject({ count: 0, contentHash: book.contentHash, contentLength: text.length })
    const oldRequest = { schemaVersion: 1 as const, bookId: book.id, contentHash: book.contentHash,
      revision: initial.revision, hiddenRevision: initialHidden.revision, chapterId: child.id }
    const beforeQuery = value(await query(page, book.id))
    expect(beforeQuery.nextCursor).not.toBeNull()
    expect(value(await page.evaluate((request) => window.congRead.chapters.hide(request), oldRequest)))
      .toEqual({ schemaVersion: 1, bookId: book.id, accepted: true })
    await expect.poll(() => status(page, book.id)).toMatchObject({ ok: true, value: { facts: { state: 'ready', visibleCount: 17 } } })
    const afterHide = value(await hiddenStatus(page, book.id))
    expect(afterHide.count).toBe(1)
    expect((await hiddenPage(page, book.id)).items).toEqual([{ startOffset: child.start.offset, title: child.title, recognized: true }])
    expect(await page.evaluate((request) => window.congRead.chapters.page(request), {
      schemaVersion: 1 as const, bookId: book.id, revision: initial.revision, cursor: null, pageSize: 128,
    })).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(await query(page, book.id, 'chapter', beforeQuery.nextCursor!)).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    await count(page, book.id, 16); await count(page, book.id, 17, 'body'); await count(page, book.id, 1, 'title')
    const hiddenLocate = value(await page.evaluate((request) => window.congRead.chapters.locate(request), {
      schemaVersion: 1 as const, bookId: book.id, contentHash: book.contentHash, revision: await revision(page, book.id), locator: child.start,
    }))
    expect(hiddenLocate.chapter?.id).toBe(parent.id)
    const oldRestore = { schemaVersion: 1 as const, bookId: book.id, revision: afterHide.revision, startOffset: child.start.offset }
    value(await page.evaluate((request) => window.congRead.chapters.restore(request), oldRestore))
    expect(await revision(page, book.id)).toBe(initial.revision)
    expect(await page.evaluate((request) => window.congRead.chapters.hide(request), oldRequest))
      .toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(value(await hiddenStatus(page, book.id)).count).toBe(0)
    await hide(page, book, child.id)
    expect(await page.evaluate((request) => window.congRead.chapters.restore(request), oldRestore))
      .toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    await restore(page, book.id, child.start.offset)
    await hide(page, book, parent.id)
    const children = await catalog(page, book.id)
    expect(children.items).toHaveLength(17)
    expect(children.items.every((item) => item.level === 1 && item.parentId === parent.id)).toBe(true)
    for (const item of children.items) await hide(page, book, item.id)
    expect((await catalog(page, book.id)).items).toEqual([])
    expect(value(await hiddenStatus(page, book.id)).count).toBe(18)
    await count(page, book.id, 0); await count(page, book.id, 17, 'body')
    await restore(page, book.id, child.start.offset)
    expect((await catalog(page, book.id)).items.map((item) => item.id)).toEqual([child.id])
    await count(page, book.id, 1)
    await app.close()
    ;({ app, page } = await launch(data, source))
    expect(value(await hiddenStatus(page, book.id)).count).toBe(17)
    expect((await catalog(page, book.id)).items.map((item) => item.id)).toEqual([child.id])
    await count(page, book.id, 1)
    expect(await files.readFile(source, 'utf8')).toBe(text)
  } finally { await app.close() }
})

test('当前规则不含隐藏项时恢复只删选择，独立修订变化而可见修订保持一致', async ({}, info) => {
  test.setTimeout(60_000)
  const data = info.outputPath('data'), source = info.outputPath(`${title}.txt`)
  await files.mkdir(path.dirname(source), { recursive: true }); await files.writeFile(source, text)
  const { app, page } = await launch(data, source)
  try {
    const book = await importFixture(page), target = (await catalog(page, book.id)).items[1]
    await hide(page, book, target.id)
    const oldHidden = value(await hiddenStatus(page, book.id))
    // Fixture transition through the production repository models a changed rule
    // output. It is confined to this test library and does not add an app backdoor.
    const connection = new DatabaseConnection(path.join(data, 'congread.sqlite')).open()
    try {
      const repository = new SqliteChaptersRepository(connection)
      repository.replace({ bookId: book.id, contentHash: book.contentHash,
        expectedGeneration: repository.getSnapshot(book.id).analysis!.generation, generation: randomUUID(),
        outline: { ...analyzeTxtChapters(text), chapters: [] } })
    } finally { connection.close() }
    const dormant = value(await hiddenStatus(page, book.id))
    expect(dormant.revision).not.toBe(oldHidden.revision)
    expect((await hiddenPage(page, book.id)).items).toEqual([{ startOffset: target.start.offset, title: target.title, recognized: false }])
    expect(await page.evaluate((request) => window.congRead.chapters.hiddenPage(request), {
      schemaVersion: 1 as const, bookId: book.id, revision: oldHidden.revision, cursor: null, pageSize: 128,
    })).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    const visibleBefore = await revision(page, book.id)
    await restore(page, book.id, target.start.offset)
    expect((await catalog(page, book.id)).items).toEqual([])
    expect(await revision(page, book.id)).toBe(visibleBefore)
    expect(value(await hiddenStatus(page, book.id))).toMatchObject({ count: 0 })
    expect(value(await hiddenStatus(page, book.id)).revision).not.toBe(dormant.revision)
    await count(page, book.id, 0); await count(page, book.id, 17, 'body')
    expect(await files.readFile(source, 'utf8')).toBe(text)
  } finally { await app.close() }
})
