import { _electron as electron, expect, test, type Page } from '@playwright/test'
import * as files from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..'), packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const title = '全局搜索导航样书', count = 91_716, perLine = 50
const patterns = ['AbC🚀 ', 'abc🚀 ', 'ABC🚀 ']
const lead = '前言🧭 甲\u2028乙\u2029丙\n\n' + 'a'.repeat(1499) + '🚀边界\n\n'
const offsets: number[] = []
let text = lead
for (let first = 0; first < count; first += perLine) {
  text += `记录${first / perLine}：`
  for (let item = first; item < Math.min(count, first + perLine); item++) {
    offsets.push(text.length); text += patterns[item % patterns.length]
  }
  text += '\n'
}

async function targetGeometry(page: Page, ordinal: number) {
  return page.getByTestId('reader-scroll').evaluate((reader, { ordinal, perLine, patterns }) => {
    const label = `记录${Math.floor(ordinal / perLine)}：`
    const paragraph = Array.from(reader.querySelectorAll('.text-block')).find((element) => element.textContent?.startsWith(label))
    const node = paragraph?.firstChild
    if (!node) return null
    const start = label.length + (ordinal % perLine) * patterns[0].length
    const range = document.createRange()
    range.setStart(node, start); range.setEnd(node, start + 3)
    const bounds = range.getBoundingClientRect(), viewport = reader.getBoundingClientRect()
    const panel = document.querySelector('[aria-label="书内搜索"]')?.getBoundingClientRect()
    const covered = !!panel && bounds.left < panel.right && bounds.right > panel.left && bounds.top < panel.bottom && bounds.bottom > panel.top
    return { text: range.toString(), top: bounds.top - viewport.top, height: bounds.height,
      visible: bounds.top >= viewport.top - 1 && bounds.bottom <= viewport.bottom + 1 && bounds.right > viewport.left && bounds.left < viewport.right,
      atBottom: reader.scrollHeight - reader.clientHeight - reader.scrollTop <= 1,
      covered }
  }, { ordinal, perLine, patterns })
}

async function savedOffset(page: Page, bookId: string) {
  const response = await page.evaluate(() => window.congRead.listBooks())
  return response.ok ? response.value.find((book) => book.id === bookId)?.progress.anchorOffset : null
}

