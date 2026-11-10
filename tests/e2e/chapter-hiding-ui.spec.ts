import { _electron as electron, expect, test, type Page } from '@playwright/test'
import * as files from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..'), packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const title = '隐藏操作样书', parent = '第一卷 测试卷'
const heading = (index: number) => `第${index}章 标记`
const body = (count: number) => `前言。\n\n${parent}\n\n${Array.from({ length: count }, (_, index) =>
  `　　${heading(index + 1)}\n\n${'本章正文，航船继续向前。'.repeat(80)}\n\n`).join('')}`
async function launch(data: string, source: string) {
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: source } })
  try {
    const page = await app.firstWindow()
    await page.getByRole('heading', { name: 'CongRead', exact: true }).waitFor()
    expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
      .toEqual({ packaged, asar: packaged })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1080, 800))
    return { app, page }
  } catch (error) { await app.close(); throw error }
}
async function importFixture(page: Page, count: number) {
  await page.getByRole('button', { name: '选择 TXT 文件' }).click()
  await page.getByRole('button', { name: `打开《${title}》` }).waitFor()
  const books = await page.evaluate(() => window.congRead.listBooks())
  if (!books.ok || books.value.length !== 1) throw new Error('Expected one imported fixture')
  const book = books.value[0]
  await expect.poll(() => page.evaluate((bookId) => window.congRead.chapters.status({ schemaVersion: 1, bookId }), book.id))
    .toMatchObject({ ok: true, value: { facts: { state: 'ready', visibleCount: count + 1 } } })
  return book
}
async function open(page: Page) {
  await page.getByRole('button', { name: `打开《${title}》` }).click()
  await page.getByRole('button', { name: '目录', exact: true }).press('Enter')
  return page.getByRole('navigation', { name: '书籍目录' })
}
async function searchCount(page: Page, bookId: string, expected: number, field: 'chapter' | 'body' | 'title') {
  await expect.poll(async () => {
    const response = await page.evaluate((input) => window.congRead.search.query(input), { schemaVersion: 1 as const,
      scope: { kind: 'book' as const, bookId }, keyword: field === 'title' ? '操作' : '标记', filters: { fields: [field] }, pageSize: 1 })
    return response.ok && response.value.state === 'ready' ? response.value.total : -1
  }, { timeout: 20_000 }).toBe(expected)
}
async function savedOffset(page: Page) {
  const books = await page.evaluate(() => window.congRead.listBooks())
  return books.ok ? books.value[0]?.progress.anchorOffset : null
}

