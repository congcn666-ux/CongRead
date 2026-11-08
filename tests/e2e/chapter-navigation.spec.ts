import { _electron as electron, expect, test, type Page } from '@playwright/test'
import * as files from 'node:fs/promises'
import path from 'node:path'
import { DatabaseConnection } from '../../src/main/db/connection'
import type { ChapterLocateRequest, ChapterPageRequest, ChapterStatusRequest } from '../../src/shared/chapters/contracts'
import type { IpcResult } from '../../src/shared/ipc/result'

const root = path.resolve(__dirname, '../..'), packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const chapters = Array.from({ length: 130 }, (_, index) => `第${index + 1}章 目录定位`)
const volume = '第一卷 测试目录'
const text = `这是卷之前的前言。\n\n${volume}\n\n${chapters.map((title) => `${title}\n\n本章正文。\n\n`).join('')}`

function valueOf<T>(response: IpcResult<T>): T {
  if (!response.ok) throw new Error(`Chapter IPC failed: ${response.error.code}`)
  return response.value
}

const status = (page: Page, request: ChapterStatusRequest) =>
  page.evaluate((input) => window.congRead.chapters.status(input), request)
const chapterPage = (page: Page, request: ChapterPageRequest) =>
  page.evaluate((input) => window.congRead.chapters.page(input), request)
const locate = (page: Page, request: ChapterLocateRequest) =>
  page.evaluate((input) => window.congRead.chapters.locate(input), request)

test('真实目录 IPC 跨页定位，隐藏后拒绝旧修订并定位到可见父卷', async ({}, info) => {
  test.setTimeout(60_000)
  const userData = info.outputPath('data'), source = info.outputPath('目录导航样本.txt')
  await files.mkdir(path.dirname(source), { recursive: true })
  await files.writeFile(source, text)
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: userData, CONGREAD_E2E_IMPORT_PATH: source } })
  try {
    expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
      .toEqual({ packaged, asar: packaged })
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    await expect(page.getByRole('button', { name: '打开《目录导航样本》' })).toBeVisible()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok || books.value.length !== 1) throw new Error('Expected one imported fixture book')
    const [book] = books.value
    const request = { schemaVersion: 1, bookId: book.id } as const
    await expect.poll(() => status(page, request), { timeout: 20_000 }).toMatchObject({ ok: true, value: {
      facts: { state: 'ready', visibleCount: 131, contentHash: book.contentHash, contentLength: text.length },
      task: { type: 'analyze', state: 'succeeded' },
    } })
    const facts = valueOf(await status(page, request)).facts
    if (facts.state !== 'ready') throw new Error('Directory not ready')
    const pageRequest = { ...request, revision: facts.revision, pageSize: 128, cursor: null }
    const first = valueOf(await chapterPage(page, pageRequest))
    expect(first.items).toHaveLength(128)
    expect(first.nextCursor).not.toBeNull()
    const second = valueOf(await chapterPage(page, { ...pageRequest, cursor: first.nextCursor }))
    expect(second.items).toHaveLength(3)
    expect(second.nextCursor).toBeNull()
    const all = [...first.items, ...second.items], parent = all[0], child = all[1], last = all.at(-1)!
    expect(all.map((item) => item.title)).toEqual([volume, ...chapters])
    expect(all.map((item) => item.start.offset)).toEqual([volume, ...chapters].map((title) => text.indexOf(title)))
    expect(child).toMatchObject({ level: 1, parentId: parent.id })
    const at = (offset: number, revision = facts.revision, contentHash = book.contentHash) =>
      locate(page, { ...request, revision, contentHash, locator: { schemaVersion: 1, format: 'txt', offset } })
    expect(valueOf(await at(0)).chapter).toBeNull()
    expect(valueOf(await at(child.start.offset)).chapter).toEqual(child)
    expect(valueOf(await at(text.length)).chapter).toEqual(last)
    expect(await at(child.start.offset, facts.revision, '0'.repeat(64))).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })

    // Change only the isolated fixture's committed catalog, not the source or a user library.
    const connection = new DatabaseConnection(path.join(userData, 'congread.sqlite')).open()
    try { connection.database.prepare('UPDATE chapters SET hidden=1 WHERE book_id=? AND id=?').run(book.id, child.id) }
    finally { connection.close() }
    expect(await chapterPage(page, { ...pageRequest, cursor: first.nextCursor })).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(await at(child.start.offset)).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    const refreshed = valueOf(await status(page, request)).facts
    expect(refreshed).toMatchObject({ state: 'ready', visibleCount: 130 })
    if (refreshed.state !== 'ready') throw new Error('Changed directory not ready')
    expect(refreshed.revision).not.toBe(facts.revision)
    expect(valueOf(await at(child.start.offset, refreshed.revision)).chapter).toEqual(parent)
    expect(await files.readFile(source, 'utf8')).toBe(text)
  } finally { await app.close() }
})