test('真实搜索全局首尾循环、跨页与点击定位保持Locator，窄窗和重启可见', async ({}, info) => {
  test.setTimeout(90_000)
  const data = info.outputPath('data'), source = info.outputPath(`${title}.txt`)
  await files.mkdir(path.dirname(source), { recursive: true })
  await files.writeFile(source, text)
  const launch = () => electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: source } })
  let app = await launch()
  try {
    let page = await app.firstWindow()
    expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
      .toEqual({ packaged, asar: packaged })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1080, 800))
    await page.getByRole('button', { name: '选择电子书' }).click()
    await page.getByRole('button', { name: `打开《${title}》` }).waitFor()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok || books.value.length !== 1) throw new Error('Expected one navigation book')
    const book = books.value[0]
    await expect.poll(async () => JSON.parse(await files.readFile(path.join(data, 'books', book.id, 'processing.pending.json'), 'utf8')).pending,
      { timeout: 20_000 }).toEqual([])
    await expect.poll(() => page.evaluate((bookId) => window.congRead.search.status({ schemaVersion: 1, bookId }), book.id),
      { timeout: 20_000 }).toMatchObject({ ok: true, value: { state: 'ready' } })
    const cache = path.join(data, 'search-cache', `${book.id}.sqlite`), cacheBefore = await files.readFile(cache)
    await page.getByRole('button', { name: `打开《${title}》` }).click()
    const trigger = page.getByRole('button', { name: '搜索', exact: true })
    await trigger.press('Enter')
    const panel = page.getByRole('region', { name: '书内搜索' }), input = panel.getByLabel('搜索正文', { exact: true })
    const status = panel.getByRole('status', { name: '搜索状态' })
    const previous = panel.getByRole('button', { name: '上一项', exact: true })
    const next = panel.getByRole('button', { name: '下一项', exact: true })
    await input.fill('aBc'); await input.press('Enter')
    await expect(status).toContainText(`共 ${count} 处匹配`)
    await expect(status).toContainText('尚未定位')
    await expect(panel.getByRole('listitem')).toHaveCount(20)
    expect(await savedOffset(page, book.id)).toBe(0)
    const checked: number[] = []
    const check = async (ordinal: number) => {
      await expect(status).toContainText(`当前第 ${ordinal + 1} 处`)
      await expect(panel.getByRole('button', { name: new RegExp(`^第${ordinal + 1}处匹配：`) }))
        .toHaveAttribute('aria-current', 'location')
      await expect.poll(() => savedOffset(page, book.id)).toBe(offsets[ordinal])
      await expect.poll(async () => {
        const geometry = await targetGeometry(page, ordinal)
        // The final match has no following page to scroll into. At EOF, require
        // the real bottom boundary and the entire match instead of overscrolling.
        return !!geometry && (Math.abs(geometry.top) <= 3 || (ordinal === count - 1 && geometry.atBottom && geometry.visible))
      }).toBe(true)
      expect(await targetGeometry(page, ordinal)).toMatchObject({ text: patterns[ordinal % patterns.length].slice(0, 3), visible: true, covered: false })
      expect(await panel.getByRole('listitem').count()).toBeLessThanOrEqual(20)
      checked.push(ordinal)
    }
    // With no selection, previous directly reaches the global last occurrence.
    await previous.press('Enter'); await check(count - 1)
    await expect(previous).toBeFocused()
    await expect(panel.getByRole('listitem')).toHaveCount(16)
    await next.press('Space'); await check(0)
    await expect(next).toBeFocused()
    await next.press('Enter'); await check(1)
    await previous.press('Space'); await check(0)
    await panel.getByRole('button', { name: /^第20处匹配：/ }).press('Enter'); await check(19)
    await next.press('Enter'); await check(20)
    await previous.press('Enter'); await check(19)
    await expect(next).toBeVisible()
    await page.screenshot({ path: info.outputPath('search-navigation-wide.png') })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    await next.press('Enter'); await check(20)
    await expect(next).toBeFocused()
    await page.screenshot({ path: info.outputPath('search-navigation-narrow.png') })
    await input.fill('不存在的正文关键词'); await input.press('Enter')
    await expect(status).toContainText('未找到')
    await expect(panel.getByRole('listitem')).toHaveCount(0)
    expect(await savedOffset(page, book.id)).toBe(offsets[20])
    await input.fill('边界'); await input.press('Enter')
    await expect(status).toContainText('共 1 处匹配')
    await expect(status).toContainText('尚未定位')
    for (const button of [next, next, previous]) {
      await button.press('Enter')
      await expect(status).toContainText('当前第 1 处')
      await expect(status).not.toContainText('正在定位')
      await expect.poll(() => savedOffset(page, book.id)).toBe(text.indexOf('边界'))
      await expect(panel.getByRole('button', { name: /^第1处匹配：/ })).toHaveAttribute('aria-current', 'location')
    }
    await input.fill('ABC'); await input.press('Enter')
    await expect(status).toContainText(`共 ${count} 处匹配`)
    await expect(status).toContainText('尚未定位')
    await panel.getByRole('button', { name: /^第20处匹配：/ }).press('Enter'); await check(19)
    await next.press('Enter'); await check(20)
    await panel.getByRole('button', { name: '关闭搜索' }).press('Enter')
    await expect(page.getByTestId('reader-scroll')).toBeFocused()
    await page.getByRole('button', { name: '增大字号' }).click()
    await expect(page.getByText('22', { exact: true })).toBeVisible()
    await expect.poll(async () => Math.abs((await targetGeometry(page, 20))?.top ?? Infinity)).toBeLessThanOrEqual(3)
    await expect.poll(() => savedOffset(page, book.id)).toBe(offsets[20])
    await app.close()
    app = await launch(); page = await app.firstWindow()
    await page.getByRole('button', { name: `打开《${title}》` }).click()
    await expect(page.getByText('22', { exact: true })).toBeVisible()
    await expect.poll(async () => Math.abs((await targetGeometry(page, 20))?.top ?? Infinity)).toBeLessThanOrEqual(3)
    expect(await targetGeometry(page, 20)).toMatchObject({ text: patterns[20 % patterns.length].slice(0, 3), visible: true, covered: false })
    expect(await savedOffset(page, book.id)).toBe(offsets[20])
    expect(await files.readFile(cache)).toEqual(cacheBefore)
    for (const filename of [source, path.join(data, 'books', book.id, 'content.txt'), path.join(data, 'books', book.id, 'source.bin')]) {
      expect(await files.readFile(filename, 'utf8')).toBe(text)
    }
    await files.writeFile(info.outputPath('navigation-reading-evidence.json'), JSON.stringify({ count, checked,
      finalOrdinal: 20, finalOffset: offsets[20], sourcePreserved: true, cachePreserved: true, fontSizeAfterRestart: 22 }, null, 2))
  } finally { await app.close() }
})