test('用户键盘隐藏、即时撤销与管理恢复保持正文位置，重启和搜索字段一致', async ({}, info) => {
  test.setTimeout(60_000)
  const data = info.outputPath('data'), source = info.outputPath(`${title}.txt`), text = body(3)
  await files.mkdir(path.dirname(source), { recursive: true }); await files.writeFile(source, text)
  let { app, page } = await launch(data, source)
  try {
    const book = await importFixture(page, 3), panel = await open(page)
    const chapter = panel.getByRole('button', { name: heading(1), exact: true })
    await chapter.press('Enter')
    await expect.poll(() => savedOffset(page)).toBe(text.indexOf(heading(1)))
    const reader = page.getByTestId('reader-scroll'), current = panel.getByRole('status', { name: '当前章节' })
    await expect(current).toContainText(heading(1))
    const beforeTop = await reader.evaluate((element) => element.scrollTop)
    const beforeProgress = await page.getByRole('progressbar', { name: '阅读进度' }).getAttribute('aria-valuenow')
    await chapter.press('Tab')
    await expect(panel.getByRole('button', { name: `隐藏 ${heading(1)}`, exact: true })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(chapter).toHaveCount(0)
    await expect(panel.getByRole('button', { name: heading(2), exact: true })).toBeFocused()
    await expect(current).toContainText(parent)
    expect(await reader.evaluate((element) => element.scrollTop)).toBe(beforeTop)
    await expect(page.getByRole('progressbar', { name: '阅读进度' })).toHaveAttribute('aria-valuenow', beforeProgress!)
    expect(await savedOffset(page)).toBe(text.indexOf(heading(1)))
    await searchCount(page, book.id, 2, 'chapter'); await searchCount(page, book.id, 3, 'body'); await searchCount(page, book.id, 1, 'title')
    await panel.getByRole('button', { name: '撤销隐藏' }).press('Space')
    await expect(chapter).toBeVisible(); await expect(current).toContainText(heading(1))
    await expect(panel.getByRole('button', { name: '管理已隐藏章节' })).toBeFocused()
    await panel.getByRole('button', { name: `隐藏 ${parent}`, exact: true }).click()
    await expect(panel.getByRole('button', { name: parent, exact: true })).toHaveCount(0)
    await expect(chapter).toBeVisible()
    await panel.getByRole('button', { name: `隐藏 ${heading(1)}`, exact: true }).click()
    await expect(chapter).toHaveCount(0)
    await panel.getByRole('button', { name: '管理已隐藏章节' }).press('Enter')
    const manager = panel.getByRole('region', { name: '已隐藏章节管理' })
    await expect(manager.getByRole('button', { name: `恢复 ${parent}`, exact: true })).toBeVisible()
    await page.screenshot({ path: info.outputPath('hidden-manager-wide.png') })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
    await expect(manager.getByRole('button', { name: `恢复 ${heading(1)}`, exact: true })).toBeVisible()
    expect(await manager.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    // A button can be "visible" to Playwright while clipped by a zero-height
    // flex child. Check the actual list viewport and its first actionable row.
    await expect.poll(() => manager.getByTestId('hidden-chapter-list-scroll').evaluate((element) => element.clientHeight)).toBeGreaterThanOrEqual(64)
    expect(await manager.getByRole('button', { name: `恢复 ${parent}`, exact: true }).evaluate((button) => {
      const row = button.getBoundingClientRect(), list = button.closest('.chapter-list-scroll')!.getBoundingClientRect()
      const panel = button.closest('nav')!.getBoundingClientRect()
      return Math.min(row.bottom, list.bottom, panel.bottom) - Math.max(row.top, list.top, panel.top)
    })).toBeGreaterThanOrEqual(36)
    await page.screenshot({ path: info.outputPath('hidden-manager-narrow.png') })
    await manager.getByRole('button', { name: `恢复 ${parent}`, exact: true }).press('Enter')
    await expect(manager.getByRole('button', { name: `恢复 ${heading(1)}`, exact: true })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(panel.getByRole('button', { name: '管理已隐藏章节' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: '目录', exact: true })).toBeFocused()
    await app.close()
    ;({ app, page } = await launch(data, source))
    const reopened = await open(page)
    await expect(reopened.getByRole('button', { name: parent, exact: true })).toBeVisible()
    await expect(reopened.getByRole('button', { name: heading(1), exact: true })).toHaveCount(0)
    expect(await savedOffset(page)).toBe(text.indexOf(heading(1)))
    await searchCount(page, book.id, 2, 'chapter'); await searchCount(page, book.id, 3, 'body'); await searchCount(page, book.id, 1, 'title')
    await reopened.getByRole('button', { name: '管理已隐藏章节' }).click()
    await reopened.getByRole('button', { name: `恢复 ${heading(1)}`, exact: true }).click()
    await expect(reopened.getByText('没有已隐藏章节。')).toBeVisible()
    await searchCount(page, book.id, 3, 'chapter')
    expect(await files.readFile(source, 'utf8')).toBe(text)
  } finally { await app.close() }
})

test('全部隐藏后管理入口可用，真实128分页与虚拟焦点行恢复不改变正文', async ({}, info) => {
  test.setTimeout(60_000)
  const data = info.outputPath('data'), source = info.outputPath(`${title}.txt`), text = body(130)
  await files.mkdir(path.dirname(source), { recursive: true }); await files.writeFile(source, text)
  const { app, page } = await launch(data, source)
  try {
    const book = await importFixture(page, 130)
    // Set up a large independent hidden history using the public, validated API.
    await page.evaluate(async (book) => {
      for (let index = 0; index < 131; index++) {
        const status = await window.congRead.chapters.status({ schemaVersion: 1, bookId: book.id })
        const hidden = await window.congRead.chapters.hiddenStatus({ schemaVersion: 1, bookId: book.id })
        if (!status.ok || status.value.facts.state !== 'ready' || !hidden.ok) throw new Error('Fixture status failed')
        const page = await window.congRead.chapters.page({ schemaVersion: 1, bookId: book.id,
          revision: status.value.facts.revision, cursor: null, pageSize: 128 })
        if (!page.ok || !page.value.items.length) throw new Error('Fixture page failed')
        const result = await window.congRead.chapters.hide({ schemaVersion: 1, bookId: book.id, contentHash: book.contentHash,
          revision: status.value.facts.revision, hiddenRevision: hidden.value.revision, chapterId: page.value.items[0].id })
        if (!result.ok) throw new Error('Fixture hide failed')
      }
    }, book)
    const panel = await open(page)
    await panel.getByRole('button', { name: '管理已隐藏章节' }).click()
    const manager = panel.getByRole('region', { name: '已隐藏章节管理' })
    const first = manager.getByRole('button', { name: `恢复 ${parent}`, exact: true })
    await expect(first).toBeVisible()
    await expect(manager.getByRole('button', { name: '加载更多已隐藏章节' })).toBeVisible()
    expect(await manager.getByRole('listitem').count()).toBeLessThan(30)
    await first.press('End')
    const lastFirstPage = manager.getByRole('button', { name: `恢复 ${heading(127)}`, exact: true })
    await expect(lastFirstPage).toBeFocused()
    await page.keyboard.press('ArrowDown')
    const next = manager.getByRole('button', { name: `恢复 ${heading(128)}`, exact: true })
    await expect(next).toBeFocused()
    await expect(manager.getByRole('button', { name: '加载更多已隐藏章节' })).toHaveCount(0)
    expect(await manager.getByRole('listitem').count()).toBeLessThan(30)
    await next.press('Space')
    await expect(next).toHaveCount(0)
    await manager.getByRole('button', { name: '返回目录' }).click()
    await expect(panel.getByRole('button', { name: heading(128), exact: true })).toBeVisible()
    expect(await page.getByTestId('reader-scroll').evaluate((element) => element.scrollTop)).toBe(0)
    await searchCount(page, book.id, 1, 'chapter'); await searchCount(page, book.id, 130, 'body')
    expect(await files.readFile(source, 'utf8')).toBe(text)
  } finally { await app.close() }
})
