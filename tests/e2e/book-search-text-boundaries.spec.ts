import { _electron as electron, expect, test, type Page } from '@playwright/test'
import * as files from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..'), packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const title = 'Unicode 分块样书'
const text = '甲\u2028乙\u2029丙\n丁\n\n' + 'a'.repeat(1499) + '🚀行内命中' + '尾'.repeat(1800) + '\n终章\n'

async function targetRange(page: Page, keyword: string) {
  return page.getByTestId('reader-scroll').evaluate((reader, keyword) => {
    const paragraph = Array.from(reader.querySelectorAll('.text-block')).find((element) => element.textContent?.includes(keyword))
    const node = paragraph?.firstChild, offset = node?.textContent?.indexOf(keyword) ?? -1
    if (!node || offset < 0) return null
    const range = document.createRange()
    range.setStart(node, offset); range.setEnd(node, offset + keyword.length)
    const bounds = range.getBoundingClientRect(), viewport = reader.getBoundingClientRect()
    const firstUnit = document.createRange(), firstCharacter = document.createRange()
    firstUnit.setStart(node, offset); firstUnit.setEnd(node, offset + 1)
    firstCharacter.setStart(node, offset)
    firstCharacter.setEnd(node, offset + (keyword.codePointAt(0)! > 0xffff ? 2 : 1))
    return { text: range.toString(), top: bounds.top - viewport.top, height: bounds.height,
      // Reader restores block starts at the paragraph edge and in-block offsets
      // at their glyph. Font leading must not be mistaken for an offset error.
      anchorTop: (offset === 0 ? paragraph!.getBoundingClientRect().top : firstCharacter.getBoundingClientRect().top) - viewport.top,
      firstUnitTop: firstUnit.getBoundingClientRect().top - viewport.top,
      firstCharacterTop: firstCharacter.getBoundingClientRect().top - viewport.top,
      paragraphTop: paragraph!.getBoundingClientRect().top - viewport.top,
      scrollTop: reader.scrollTop,
      visibleHeight: Math.min(bounds.bottom, viewport.bottom) - Math.max(bounds.top, viewport.top) }
  }, keyword)
}

test('正文保全特殊换行和跨1500单位表情，公共搜索Locator可精确恢复并重启续读', async ({}, info) => {
  test.setTimeout(60_000)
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
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    await page.getByRole('button', { name: `打开《${title}》` }).waitFor()
    const imported = await page.evaluate(() => window.congRead.listBooks())
    if (!imported.ok || imported.value.length !== 1) throw new Error('Expected one Unicode fixture book')
    const book = imported.value[0]
    await expect.poll(async () => JSON.parse(await files.readFile(path.join(data, 'books', book.id, 'processing.pending.json'), 'utf8')).pending,
      { timeout: 20_000 }).toEqual([])
    await expect.poll(() => page.evaluate((bookId) => window.congRead.search.status({ schemaVersion: 1, bookId }), book.id),
      { timeout: 20_000 }).toMatchObject({ ok: true, value: { state: 'ready' } })
    const cache = path.join(data, 'search-cache', `${book.id}.sqlite`), cacheBefore = await files.readFile(cache)
    for (const keyword of ['乙', '🚀行内命中']) {
      const result = await page.evaluate((input) => window.congRead.search.query(input), { schemaVersion: 1 as const,
        scope: { kind: 'book' as const, bookId: book.id }, keyword, filters: { fields: ['body'] as const }, navigation: true as const })
      expect(result).toMatchObject({ ok: true, value: { state: 'ready', total: 1,
        navigation: { contentHash: book.contentHash }, items: [{ locator: { schemaVersion: 1, format: 'txt', offset: text.indexOf(keyword) } }] } })
      if (!result.ok || result.value.items[0]?.locator.format !== 'txt') throw new Error('Expected exact TXT search locator')
      const offset = result.value.items[0].locator.offset
      expect(await page.evaluate((request) => window.congRead.updateProgress(request), { bookId: book.id, anchorOffset: offset }))
        .toMatchObject({ ok: true })
      await page.getByRole('button', { name: `打开《${title}》` }).click()
      try {
        await expect.poll(async () => Math.abs((await targetRange(page, keyword))?.anchorTop ?? Infinity)).toBeLessThanOrEqual(2)
      } catch (error) {
        await files.writeFile(info.outputPath('range-metrics.json'), JSON.stringify(await targetRange(page, keyword), null, 2))
        await page.screenshot({ path: info.outputPath('range-position.png') })
        throw error
      }
      expect(await targetRange(page, keyword)).toMatchObject({ text: keyword })
      const range = (await targetRange(page, keyword))!
      expect(range.visibleHeight).toBeGreaterThanOrEqual(range.height - 1)
      const body = await page.getByTestId('reader-scroll').locator('.text-block').allTextContents()
      // This small fixture fits inside the virtual overscan, so all canonical units
      // must exist in the actual Reader DOM, including the Unicode separators.
      expect(body.join('')).toBe(text)
      for (let index = 1; index < body.length; index++) {
        expect(/[\ud800-\udbff]$/.test(body[index - 1]) && /^[\udc00-\udfff]/.test(body[index])).toBe(false)
      }
      await page.screenshot({ path: info.outputPath(keyword === '乙' ? 'unicode-separators-reader.png' : 'astral-boundary-reader.png') })
      await page.getByRole('button', { name: /书架/ }).click()
    }
    const saved = await page.evaluate(() => window.congRead.listBooks())
    expect(saved).toMatchObject({ ok: true, value: [{ id: book.id, progress: { anchorOffset: text.indexOf('🚀行内命中') } }] })
    await app.close()
    app = await launch(); page = await app.firstWindow()
    await page.getByRole('button', { name: `打开《${title}》` }).click()
    await expect.poll(async () => Math.abs((await targetRange(page, '🚀行内命中'))?.anchorTop ?? Infinity)).toBeLessThanOrEqual(2)
    expect(await page.getByTestId('reader-scroll').locator('.text-block').allTextContents()).toContainEqual(expect.stringContaining('🚀行内命中'))
    expect(await files.readFile(cache)).toEqual(cacheBefore)
    for (const filename of [source, path.join(data, 'books', book.id, 'content.txt'), path.join(data, 'books', book.id, 'source.bin')]) {
      expect(await files.readFile(filename, 'utf8')).toBe(text)
    }
  } finally { await app.close() }
})
