import { _electron as electron, expect, test } from '@playwright/test'
import { DatabaseSync } from 'node:sqlite'
import * as files from 'node:fs/promises'
import path from 'node:path'
import type { AnnotationCreateRequest, AnnotationRecord } from '../../src/shared/ipc/contracts'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const title = '书签位置样书'
const chapter = '第二章 夜潮'
const keyword = '🚀夜潮信号'
const text = `前言🧭\n\n第一章 启程\n\n${'船沿河岸航行，读者继续阅读。\n'.repeat(32)}\n${chapter}\n\n记录${keyword}，到达下一处航标。\n${'远方灯塔依旧清晰。\n'.repeat(32)}`

test('窄窗键盘在当前阅读位置添加书签，并在并发请求和重启后返回同一条记录', async ({}, info) => {
  test.setTimeout(60_000)
  const data = info.outputPath('data')
  const source = info.outputPath(`${title}.txt`)
  await files.mkdir(info.outputDir, { recursive: true })
  await files.writeFile(source, text)
  const launch = () => electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: source } })
  const app = await launch()
  const offset = text.indexOf(keyword)
  let saved: AnnotationRecord | undefined
  let request: AnnotationCreateRequest | undefined
  try {
    const page = await app.firstWindow()
    expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
      .toEqual({ packaged, asar: packaged })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    const open = page.getByRole('button', { name: `打开《${title}》` })
    await open.waitFor()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok || books.value.length !== 1) throw new Error('Expected one fixture book')
    const book = books.value[0]
    await expect.poll(() => page.evaluate((bookId) => window.congRead.chapters.status({ schemaVersion: 1, bookId }), book.id),
      { timeout: 20_000 }).toMatchObject({ ok: true, value: { facts: { state: 'ready' } } })
    await expect.poll(() => page.evaluate((bookId) => window.congRead.search.status({ schemaVersion: 1, bookId }), book.id),
      { timeout: 20_000 }).toMatchObject({ ok: true, value: { state: 'ready' } })
    await open.click()
    await page.getByRole('button', { name: '搜索', exact: true }).press('Enter')
    const panel = page.getByRole('region', { name: '书内搜索' })
    const input = panel.getByLabel('搜索正文', { exact: true })
    await input.fill(keyword)
    await input.press('Enter')
    await panel.getByRole('button', { name: '下一项' }).press('Enter')
    await expect(panel.getByRole('status', { name: '搜索状态' })).toContainText('当前第 1 处')
    const currentOffset = async () => {
      const result = await page.evaluate(() => window.congRead.listBooks())
      return result.ok ? result.value.find(({ id }) => id === book.id)?.progress.anchorOffset : null
    }
    await expect.poll(currentOffset).toBe(offset)

    request = { bookId: book.id, contentHash: book.contentHash, kind: 'bookmark',
      start: { schemaVersion: 1, format: 'txt', offset }, end: null, quote: null, note: null }
    const stale = await page.evaluate((data) => window.congRead.annotations.create(data), { ...request, contentHash: 'f'.repeat(64) })
    expect(stale).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    const readBookmarks = () => page.evaluate((bookId) => window.congRead.annotations.list({ bookId, pageSize: 10, cursor: null }), book.id)
    expect(await readBookmarks()).toEqual({ ok: true, value: { items: [], nextCursor: null } })
    const add = page.getByRole('button', { name: '添加书签', exact: true })
    await add.press('Enter')
    await expect(page.getByRole('status', { name: '书签状态' })).toHaveText('已添加书签')
    await expect(add).toBeFocused()
    const created = await readBookmarks()
    expect(created).toMatchObject({ ok: true, value: { items: [{ start: request.start, chapterTitle: chapter }], nextCursor: null } })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await expect(page.getByRole('button', { name: '快捷键说明' })).toBeInViewport({ ratio: 1 })
    expect(await page.locator('.reader-toolbar').evaluate(toolbar => {
      const bounds = toolbar.getBoundingClientRect()
      const status = toolbar.querySelector('.bookmark-status')!.getBoundingClientRect()
      return status.bottom <= bounds.bottom && toolbar.querySelector('h1')!.clientWidth > 40
    })).toBe(true)
    await page.screenshot({ path: info.outputPath('bookmark-toolbar-narrow.png') })
    const results = await page.evaluate((data) => Promise.all([
      window.congRead.annotations.create(data),
      window.congRead.annotations.create({ ...data, quote: '重复请求的摘要' }),
    ]), request)
    const [result, duplicate] = results
    expect(result).toMatchObject({ ok: true, value: { bookId: book.id, kind: 'bookmark', start: request.start,
      end: null, chapterTitle: chapter, chapterId: expect.any(String), quote: expect.stringContaining(keyword) } })
    if (!result.ok || result.value.chapterTitle == null || result.value.quote == null) throw new Error('Expected bookmark with a chapter and summary')
    expect(duplicate).toEqual(result)
    expect(created).toEqual({ ok: true, value: { items: [result.value], nextCursor: null } })
    saved = result.value
    const { bookId, createdAt, updatedAt } = saved
    expect(Date.parse(createdAt)).toBeGreaterThan(0)
    expect(updatedAt).toBe(createdAt)
    expect(await currentOffset()).toBe(offset)
    expect(await files.readFile(source, 'utf8')).toBe(text)
    expect(await files.readFile(path.join(data, 'books', bookId, 'content.txt'), 'utf8')).toBe(text)
  } finally { await app.close() }

  if (!request || !saved) throw new Error('Expected a saved bookmark before restarting')
  const reopened = await launch()
  try {
    const page = await reopened.firstWindow()
    await page.getByRole('button', { name: `打开《${title}》` }).waitFor()
    const retry: AnnotationCreateRequest = {
      ...request, start: { schemaVersion: 1, format: 'txt', offset, quote: { exact: keyword } },
    }
    const result = await page.evaluate((data) => window.congRead.annotations.create(data), retry)
    expect(result).toEqual({ ok: true, value: saved })
  } finally { await reopened.close() }

  const db = new DatabaseSync(path.join(data, 'congread.sqlite'), { readOnly: true })
  try {
    const row = db.prepare(`SELECT a.id, a.book_id, a.chapter_title, a.quote, a.created_at, a.updated_at,
      json_extract(a.start_locator_json, '$.offset') AS offset, c.title AS chapter
      FROM annotations a JOIN chapters c ON c.id = a.chapter_id WHERE a.kind='bookmark'`).all()
    expect(row).toEqual([{ id: saved.id, book_id: saved.bookId, chapter_title: saved.chapterTitle,
      quote: saved.quote, created_at: saved.createdAt, updated_at: saved.updatedAt, offset, chapter }])
    expect(db.prepare('SELECT COUNT(*) AS count FROM annotations').get()).toMatchObject({ count: 1 })
  } finally { db.close() }
})
