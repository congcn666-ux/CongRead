import { _electron as electron, expect, test, type Page } from '@playwright/test'
import * as files from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..'), packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const other = 'congread-search-match', current = 'congread-search-current'
const title = '正文高亮样书', intro = '开头🧭 ', group = 'aAaA   ', count = 34
const boundaryMatch = 'z🚀Q', boundaryLine = '侧'.repeat(1498) + boundaryMatch + '边界之后。'
const text = intro + group.repeat(count) + '\n密集' + '书'.repeat(200) + '\n' +
  '这是普通正文，用来拉开可见窗口。\n'.repeat(240) + boundaryLine + '\n' + '这是后续正文。\n'.repeat(40) +
  'm·'.repeat(749) + 'm\n'

interface Target { readonly paragraphStart: string; readonly offset: number; readonly units: number }

async function inspectRanges(page: Page) {
  return page.evaluate(({ other, current }) => {
    const reader = document.querySelector('[data-testid="reader-scroll"]')!
    const inspect = (name: string) => Array.from(CSS.highlights.get(name) ?? [], (range) => ({
      text: (range.startContainer as Text).data.slice(range.startOffset, range.endOffset),
      parent: range.startContainer.parentElement?.getAttribute('data-index'), connected: range.startContainer.isConnected,
    }))
    return { ordinary: inspect(other), selected: inspect(current), priority: CSS.highlights.get(current)?.priority,
      textNodesIntact: Array.from(reader.querySelectorAll('.text-block')).every((p) =>
        p.childNodes.length === 1 && p.firstChild?.nodeType === Node.TEXT_NODE),
      foreign: CSS.highlights.has('sample-annotation') }
  }, { other, current })
}

/** Read actual background pixels in the target glyph rectangles at CSS scale. */
async function pixels(page: Page, targets: readonly Target[], expected = {
  ordinary: [242, 221, 180], selected: [129, 70, 43],
}) {
  const screenshot = (await page.screenshot({ scale: 'css' })).toString('base64')
  return page.evaluate(async ({ screenshot, targets, expected }) => {
    const png = new Image()
    png.src = 'data:image/png;base64,' + screenshot
    await png.decode()
    const canvas = document.createElement('canvas')
    canvas.width = png.width; canvas.height = png.height
    const context = canvas.getContext('2d', { willReadFrequently: true })!
    context.drawImage(png, 0, 0)
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data
    const reader = document.querySelector('[data-testid="reader-scroll"]')!
    const viewport = reader.getBoundingClientRect()
    const paragraphs = Array.from(reader.querySelectorAll('.text-block'))
    return targets.map(({ paragraphStart, offset, units }) => {
      const paragraph = paragraphs.find((node) => node.textContent?.startsWith(paragraphStart))
      const node = paragraph?.firstChild
      if (!node || offset + units > (node.textContent?.length ?? 0)) return { ordinary: 0, selected: 0, area: 0 }
      const range = document.createRange()
      range.setStart(node, offset); range.setEnd(node, offset + units)
      let ordinary = 0, selected = 0, area = 0
      const colors = new Map<string, number>()
      for (const rect of Array.from(range.getClientRects())) {
        const left = Math.max(0, Math.ceil(viewport.left), Math.ceil(rect.left))
        const right = Math.min(canvas.width, Math.floor(viewport.right), Math.floor(rect.right))
        const top = Math.max(0, Math.ceil(viewport.top), Math.ceil(rect.top))
        const bottom = Math.min(canvas.height, Math.floor(viewport.bottom), Math.floor(rect.bottom))
        for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
          const p = (y * canvas.width + x) * 4
          if (expected.ordinary.every((value, channel) => data[p + channel] === value)) ordinary++
          if (expected.selected.every((value, channel) => data[p + channel] === value)) selected++
          const color = `${data[p]},${data[p + 1]},${data[p + 2]}`
          colors.set(color, (colors.get(color) ?? 0) + 1)
          area++
        }
      }
      return { ordinary, selected, area, colors: [...colors].sort((a, b) => b[1] - a[1]).slice(0, 5),
        screenshot: [png.width, png.height], rects: Array.from(range.getClientRects(), (rect) => rect.toJSON()),
        style: getComputedStyle(paragraph!, '::highlight(congread-search-match)').backgroundColor }
    })
  }, { screenshot, targets, expected })
}

