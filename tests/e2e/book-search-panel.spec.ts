import { _electron as electron, expect, test } from '@playwright/test'
import * as files from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..'), packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('书内搜索可键盘提交、换词与关闭，窄窗口可用并保持精确阅读锚点', async ({}, info) => {
  test.setTimeout(60_000)
  const data = info.outputPath('data'), source = info.outputPath('AbC 搜索面板.txt')
  const text = '前言🧭\n\n第一章 验收\n\n' + Array.from({ length: 24 }, (_, index) =>
    `第${index + 1}段：${['AbC', 'abc', 'ABC'][index % 3]}。${'航船沿着河岸前行，读者可以继续阅读。'.repeat(20)}\n\n`).join('') +
    '<img src=x onerror=evil()>\n'
  await files.mkdir(path.dirname(source), { recursive: true })
  await files.writeFile(source, text)
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: source } })
  try {
    const page = await app.firstWindow()
    expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
      .toEqual({ packaged, asar: packaged })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1080, 800))
    await page.getByRole('button', { name: '选择电子书' }).click()
    const open = page.getByRole('button', { name: '打开《AbC 搜索面板》' })
    await open.waitFor()
    const imported = await page.evaluate(() => window.congRead.listBooks())
    if (!imported.ok || imported.value.length !== 1) throw new Error('Expected one panel fixture book')
    const book = imported.value[0], anchor = text.indexOf('AbC') + 1
    await expect.poll(async () => JSON.parse(await files.readFile(path.join(data, 'books', book.id, 'processing.pending.json'), 'utf8')).pending,
      { timeout: 20_000 }).toEqual([])
    await expect.poll(() => page.evaluate((bookId) => window.congRead.search.status({ schemaVersion: 1, bookId }), book.id),
      { timeout: 20_000 }).toMatchObject({ ok: true, value: { state: 'ready' } })
    expect(await page.evaluate((input) => window.congRead.updateProgress(input), { bookId: book.id, anchorOffset: anchor }))
      .toMatchObject({ ok: true })
    await open.click()
    const trigger = page.getByRole('button', { name: '搜索', exact: true })
    await trigger.press('Enter')
    const panel = page.getByRole('region', { name: '书内搜索' }), input = panel.getByLabel('搜索正文', { exact: true })
    const status = panel.getByRole('status', { name: '搜索状态' })
    await expect(input).toBeFocused()
    await input.fill('aBc')
    await input.press('Enter')
    await expect(status).toContainText('共 24 处匹配')
    await expect(panel.getByRole('listitem')).toHaveCount(20)
    await expect(status).toContainText('显示第 1–20 项')
    await expect(input).toBeFocused()
    expect(await panel.locator('mark').allTextContents()).toEqual(Array.from({ length: 20 }, (_, index) => ['AbC', 'abc', 'ABC'][index % 3]))
    // The current phase highlights snippets only; body Text nodes remain intact for exact positioning.
    expect(await page.getByTestId('reader-scroll').locator('mark').count()).toBe(0)
    await page.screenshot({ path: info.outputPath('book-search-wide.png') })

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
    await expect(input).toBeVisible()
    expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    expect(await panel.evaluate((element) => {
      const panel = element.getBoundingClientRect()
      const input = element.querySelector('input')!.getBoundingClientRect()
      return Math.min(panel.bottom, input.bottom, window.innerHeight) - Math.max(panel.top, input.top)
    })).toBeGreaterThanOrEqual(24)
    expect(await trigger.evaluate((button) => {
      const tools = document.querySelector('.reader-tools')!.getBoundingClientRect(), bounds = button.getBoundingClientRect()
      return bounds.right <= tools.left
    })).toBe(true)
    expect(await panel.locator('mark').first().evaluate((mark) => {
      const bounds = mark.getBoundingClientRect(), panel = mark.closest('aside')!.getBoundingClientRect()
      return Math.min(bounds.bottom, panel.bottom, window.innerHeight) - Math.max(bounds.top, panel.top)
    })).toBeGreaterThanOrEqual(12)
    await page.screenshot({ path: info.outputPath('book-search-narrow.png') })

    await input.fill('<img src=x onerror=evil()>')
    await input.press('Enter')
    await expect(status).toContainText('共 1 处匹配')
    await expect(panel.getByRole('listitem')).toHaveCount(1)
    await expect(panel.locator('mark')).toHaveText('<img src=x onerror=evil()>')
    expect(await panel.locator('img,script').count()).toBe(0)
    // Debounced input submits without Enter and removes the preceding results.
    await input.fill('不存在的关键词')
    await expect(panel.getByRole('listitem')).toHaveCount(0)
    await expect(status).toContainText('未找到')
    await input.press('Escape')
    await expect(panel).toHaveCount(0)
    await expect(page.getByTestId('reader-scroll')).toBeFocused()
    await trigger.press('Enter')
    await expect(input).toBeFocused()
    await expect(input).toHaveValue('')
    await input.fill('abc')
    await input.press('Enter')
    await expect(status).toContainText('共 24 处匹配')
    await panel.getByRole('button', { name: '关闭搜索' }).press('Enter')
    await expect(page.getByTestId('reader-scroll')).toBeFocused()

    const directoryTrigger = page.getByRole('button', { name: '目录', exact: true })
    await directoryTrigger.press('Enter')
    await expect(page.getByRole('navigation', { name: '书籍目录' })).toBeVisible()
    await trigger.press('Enter')
    await expect(page.getByRole('navigation', { name: '书籍目录' })).toHaveCount(0)
    await expect(input).toBeFocused()
    await directoryTrigger.press('Enter')
    await expect(panel).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    await expect.poll(async () => {
      const books = await page.evaluate(() => window.congRead.listBooks())
      return books.ok ? books.value[0]?.progress.anchorOffset : null
    }).toBe(anchor)
    // Inspect installed Chromium's capability for the later body-highlighting task;
    // this task does not install highlights or alter body nodes.
    const capability = await page.evaluate(() => ({
      registry: 'highlights' in CSS,
      constructor: typeof (globalThis as unknown as { Highlight?: unknown }).Highlight,
      selector: CSS.supports('selector(::highlight(congread-search))'),
    }))
    await files.writeFile(info.outputPath('highlight-capability.json'), JSON.stringify(capability, null, 2))
    for (const filename of [source, path.join(data, 'books', book.id, 'content.txt'), path.join(data, 'books', book.id, 'source.bin')]) {
      expect(await files.readFile(filename, 'utf8')).toBe(text)
    }
  } finally { await app.close() }
})
