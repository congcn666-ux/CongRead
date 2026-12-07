import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { DatabaseSync } from 'node:sqlite'
import * as files from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, `out/CongRead-win32-${process.arch}/CongRead.exe`) : require('electron') as string
const title = '侧栏书签样书', keyword = '🚀潮汐号'
const text = '前言🧭\n\n第一章 起航\n' + '绕过山岬和海岛。\n'.repeat(64) +
  `第二章 风浪\n\n信号${keyword}，出现在夜空。\n` + '罗盘仍指向南方。\n'.repeat(64)
const offset = text.indexOf(keyword)

async function saved(page: Page, bookId: string) {
  const response = await page.evaluate(() => window.congRead.listBooks())
  return response.ok ? response.value.find((book) => book.id === bookId)?.progress.anchorOffset : null
}

test('在真实阅读器中打开书签、跳转并删除失效条目，关闭后恢复焦点', async ({}, info) => {
  test.setTimeout(60_000)
  const data = info.outputPath('data'), source = info.outputPath(`${title}.txt`)
  await files.mkdir(info.outputDir, { recursive: true })
  await files.writeFile(source, text)
  const launch = () => electron.launch({ executablePath, args: packaged ? [] : [root], env: {
    ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: source,
  } })
  const open = (page: Page) => page.getByRole('button', { name: `打开《${title}》` })
  const trigger = (page: Page) => page.getByRole('button', { name: '书签', exact: true })
  const panel = (page: Page) => page.getByRole('region', { name: '书签列表' })
  const add = (page: Page) => page.getByRole('button', { name: '添加书签', exact: true })

  const app = await launch()
  let bookId: string
  try {
    const page = await app.firstWindow()
    expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
      .toEqual({ packaged, asar: packaged })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1060, 720))
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    await open(page).waitFor()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok || books.value.length !== 1) throw new Error('Expected a single imported book')
    bookId = books.value[0].id
    const getIndex = () => page.evaluate((bookId) => window.congRead.search.status({ schemaVersion: 1, bookId }), bookId)
    await expect.poll(getIndex, { timeout: 20_000 }).toMatchObject({ ok: true, value: { state: 'ready' } })
    await open(page).click()
    await trigger(page).press('Enter')
    await expect(panel(page).getByRole('button', { name: '关闭书签' })).toBeFocused()
    await expect(panel(page).getByText('还没有书签。')).toBeVisible()
    await add(page).press('Enter')
    await expect(panel(page).getByRole('listitem')).toHaveCount(1)

    const searchTrigger = page.getByRole('button', { name: '搜索', exact: true })
    await searchTrigger.press('Enter')
    await expect(panel(page)).toBeHidden()
    const search = page.getByRole('region', { name: '书内搜索' })
    const input = search.getByLabel('搜索正文', { exact: true })
    await input.fill(keyword)
    await input.press('Enter')
    await search.getByRole('button', { name: '下一项' }).press('Enter')
    await expect.poll(() => saved(page, bookId)).toBe(offset)
    await add(page).press('Enter')
    await expect(page.getByRole('status', { name: '书签状态' })).toHaveText('已添加书签')
    await trigger(page).press('Enter')
    await expect(search).toBeHidden()
    await expect(panel(page).getByRole('listitem')).toHaveCount(2)
    await panel(page).getByRole('button', { name: /^跳转到书签：前言/ }).press('Enter')
    await expect.poll(() => saved(page, bookId)).toBe(0)
    await panel(page).getByRole('button', { name: /^跳转到书签：🚀潮汐号/ }).press('Enter')
    await expect.poll(() => saved(page, bookId)).toBe(offset)
    const reader = page.getByTestId('reader-scroll')
    await expect.poll(() => reader.evaluate((node, phrase) => {
      const block = Array.from(node.querySelectorAll('.text-block')).find((p) => p.textContent.includes(phrase))
      if (!block?.firstChild) return false
      const range = document.createRange()
      const i = block.textContent.indexOf(phrase)
      range.setStart(block.firstChild, i)
      range.setEnd(block.firstChild, i + phrase.length)
      const rect = range.getBoundingClientRect(), viewport = node.getBoundingClientRect()
      return rect.width > 0 && Math.abs(rect.top - viewport.top) <= 3 && rect.bottom < viewport.bottom
    }, keyword)).toBe(true)
    await page.screenshot({ path: info.outputPath('bookmark-sidebar-wide.png') })
  } finally { await app.close() }

  // Use the fixture's persisted orphaned flag to exercise how the reader displays an invalid position.
  const db = new DatabaseSync(path.join(data, 'congread.sqlite'))
  try {
    expect(db.prepare(`UPDATE annotations SET orphaned = 1
      WHERE book_id = ? AND json_extract(start_locator_json, '$.offset') = ?`).run(bookId!, offset).changes).toBe(1)
  } finally { db.close() }
  const reopened = await launch()
  try {
    const page = await reopened.firstWindow()
    await reopened.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
    await open(page).click()
    await trigger(page).press('Enter')
    await expect(panel(page).getByRole('listitem')).toHaveCount(2)
    const row = panel(page).getByRole('listitem').filter({ hasText: keyword })
    await expect(row.getByText('此书签无法定位。')).toBeVisible()
    await expect(row.getByRole('button', { name: /^跳转到书签/ })).toBeDisabled()
    expect(await saved(page, bookId!)).toBe(offset)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: info.outputPath('bookmark-sidebar-narrow.png') })
    await row.getByRole('button', { name: /^删除书签/ }).press('Enter')
    await expect(row).toHaveCount(0)
    await expect(panel(page).getByRole('listitem')).toHaveCount(1)
    const close = panel(page).getByRole('button', { name: '关闭书签' })
    await expect(close).toBeFocused()
    await close.press('Escape')
    await expect(panel(page)).toBeHidden()
    await expect(trigger(page)).toBeFocused()
    expect(await saved(page, bookId!)).toBe(offset)
    expect(await files.readFile(source, 'utf8')).toBe(text)
  } finally { await reopened.close() }
})
