import { _electron as electron, expect, test, type Locator, type Page } from '@playwright/test'
import * as files from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const volume = '第一卷 夜航手记'
const titles = Array.from({ length: 130 }, (_, index) => `第${index + 1}章 夜航的坐标`)
const paragraphText = '星光照在水面，船只沿着既定的航线缓缓前行。船员检查罗盘，记下风向与潮汐，确认下一处停泊的位置。'.repeat(8)
const text = `前言：这本自建样书用于验证目录跳转。\n\n${volume}\n\n${titles.map((title, index) =>
  `　　${title}\n\n${Array.from({ length: 12 }, (_, paragraph) => `航行记录${index + 1}之${paragraph + 1}：${paragraphText}🧭\n\n`).join('')}`).join('')}`

async function launch(userData: string, source: string) {
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: userData, CONGREAD_E2E_IMPORT_PATH: source } })
  try {
    const page = await app.firstWindow()
    expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
      .toEqual({ packaged, asar: packaged })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1080, 800))
    return { app, page }
  } catch (error) {
    await app.close()
    throw error
  }
}

async function importFixture(page: Page) {
  await page.getByRole('button', { name: '选择电子书' }).click()
  await expect(page.getByRole('button', { name: '打开《目录面板样书》' })).toBeVisible()
  const books = await page.evaluate(() => window.congRead.listBooks())
  if (!books.ok || books.value.length !== 1) throw new Error('Expected one imported book')
  const [book] = books.value
  await expect.poll(() => page.evaluate((bookId) => window.congRead.chapters.status({ schemaVersion: 1, bookId }), book.id))
    .toMatchObject({ ok: true, value: { facts: { state: 'ready', visibleCount: 131 } } })
  await page.getByRole('button', { name: '打开《目录面板样书》' }).click()
  await expect(page.getByRole('heading', { name: '目录面板样书' })).toBeVisible()
  return book
}

function savedLocator(userData: string, bookId: string): unknown {
  const database = new DatabaseSync(path.join(userData, 'congread.sqlite'), { readOnly: true })
  try {
    const row = database.prepare('SELECT locator_json FROM reading_progress WHERE book_id=?').get(bookId)
    return row && typeof row.locator_json === 'string' ? JSON.parse(row.locator_json) as unknown : null
  } finally { database.close() }
}

async function topVisibleText(page: Page) {
  return page.getByTestId('reader-scroll').evaluate((reader) => {
    const top = reader.getBoundingClientRect().top
    const blocks = Array.from(reader.querySelectorAll('.text-block'))
    const first = blocks.find((block) => block.getBoundingClientRect().bottom > top + 1)
    return { text: first?.textContent ?? '', delta: first ? first.getBoundingClientRect().top - top : null }
  })
}

async function headingDelta(page: Page, title: string) {
  return page.getByTestId('reader-scroll').evaluate((reader, heading) => {
    const paragraph = Array.from(reader.querySelectorAll('.text-block')).find((block) => block.textContent?.includes(heading))
    const node = paragraph?.firstChild
    if (!node) return null
    const range = document.createRange(), index = (node.textContent ?? '').indexOf(heading)
    range.setStart(node, index); range.setEnd(node, index + 1)
    return range.getBoundingClientRect().top - reader.getBoundingClientRect().top
  }, title)
}

async function wheelToBoundary(page: Page, reader: Locator, bottom: boolean) {
  await reader.hover()
  // Dynamic rows can enlarge the sizer after a distant gesture. Establish the
  // actual boundary before asserting the EOF/zero anchor, using bounded gestures.
  for (let stroke = 0; stroke < 5; stroke++) {
    const metrics = await reader.evaluate((element) => ({ top: element.scrollTop, height: element.scrollHeight, view: element.clientHeight }))
    if (bottom ? metrics.height - metrics.view - metrics.top <= 1 : metrics.top === 0) break
    await page.mouse.wheel(0, (bottom ? 1 : -1) * Math.max(1_000, metrics.height))
    await reader.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  }
  await expect.poll(() => reader.evaluate((element, atBottom) => atBottom
    ? element.scrollHeight - element.clientHeight - element.scrollTop : element.scrollTop, bottom)).toBeLessThanOrEqual(1)
}