async function savedOffset(page: Page) {
  const result = await page.evaluate(() => window.congRead.listBooks())
  return result.ok ? result.value[0]?.progress.anchorOffset : null
}

async function highlightColors(page: Page) {
  return page.locator('.text-block').first().evaluate((paragraph) => {
    const ordinary = getComputedStyle(paragraph, '::highlight(congread-search-match)')
    const selected = getComputedStyle(paragraph, '::highlight(congread-search-current)')
    return { ordinary: ordinary.backgroundColor, selected: selected.backgroundColor,
      foreground: selected.color, decoration: ordinary.textDecorationLine }
  })
}

function rgb(value: string): number[] {
  expect(value).toMatch(/^rgb\(\d+, \d+, \d+\)$/)
  return value.match(/\d+/g)!.map(Number)
}

function contrastRatio(foreground: string, background: string): number {
  const luminance = (color: string) => {
    const [r, g, b] = rgb(color).map((component) => {
      const s = component / 255
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const first = luminance(foreground), second = luminance(background)
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
}

test('正文实际着色区分当前和其他命中，覆盖首20项之外、跨块及清除', async ({}, info) => {
  test.setTimeout(60_000)
  const data = info.outputPath('data'), source = info.outputPath(`${title}.txt`)
  await files.mkdir(path.dirname(source), { recursive: true })
  await files.writeFile(source, text)
  // Keep screenshot RGB deterministic across Windows display color profiles.
  const app = await electron.launch({ executablePath, args: ['--force-color-profile=srgb', ...(packaged ? [] : [root])], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: source } })
  try {
    const page = await app.firstWindow()
    await page.emulateMedia({ colorScheme: 'light', forcedColors: 'none' })
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
    expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
      .toEqual({ packaged, asar: packaged })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1080, 800))
    await page.getByRole('button', { name: '选择电子书' }).click()
    const open = page.getByRole('button', { name: `打开《${title}》` })
    await open.waitFor()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok || books.value.length !== 1) throw new Error('Expected a single highlights fixture book')
    const book = books.value[0]
    await expect.poll(async () => JSON.parse(await files.readFile(path.join(data, 'books', book.id, 'processing.pending.json'), 'utf8')).pending,
      { timeout: 20_000 }).toEqual([])
    await expect.poll(() => page.evaluate((bookId) => window.congRead.search.status({ schemaVersion: 1, bookId }), book.id),
      { timeout: 20_000 }).toMatchObject({ ok: true, value: { state: 'ready' } })
    const tasks = page.getByRole('region', { name: '后台任务' })
    await expect(tasks).toBeVisible()
    await page.getByRole('button', { name: '导入电子书' }).press('Enter')
    await expect(page.getByRole('alert')).toContainText('这本书已经在书架中了。')
    await page.emulateMedia({ colorScheme: 'dark' })
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await expect.poll(() => tasks.evaluate((panel) => {
      const root = document.documentElement
      delete root.dataset.theme
      return {
        systemDark: matchMedia('(prefers-color-scheme: dark)').matches,
        scheme: getComputedStyle(panel).colorScheme,
        shell: getComputedStyle(root).backgroundColor,
        tasks: getComputedStyle(panel).backgroundColor,
      }
    })).toEqual({ systemDark: true, scheme: 'dark', shell: 'rgb(29, 27, 24)', tasks: 'rgb(39, 36, 31)' })
    const shelfPalettes = await page.evaluate(() => {
      const root = document.documentElement, card = document.querySelector('.book-card')!
      const tasks = document.querySelector('.task-status-panel')!
      const banner = document.querySelector('.error-banner')!
      return ['light', 'sepia', 'dark'].map((theme) => {
        root.dataset.theme = theme
        const error = getComputedStyle(banner)
        return {
          shell: getComputedStyle(root).backgroundColor,
          shelf: getComputedStyle(card).backgroundColor,
          tasks: getComputedStyle(tasks).backgroundColor,
          error: { foreground: error.color, background: error.backgroundColor },
        }
      })
    })
    for (const role of ['shell', 'shelf', 'tasks'] as const) {
      expect(new Set(shelfPalettes.map((palette) => palette[role])).size).toBe(3)
    }
    expect(shelfPalettes[0]!.tasks).toBe('rgb(255, 253, 248)')
    await page.getByRole('button', { name: '关闭错误提示' }).press('Enter')
    await page.emulateMedia({ colorScheme: 'light' })
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
    const cache = path.join(data, 'search-cache', `${book.id}.sqlite`), cacheBefore = await files.readFile(cache)
    await open.click()
    const trigger = page.getByRole('button', { name: '搜索', exact: true })
    await trigger.press('Enter')
    const panel = page.getByRole('region', { name: '书内搜索' }), input = panel.getByLabel('搜索正文', { exact: true })
    const status = panel.getByRole('status', { name: '搜索状态' }), next = panel.getByRole('button', { name: '下一项', exact: true })
    const first = { paragraphStart: intro, offset: intro.length, units: 2 }
    const later = { paragraphStart: intro, offset: intro.length + group.length * 24, units: 2 }
    await page.evaluate(() => CSS.highlights.set('sample-annotation', new Highlight()))
    await input.fill('AA'); await input.press('Enter')
    await expect(status).toContainText(`共 ${count * 3} 处匹配`)
    await expect(panel.getByRole('listitem')).toHaveCount(20)
    try {
      await expect.poll(async () => (await pixels(page, [later]))[0]!.ordinary).toBeGreaterThan(5)
    } catch (error) {
      await page.screenshot({ path: info.outputPath('unpainted-matches.png'), scale: 'css' })
      await files.writeFile(info.outputPath('unpainted-matches.json'), JSON.stringify({
        actual: await pixels(page, [first, later]), ranges: await inspectRanges(page),
        geometry: await page.getByTestId('reader-scroll').evaluate((node) => ({
          width: innerWidth, height: innerHeight, dpr: devicePixelRatio,
          top: node.scrollTop, viewport: node.getBoundingClientRect().toJSON(),
          paragraph: node.querySelector('.text-block')?.getBoundingClientRect().toJSON(),
        })),
      }, null, 2))
      throw error
    }
    expect(await savedOffset(page)).toBe(0)
    expect(await inspectRanges(page)).toMatchObject({ selected: [], textNodesIntact: true, foreign: true })

    await next.press('Enter')
    await expect(status).toContainText('当前第 1 处')
    await expect.poll(() => savedOffset(page)).toBe(intro.length)
    await expect.poll(async () => (await pixels(page, [first]))[0]!.selected).toBeGreaterThan(5)
    const overlap = await inspectRanges(page), highlighted = await pixels(page, [first, later])
    expect(overlap).toMatchObject({ selected: [{ text: 'aA', connected: true }], priority: 1, textNodesIntact: true })
    expect(highlighted[1]!.ordinary).toBeGreaterThan(5)
    expect(highlighted[1]!.selected).toBe(0)
    await expect(next).toBeFocused()
    const readerPalettes = await page.evaluate(({ other, current }) => {
      const root = document.documentElement, paper = document.querySelector('.reader-page')!
      const toolbar = document.querySelector('.reader-toolbar')!, paragraph = document.querySelector('.text-block')!
      const field = document.querySelector('.book-search-input-row input')!
      const sidebar = document.querySelector('.book-search-panel')!, focused = document.activeElement!
      // The TXT interface has no links. Measure the real global link rule on the reading surface.
      const link = document.createElement('a')
      link.href = '#theme-contrast-check'
      link.textContent = '链接'
      link.style.position = 'absolute'
      link.style.visibility = 'hidden'
      paper.append(link)
      const colors = (style: CSSStyleDeclaration) => ({ foreground: style.color, background: style.backgroundColor })
      const styles = ['light', 'sepia', 'dark'].map((theme) => {
        root.dataset.theme = theme
        const paperBackground = getComputedStyle(paper).backgroundColor
        const text = getComputedStyle(paragraph).color
        const selection = getComputedStyle(paragraph, '::selection')
        const focus = getComputedStyle(focused)
        return {
          theme,
          paper: paperBackground,
          toolbar: getComputedStyle(toolbar).backgroundColor,
          text,
          field: getComputedStyle(field).backgroundColor,
          selection: selection.backgroundColor,
          focusVisible: focused.matches(':focus-visible') && focus.outlineStyle === 'solid' && parseFloat(focus.outlineWidth) > 0,
          contrast: {
            body: { foreground: text, background: paperBackground },
            link: { foreground: getComputedStyle(link).color, background: paperBackground },
            focus: { foreground: focus.outlineColor, background: getComputedStyle(sidebar).backgroundColor },
            selection: colors(selection),
            match: colors(getComputedStyle(paragraph, `::highlight(${other})`)),
            currentMatch: colors(getComputedStyle(paragraph, `::highlight(${current})`)),
          },
        }
      })
      link.remove()
      root.dataset.theme = 'sepia'
      return styles
    }, { other, current })
    for (const role of ['paper', 'toolbar', 'text', 'field', 'selection'] as const) {
      expect(new Set(readerPalettes.map((palette) => palette[role])).size).toBe(3)
    }
    const contrastEvidence = readerPalettes.map(({ theme, focusVisible, contrast }, index) => {
      expect.soft(focusVisible, `${theme} keyboard focus outline`).toBe(true)
      const pairs = { ...contrast, error: shelfPalettes[index]!.error }
      return { theme, pairs: Object.entries(pairs).map(([role, pair]) => {
        const minimum = role === 'focus' ? 3 : 4.5
        const ratio = contrastRatio(pair.foreground, pair.background)
        expect.soft(ratio, `${theme} ${role} contrast`).toBeGreaterThanOrEqual(minimum)
        return { role, ...pair, ratio: Number(ratio.toFixed(2)), minimum }
      }) }
    })
    await files.writeFile(info.outputPath('theme-contrast.json'), JSON.stringify(contrastEvidence, null, 2))
    const sepiaColors = await highlightColors(page)
    expect(sepiaColors.ordinary).not.toBe('rgb(242, 221, 180)')
    expect(sepiaColors.selected).not.toBe('rgb(129, 70, 43)')
    expect(sepiaColors.ordinary).not.toBe(sepiaColors.selected)
    await expect.poll(async () => {
      const [active, match] = await pixels(page, [first, later], {
        ordinary: rgb(sepiaColors.ordinary), selected: rgb(sepiaColors.selected),
      })
      return [active!.selected > 5, match!.ordinary > 5]
    }).toEqual([true, true])
    await page.screenshot({ path: info.outputPath('search-highlight-sepia.png') })
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light' })
    await page.screenshot({ path: info.outputPath('search-highlight-overlap-wide.png') })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
    await expect.poll(async () => (await pixels(page, [first]))[0]!.selected).toBeGreaterThan(5)
    await page.screenshot({ path: info.outputPath('search-highlight-overlap-narrow.png') })

    // The edit clears both colors before the replacement query settles.
    await input.fill('')
    await expect.poll(async () => (await inspectRanges(page)).ordinary.length).toBe(0)
    const cleared = (await pixels(page, [first]))[0]!
    expect(cleared.area).toBeGreaterThan(10)
    expect(cleared).toMatchObject({ ordinary: 0, selected: 0 })
    await input.fill('书'); await input.press('Enter')
    await expect(status).toContainText('共 200 处匹配')
    await expect.poll(async () => (await inspectRanges(page)).ordinary.map((range) => range.text.length)).toEqual([200])
    expect(await savedOffset(page)).toBe(intro.length)

    await input.fill('Z🚀q'); await input.press('Enter')
    await expect(status).toContainText('共 1 处匹配')
    expect((await inspectRanges(page)).ordinary).toHaveLength(0)
    await next.press('Enter')
    await expect(status).toContainText('当前第 1 处')
    const expectedOffset = text.indexOf(boundaryMatch)
    await expect.poll(() => savedOffset(page)).toBe(expectedOffset)
    const nextBlock = { paragraphStart: '🚀Q边界之后。', offset: 0, units: 3 }
    const previousBlock = { paragraphStart: '侧'.repeat(12), offset: 1498, units: 1 }
    await expect.poll(() => page.getByTestId('reader-scroll').evaluate((reader, targets) => {
      const blocks = Array.from(reader.querySelectorAll('.text-block'))
      const rows = targets.map((start) => blocks.find((block) => block.textContent!.startsWith(start)))
      const [first, next] = rows
      if (!first || !next) return null
      return {
        padding: [first, next].map((row) => getComputedStyle(row).paddingBlockEnd),
        gap: Math.abs(next.getBoundingClientRect().top - first.getBoundingClientRect().bottom),
      }
    }, [previousBlock.paragraphStart, nextBlock.paragraphStart])).toMatchObject({
      padding: ['0px', '20px'], gap: expect.closeTo(0, 0),
    })
    await expect.poll(async () => (await inspectRanges(page)).selected.map((range) => range.text).join('')).toBe(boundaryMatch)
    await expect.poll(async () => (await pixels(page, [previousBlock, nextBlock])).map((point) => point.selected > 5)).toEqual([true, true])
    await page.screenshot({ path: info.outputPath('search-highlight-cross-block.png') })
    await page.getByRole('button', { name: '增大字号' }).click()
    await expect(page.getByText('22', { exact: true })).toBeVisible()
    try {
      await expect.poll(async () => (await pixels(page, [nextBlock]))[0]!.selected).toBeGreaterThan(5)
    } catch (error) {
      await page.screenshot({ path: info.outputPath('font-change-failure.png'), scale: 'css' })
      await files.writeFile(info.outputPath('font-change-failure.json'), JSON.stringify({
        actual: await pixels(page, [previousBlock, nextBlock]), ranges: await inspectRanges(page),
        geometry: await page.getByTestId('reader-scroll').evaluate((node) => ({
          top: node.scrollTop, height: node.scrollHeight, viewport: node.getBoundingClientRect().toJSON(),
          paragraphs: Array.from(node.querySelectorAll('.text-block'), (p) => ({index: p.getAttribute('data-index'),
            rect: p.getBoundingClientRect().toJSON(), head: p.textContent?.slice(0, 15) })),
        })),
      }, null, 2))
      throw error
    }
    expect(await savedOffset(page)).toBe(expectedOffset)

    // The persisted locator and the glyph at the top of the viewport must agree after reflow.
    await expect.poll(() => page.getByTestId('reader-scroll').evaluate((reader, target) => {
      const paragraph = [...reader.querySelectorAll('.text-block')].find((item) => item.textContent.startsWith(target.paragraphStart))
      const text = paragraph?.firstChild
      if (!text) return Infinity
      const range = document.createRange()
      range.setStart(text, target.offset)
      range.setEnd(text, target.offset + target.units)
      return Math.abs(range.getBoundingClientRect().top - reader.getBoundingClientRect().top)
    }, previousBlock)).toBeLessThan(2)
    await page.emulateMedia({ colorScheme: 'dark', forcedColors: 'none' })
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    const darkColors = await highlightColors(page)
    expect(darkColors.ordinary).not.toBe('rgb(242, 221, 180)')
    expect(darkColors.selected).not.toBe('rgb(129, 70, 43)')
    expect(darkColors.ordinary).not.toBe(darkColors.selected)
    await expect.poll(async () => (await pixels(page, [nextBlock], {
      ordinary: rgb(darkColors.ordinary), selected: rgb(darkColors.selected),
    }))[0]!.selected).toBeGreaterThan(5)
    await page.screenshot({ path: info.outputPath('search-highlight-dark.png') })
    await page.emulateMedia({ forcedColors: 'active' })
    const accessibleColors = await highlightColors(page)
    expect(accessibleColors.decoration).toContain('underline')
    expect(accessibleColors.selected).not.toBe(accessibleColors.ordinary)
    expect(accessibleColors.foreground).not.toBe(accessibleColors.selected)
    await expect.poll(async () => (await pixels(page, [nextBlock], {
      ordinary: rgb(accessibleColors.ordinary), selected: rgb(accessibleColors.selected),
    }))[0]!.selected).toBeGreaterThan(5)
    await page.screenshot({ path: info.outputPath('search-highlight-system-colors.png') })
    await page.emulateMedia({ colorScheme: 'light', forcedColors: 'none' })
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')

    await next.press('Escape')
    await expect(page.getByTestId('reader-scroll')).toBeFocused()
    await expect.poll(() => inspectRanges(page)).toMatchObject({ ordinary: [], selected: [], foreign: true, textNodesIntact: true })
    await expect.poll(async () => (await pixels(page, [nextBlock]))[0]).toMatchObject({ ordinary: 0, selected: 0 })
    expect((await pixels(page, [nextBlock]))[0]!.area).toBeGreaterThan(10)
    expect(await savedOffset(page)).toBe(expectedOffset)

    // Reopen at the distant anchor, then bring other matches into view by scrolling.
    await trigger.press('Enter')
    await input.fill('aa'); await input.press('Enter')
    await expect(status).toContainText(`共 ${count * 3} 处匹配`)
    expect((await inspectRanges(page)).ordinary).toHaveLength(0)
    const reader = page.getByTestId('reader-scroll')
    await reader.hover()
    for (let stroke = 0; stroke < 5; stroke++) {
      const metrics = await reader.evaluate((element) => ({ top: element.scrollTop, height: element.scrollHeight }))
      if (metrics.top === 0) break
      await page.mouse.wheel(0, -Math.max(1000, metrics.height))
      await reader.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    }
    await expect.poll(() => reader.evaluate((element) => element.scrollTop)).toBe(0)
    await expect.poll(async () => (await pixels(page, [first]))[0]!.ordinary).toBeGreaterThan(5)
    const rescanned = await inspectRanges(page)
    expect(rescanned.selected).toEqual([])
    expect(rescanned.ordinary.every((range) => range.connected && range.parent === '0')).toBe(true)
    // Separate dense hits cannot collapse into one range; only actual visible lines paint.
    await input.fill('m'); await input.press('Enter')
    await expect(status).toContainText('共 750 处匹配')
    await next.press('Enter')
    await expect(status).toContainText('当前第 1 处')
    await expect.poll(async () => (await inspectRanges(page)).ordinary.length).toBeGreaterThan(20)
    const separated = await inspectRanges(page)
    expect(separated.ordinary.length).toBeLessThan(749)
    expect(separated.ordinary.every((range) => range.text === 'm' && range.connected)).toBe(true)
    expect(separated.selected).toMatchObject([{ text: 'm', connected: true }])
    expect(separated.textNodesIntact).toBe(true)
    await page.screenshot({ path: info.outputPath('search-highlight-separated-dense.png') })
    expect(await files.readFile(cache)).toEqual(cacheBefore)
    for (const filename of [source, path.join(data, 'books', book.id, 'content.txt'), path.join(data, 'books', book.id, 'source.bin')]) {
      expect(await files.readFile(filename, 'utf8')).toBe(text)
    }
    await files.writeFile(info.outputPath('search-highlight-pixels.json'), JSON.stringify({ beyondFirst20: highlighted[1],
      overlappingCurrent: highlighted[0], cleared, boundary: boundaryMatch, expectedOffset,
      separatedVisible: separated.ordinary.length }, null, 2))
  } finally { await app.close() }
})