test('真实目录面板按需分页并用键盘跳转，精确 Locator 在字号变化及重启后保留', async ({}, info) => {
  test.setTimeout(60_000)
  const userData = info.outputPath('data'), source = info.outputPath('目录面板样书.txt')
  await files.mkdir(path.dirname(source), { recursive: true })
  await files.writeFile(source, text)
  let { app, page } = await launch(userData, source)
  try {
    const book = await importFixture(page)
    const trigger = page.getByRole('button', { name: '目录', exact: true })
    await trigger.press('Enter')
    const panel = page.getByRole('navigation', { name: '书籍目录' })
    await expect(panel).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    await expect(trigger).toBeFocused()
    await trigger.press('Enter')
    await expect(panel.getByRole('button', { name: volume, exact: true })).toBeVisible()
    const current = panel.getByRole('status', { name: '当前章节' })
    await expect(current).toContainText('前言')
    const reader = page.getByTestId('reader-scroll')
    await wheelToBoundary(page, reader, true)
    await expect(current).toContainText(titles[129])
    await expect.poll(() => savedLocator(userData, book.id)).toEqual({ schemaVersion: 1, format: 'txt', offset: text.length })
    // Following a chapter outside the loaded page must not fetch the whole list.
    await expect(panel.getByRole('button', { name: '加载更多章节' })).toBeVisible()
    await expect(panel.getByRole('button', { name: titles[129], exact: true })).toHaveCount(0)
    await wheelToBoundary(page, reader, false)
    await expect.poll(() => reader.evaluate((element) => element.scrollTop)).toBe(0)
    await expect(current).toContainText('前言')
    await expect.poll(() => savedLocator(userData, book.id)).toEqual({ schemaVersion: 1, format: 'txt', offset: 0 })
    await expect(panel.getByRole('button', { name: '跳转到当前章起点' })).toHaveCount(0)
    expect(await panel.getByRole('button').count()).toBeLessThan(60)
    await panel.getByRole('button', { name: '加载更多章节' }).click()
    await expect(panel.getByRole('button', { name: '加载更多章节' })).toBeHidden()
    const list = panel.getByTestId('chapter-list-scroll')
    await list.evaluate((element) => { element.scrollTop = element.scrollHeight })
    const target = titles[128], offset = text.indexOf(target)
    const chapter = panel.getByRole('button', { name: target, exact: true })
    await expect(chapter).toBeVisible()
    expect(await panel.getByRole('button').count()).toBeLessThan(60)
    await page.screenshot({ path: path.join(root, 'out/q19-04/before.png') })
    await chapter.press('Enter')
    await expect(current).toContainText(target)
    await expect(chapter).toHaveAttribute('aria-current', 'location')
    await expect.poll(() => savedLocator(userData, book.id)).toEqual({ schemaVersion: 1, format: 'txt', offset })
    await expect.poll(async () => (await topVisibleText(page)).text).toContain(target)
    await expect.poll(async () => Math.abs(await headingDelta(page, target) ?? Infinity)).toBeLessThan(3)
    await page.screenshot({ path: path.join(root, 'out/q19-04/after.png') })
    await panel.getByRole('button', { name: '关闭目录' }).click()
    await expect(panel).toBeHidden()
    await page.waitForTimeout(1_700)
    expect(savedLocator(userData, book.id)).toEqual({ schemaVersion: 1, format: 'txt', offset })
    await expect.poll(async () => Math.abs(await headingDelta(page, target) ?? Infinity)).toBeLessThan(3)
    await page.getByRole('button', { name: '增大字号' }).click()
    await expect(page.getByText('22', { exact: true })).toBeVisible()
    // A later progress flush must not replace the heading offset with its indented line's start.
    await page.waitForTimeout(1_700)
    expect(savedLocator(userData, book.id)).toEqual({ schemaVersion: 1, format: 'txt', offset })
    await expect.poll(async () => Math.abs(await headingDelta(page, target) ?? Infinity)).toBeLessThan(3)
    await page.getByRole('button', { name: '书架', exact: true }).click()
    await app.close()
    ;({ app, page } = await launch(userData, source))
    await page.getByRole('button', { name: '打开《目录面板样书》' }).click()
    await expect(page.getByText('22', { exact: true })).toBeVisible()
    await expect.poll(async () => (await topVisibleText(page)).text).toContain(target)
    await expect.poll(async () => Math.abs(await headingDelta(page, target) ?? Infinity)).toBeLessThan(3)
    await page.waitForTimeout(1_700)
    expect(savedLocator(userData, book.id)).toEqual({ schemaVersion: 1, format: 'txt', offset })
    await page.getByRole('button', { name: '目录', exact: true }).click()
    await expect(page.getByRole('status', { name: '当前章节' })).toContainText(target)
    await page.screenshot({ path: info.outputPath('chapter-panel-wide.png') })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 650))
    await expect(page.getByRole('navigation', { name: '书籍目录' })).toBeVisible()
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
    expect(fits).toBe(true)
    await page.screenshot({ path: info.outputPath('chapter-panel-narrow.png') })
    expect(await files.readFile(source, 'utf8')).toBe(text)
  } finally { await app.close() }
})

test('真实目录事实改变后点击旧条目不会跳转或保存旧 Locator', async ({}, info) => {
  const userData = info.outputPath('data'), source = info.outputPath('目录面板样书.txt')
  await files.mkdir(path.dirname(source), { recursive: true })
  await files.writeFile(source, text)
  const { app, page } = await launch(userData, source)
  try {
    const book = await importFixture(page)
    await page.getByRole('button', { name: '目录', exact: true }).click()
    const panel = page.getByRole('navigation', { name: '书籍目录' })
    await expect(panel.getByRole('button', { name: titles[0], exact: true })).toBeVisible()
    const database = new DatabaseSync(path.join(userData, 'congread.sqlite'))
    try { database.prepare('UPDATE chapters SET hidden=1 WHERE book_id=? AND title=?').run(book.id, titles[0]) }
    finally { database.close() }
    const before = savedLocator(userData, book.id)
    await panel.getByRole('button', { name: titles[0], exact: true }).press('Enter')
    await expect(panel.getByRole('button', { name: titles[0], exact: true })).toBeHidden()
    await expect(panel.getByRole('button', { name: '关闭目录' })).toBeFocused()
    await expect(panel.getByTestId('chapter-list-scroll')).toHaveAttribute('aria-busy', 'false')
    await expect(panel.getByRole('button', { name: volume, exact: true })).toBeVisible()
    await page.keyboard.press('Tab')
    await expect(panel.getByRole('button', { name: volume, exact: true })).toBeFocused()
    await page.waitForTimeout(1_700)
    expect(savedLocator(userData, book.id)).toEqual(before)
    expect((await topVisibleText(page)).text).toContain('前言')
    expect(await files.readFile(source, 'utf8')).toBe(text)
  } finally { await app.close() }
})
