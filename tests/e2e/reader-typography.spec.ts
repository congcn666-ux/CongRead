import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DEFAULT_READER_SETTINGS } from '../../src/shared/models'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const title = '排版预览样书'
const selections = {
  fontFamily: 'Arial', fontSize: 24, lineHeight: 2.2, paragraphSpacing: 0.75, contentWidth: 620, textAlign: 'justify',
} as const

async function setSize(app: ElectronApplication, width: number, height: number) {
  await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setSize(w, h),
    [width, height] as const)
}

test('长段中手动滚动后，预览、撤销、调整窗口和续读保留同一行原文', async ({}, info) => {
  const source = info.outputPath(title + '.txt')
  await mkdir(path.dirname(source), { recursive: true })
  await writeFile(source, '夜航🚀沿岸的灯光逐渐远去，海面映着月光。'.repeat(800))
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: {
    ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: info.outputPath('profile'),
    CONGREAD_E2E_IMPORT_PATH: source,
  } })
  try {
    const page = await app.firstWindow()
    await setSize(app, 1080, 800)
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    const open = page.getByRole('button', { name: `打开《${title}》` })
    await open.press('Enter')
    const row = page.locator('.text-block[data-index="0"]')
    await expect(row).toBeVisible()
    const offset = await row.evaluate(async (p) => {
      const scroll = p.closest('.reader-scroll')!
      const range = document.createRange()
      const top = (index: number) => {
        range.setStart(p.firstChild!, index)
        range.setEnd(p.firstChild!, index + 1)
        return range.getBoundingClientRect().top
      }
      await new Promise(requestAnimationFrame)
      await new Promise(requestAnimationFrame)
      const y = top(800)
      let start = 800
      while (start > 0 && Math.abs(top(start - 1) - y) < 4) start--
      scroll.scrollTop += top(start) - scroll.getBoundingClientRect().top
      return start
    })
    expect(offset).toBeGreaterThan(700)
    const anchored = () => expect.poll(() => row.evaluate((p, index) => {
      // Virtualization can replace the row between locator resolution and evaluation.
      const viewport = p.closest('.reader-scroll')
      if (!viewport || !p.isConnected) return Number.MAX_SAFE_INTEGER
      const range = document.createRange()
      range.setStart(p.firstChild!, index)
      range.setEnd(p.firstChild!, index + 1)
      return Math.abs(range.getBoundingClientRect().top - viewport.getBoundingClientRect().top)
    }, offset)).toBeLessThan(3)
    const saved = () => expect.poll(() => page.evaluate(async () => {
      const books = await window.congRead.listBooks()
      return books.ok && books.value[0].progress.anchorOffset
    })).toBe(offset)
    await saved()
    await page.getByRole('button', { name: '排版', exact: true }).press('Enter')
    await anchored()
    await page.getByRole('radio', { name: '左右分页' }).press('Enter')
    await expect(page.getByRole('button', { name: '下一页', exact: true })).toBeEnabled()
    const pageContainsAnchor = () => expect.poll(() => row.evaluate(async (p, index) => {
      for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame)
      const scroll = p.closest<HTMLElement>('.reader-scroll')
      if (!scroll || !p.isConnected) return false
      const range = document.createRange()
      range.setStart(p.firstChild!, index)
      range.setEnd(p.firstChild!, index + 1)
      const rect = range.getBoundingClientRect()
      const viewport = scroll.getBoundingClientRect()
      const clip = parseFloat(scroll.style.getPropertyValue('--paged-bottom-clip')) || 0
      return rect.top >= viewport.top - 1 && rect.bottom <= viewport.bottom - clip + 1
    }, offset)).toBe(true)
    await pageContainsAnchor()
    const pagedSize = page.getByRole('spinbutton', { name: '字号' })
    await pagedSize.fill('28')
    await expect(row).toHaveCSS('font-size', '28px')
    await pageContainsAnchor()
    for (const [w, h] of [[920, 720], [810, 630], [940, 600], [940, 780]] as const) await setSize(app, w, h)
    await pageContainsAnchor()
    await pagedSize.fill('20')
    await setSize(app, 1080, 800)
    await expect(row).toHaveCSS('font-size', '20px')
    await pageContainsAnchor()
    await page.getByRole('radio', { name: '纵向滚动' }).press('Enter')
    await expect(page.getByTestId('reader-page-footer')).toHaveCount(0)
    await anchored()
    await saved()
    const size = page.getByRole('spinbutton', { name: '字号' })
    await size.fill('32')
    await expect(row).toHaveCSS('font-size', '32px')
    await anchored()
    await size.press('Escape')
    await expect(row).toHaveCSS('font-size', '20px')
    await anchored()
    await setSize(app, 760, 560)
    await expect.poll(() => row.evaluate(p => p.clientWidth)).toBeLessThan(740)
    await anchored()
    await page.getByRole('button', { name: '书架', exact: true }).press('Enter')
    await expect(open).toBeVisible()
    await saved()
    await open.press('Enter')
    await anchored()
  } finally { await app.close() }
})

test('英文超长段深处的精确位置在六项预览、宽窄窗切换及保存后保持', async ({}, info) => {
  const source = info.outputPath(title + '.txt')
  const sentence = 'The yellow light moved slowly along the shore and faded into the distance. '
  const marker = 'Northern lighthouse'
  const text = sentence.repeat(1030) + marker + ' stood on the hill. ' + sentence.repeat(500)
  const anchorOffset = text.indexOf(marker)
  await mkdir(path.dirname(source), { recursive: true })
  await writeFile(source, text)
  const launch = () => electron.launch({ executablePath, args: packaged ? [] : [root], env: {
    ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: info.outputPath('profile'),
    CONGREAD_E2E_IMPORT_PATH: source,
  } })
  let app = await launch()
  try {
    let page = await app.firstWindow()
    await setSize(app, 1280, 800)
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    const open = page.getByRole('button', { name: `打开《${title}》` })
    await expect(open).toBeVisible()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error('读取英文样书失败')
    expect(await page.evaluate(input => window.congRead.updateProgress(input),
      { bookId: books.value[0].id, anchorOffset })).toMatchObject({ ok: true })
    await open.press('Enter')
    let row = page.locator('.text-block').filter({ hasText: marker })
    // Locate and measure in one renderer turn. Reflow can replace a virtual row
    // between Playwright resolving its locator and evaluating the callback.
    let reader = page.getByTestId('reader-scroll')
    const anchored = () => expect.poll(() => reader.evaluate((scroll, word) => {
      const p = Array.from(scroll.querySelectorAll('.text-block')).find(el => el.textContent?.includes(word))
      if (!p) return Infinity
      const range = document.createRange()
      const index = p.textContent!.indexOf(word)
      range.setStart(p.firstChild!, index)
      range.setEnd(p.firstChild!, index + 1)
      return Math.abs(range.getBoundingClientRect().top - scroll.getBoundingClientRect().top)
    }, marker)).toBeLessThan(3)
    await anchored()
    await page.screenshot({ path: path.join(root, 'out/q22-01/original.png') })
    await page.getByRole('button', { name: '排版', exact: true }).press('Enter')
    await page.getByRole('textbox', { name: '字体' }).fill('Arial')
    await anchored()
    for (const [name, value] of [['字号', '27'], ['行高', '2.4'], ['段距', '2'], ['正文宽度', '560']]) {
      await page.getByRole('spinbutton', { name }).fill(value)
      await anchored()
    }
    await page.getByRole('combobox', { name: '对齐方式' }).selectOption('justify')
    await expect(row).toHaveCSS('text-align', 'justify')
    await anchored()
    await setSize(app, 760, 560)
    await expect.poll(() => row.evaluate(p => p.clientWidth)).toBeLessThan(560)
    await anchored()
    await page.getByRole('button', { name: '保存', exact: true }).press('Enter')
    await expect(row).toHaveCSS('width', '560px')
    await anchored()
    await setSize(app, 1280, 800)
    await page.getByRole('button', { name: '书架', exact: true }).press('Enter')
    await expect(open).toBeVisible()
    expect(await page.evaluate(() => window.congRead.listBooks()))
      .toMatchObject({ ok: true, value: [{ progress: { anchorOffset } }] })
    await app.close()
    app = await launch()
    page = await app.firstWindow()
    await setSize(app, 1280, 800)
    await page.getByRole('button', { name: `打开《${title}》` }).press('Enter')
    reader = page.getByTestId('reader-scroll')
    row = page.locator('.text-block').filter({ hasText: marker })
    await anchored()
    await expect(reader.locator('article')).toHaveCSS('font-size', '27px')
    await expect(reader.locator('article')).toHaveCSS('width', '560px')
    await page.screenshot({ path: path.join(root, 'out/q22-01/restarted.png') })
    await page.screenshot({ path: path.join(root, 'out/q19-03/before.png') })
    await reader.press('PageDown')
    await expect(row).toBeVisible()
    await reader.press('PageUp')
    await expect.poll(() => row.evaluate((block, word) => {
      const text = block.firstChild!
      const start = text.textContent!.indexOf(word)
      const range = document.createRange()
      range.setStart(text, start)
      range.setEnd(text, start + word.length)
      const box = range.getBoundingClientRect()
      const view = block.closest('.reader-scroll')!.getBoundingClientRect()
      if (box.bottom <= view.top || box.top >= view.bottom) return ''
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      return selection.toString()
    }, marker)).toBe(marker)
    await page.screenshot({ path: path.join(root, 'out/q19-03/selected.png') })
  } finally { await app.close() }
})

test('排版面板支持键盘、即时预览、宽窄窗保存及重启恢复', async ({}, info) => {
  const data = info.outputPath('user-data')
  const source = info.outputPath(title + '.txt')
  await mkdir(path.dirname(source), { recursive: true })
  await writeFile(source, Array.from({ length: 22 }, (_, index) =>
    `第${index + 1}段　微光沿着纸页移向窗边，远处的火车经过城市。 The light crossed the page as the train rolled past the city.\n`)
    .join('\n'), 'utf8')
  const launch = () => electron.launch({ executablePath, args: packaged ? [] : [root], env: {
    ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: source,
  } })

  const first = await launch()
  try {
    expect(await first.evaluate(({ app }) => ({
      packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar'),
    }))).toEqual({ packaged, asar: packaged })
    const page = await first.firstWindow()
    await setSize(first, 1180, 800)
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    await page.getByRole('button', { name: `打开《${title}》` }).press('Enter')
    await page.getByRole('button', { name: '主题', exact: true }).press('Enter')
    const theme = page.getByRole('dialog', { name: '阅读主题' })
    await theme.getByRole('radio', { name: '护眼' }).click()
    await expect.poll(() => page.evaluate(() => window.congRead.getSettings()))
      .toEqual({ ok: true, value: { ...DEFAULT_READER_SETTINGS, themeMode: 'sepia' } })
    await theme.getByRole('button', { name: '关闭', exact: true }).press('Enter')
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'sepia')

    const trigger = page.getByRole('button', { name: '排版', exact: true })
    await trigger.press('Enter')
    const panel = page.getByRole('region', { name: '正文排版' })
    const font = panel.getByRole('textbox', { name: '字体' })
    await expect(font).toBeFocused()
    await font.fill(selections.fontFamily)
    await page.keyboard.press('Tab')
    const size = panel.getByRole('spinbutton', { name: '字号' })
    await expect(size).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await expect(size).toHaveValue('21')
    await size.fill('999')
    await expect(size).toHaveAttribute('aria-invalid', 'true')
    await page.keyboard.press('Enter')
    await expect(size).toBeFocused()
    await size.fill(String(selections.fontSize))
    await expect(size).not.toHaveAttribute('aria-invalid', 'true')
    await panel.getByRole('spinbutton', { name: '行高' }).fill(String(selections.lineHeight))
    await panel.getByRole('spinbutton', { name: '段距' }).fill(String(selections.paragraphSpacing))
    await panel.getByRole('spinbutton', { name: '正文宽度' }).fill(String(selections.contentWidth))
    await panel.getByRole('combobox', { name: '对齐方式' }).selectOption('justify')

    const article = page.locator('.reader-content')
    const paragraph = article.locator('[data-paragraph-end]').first()
    await expect(paragraph).toHaveCSS('font-family', /^"?Arial"?, Georgia, /)
    await expect(paragraph).toHaveCSS('font-size', '24px')
    await expect(paragraph).toHaveCSS('line-height', '52.8px')
    await expect(paragraph).toHaveCSS('padding-block-end', '18px')
    await expect(paragraph).toHaveCSS('text-align', 'justify')
    await expect(article).toHaveCSS('width', '620px')
    expect(await page.evaluate(() => window.congRead.getSettings()))
      .toEqual({ ok: true, value: { ...DEFAULT_READER_SETTINGS, themeMode: 'sepia' } })
    await page.screenshot({ path: info.outputPath('typography-panel-wide.png') })

    await setSize(first, 760, 560)
    await expect(page.getByRole('region', { name: '后台任务' })).toBeVisible()
    await expect.poll(() => panel.evaluate((side) => {
      const scroll = document.querySelector('.reader-scroll')!
      const title = document.querySelector('.reader-toolbar h1')!
      const content = scroll.querySelector('.reader-content')!
      const sideBox = side.getBoundingClientRect()
      const actions = Array.from(side.querySelectorAll('.typography-actions button'))
      return {
        adjacent: Math.abs(sideBox.right - scroll.getBoundingClientRect().left) < 1,
        readableWidth: content.getBoundingClientRect().width >= 320,
        titleVisible: title.getBoundingClientRect().width > 40,
        actionsVisible: actions.length === 2 && actions.every((button) => {
          const box = button.getBoundingClientRect()
          return box.top >= sideBox.top && box.bottom <= sideBox.bottom &&
            button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
        }),
      }
    })).toEqual({ adjacent: true, readableWidth: true, titleVisible: true, actionsVisible: true })
    await page.screenshot({ path: info.outputPath('typography-panel-narrow.png') })

    await panel.getByRole('spinbutton', { name: '正文宽度' }).focus()
    await page.keyboard.press('Tab')
    const alignment = panel.getByRole('combobox', { name: '对齐方式' })
    await expect(alignment).toBeFocused()
    await expect.poll(() => alignment.evaluate((field) => {
      const box = field.getBoundingClientRect()
      return field.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    })).toBe(true)
    await page.keyboard.press('Tab')
    await expect(panel.getByRole('button', { name: '恢复默认' })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(panel.getByRole('button', { name: '保存', exact: true })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(panel).not.toBeVisible()
    await expect(trigger).toBeFocused()
    await expect.poll(() => page.evaluate(() => window.congRead.getSettings()))
      .toEqual({ ok: true, value: { ...DEFAULT_READER_SETTINGS, ...selections, themeMode: 'sepia', readingMode: 'scroll' } })

    await trigger.press('Enter')
    await expect(font).toHaveValue('Arial')
    await font.press('Escape')
    await expect(panel).not.toBeVisible()
    await expect(trigger).toBeFocused()
  } finally { await first.close() }

  const reopened = await launch()
  try {
    const page = await reopened.firstWindow()
    await page.getByRole('button', { name: `打开《${title}》` }).press('Enter')
    await expect(page.locator('.reader-content')).toHaveCSS('font-size', '24px')
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'sepia')
    expect(await page.evaluate(() => window.congRead.getSettings()))
      .toEqual({ ok: true, value: { ...DEFAULT_READER_SETTINGS, ...selections, themeMode: 'sepia', readingMode: 'scroll' } })
    await page.getByRole('button', { name: '排版', exact: true }).press('Enter')
    const panel = page.getByRole('region', { name: '正文排版' })
    await panel.getByRole('button', { name: '恢复默认' }).press('Enter')
    await expect(page.locator('.reader-content')).toHaveCSS('font-size', '20px')
    await panel.getByRole('button', { name: '保存', exact: true }).press('Enter')
    await expect.poll(() => page.evaluate(() => window.congRead.getSettings()))
      .toEqual({ ok: true, value: { ...DEFAULT_READER_SETTINGS, themeMode: 'sepia' } })
  } finally { await reopened.close() }
})

test('Q14 中文标点、引号和长英文混排保留原文', async ({}, info) => {
  const paragraphs = [
    '　　“海风停了吗？”她翻开《航海日志》，指着第 12.5 页说：“看这里（修订版）。”',
    '他写道：“潮水退去……然后呢？”——灯塔在 20:35 亮起，能见度约为 3.14 km。',
    '记录编号 CongRead' + 'Navigation'.repeat(10) + '2026，下一站是北岸。',
  ]
  const source = info.outputPath(title + '.txt')
  await mkdir(path.dirname(source), { recursive: true })
  await writeFile(source, paragraphs.join('\n\n'))
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: {
    ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: info.outputPath('profile'),
    CONGREAD_E2E_IMPORT_PATH: source,
  } })
  try {
    const page = await app.firstWindow()
    await setSize(app, 1180, 900)
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    await page.getByRole('button', { name: `打开《${title}》` }).press('Enter')
    const reader = page.getByTestId('reader-scroll')
    const blocks = reader.locator('.text-block')
    for (const width of [1180, 760]) {
      await setSize(app, width, 900)
      await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(width)
      await expect(blocks).toHaveCount(5)
      expect((await blocks.allTextContents()).join('')).toBe(paragraphs.join('\n\n'))
      expect(await reader.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
      const lines = await blocks.evaluateAll(nodes => nodes.flatMap(block => {
        const node = block.firstChild!
        const range = document.createRange()
        const rows = new Map<number, string>()
        for (let i = 0; i < node.textContent!.length; i++) {
          range.setStart(node, i)
          range.setEnd(node, i + 1)
          const y = range.getBoundingClientRect().top
          rows.set(y, (rows.get(y) ?? '') + node.textContent![i])
        }
        return [...rows.values()].map(line => line.trim()).filter(Boolean)
      }))
      for (const line of lines) {
        expect(line).not.toMatch(/^[，。？！：；、）》”]|[（《“]$/)
      }
      if (width === 760) {
        const session = await page.context().newCDPSession(page)
        await session.send('DOM.enable')
        await session.send('CSS.enable')
        const { root: documentNode } = await session.send('DOM.getDocument')
        const { nodeId } = await session.send('DOM.querySelector', { nodeId: documentNode.nodeId, selector: '.text-block' })
        const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId })
        await session.detach()
        await writeFile(path.join(root, 'out/q14-01/fonts.json'), JSON.stringify({ fonts, lines }, null, 2))
        expect(fonts.filter(font => font.glyphCount > 0).length).toBeGreaterThan(1)
      }
      const spacing = await blocks.evaluateAll(nodes => nodes.map(block => {
        const style = getComputedStyle(block)
        const em = parseFloat(style.fontSize)
        const range = document.createRange()
        const node = block.firstChild!
        const offset = node.textContent!.search(/\S/)
        if (offset < 0) return { indent: 0, gap: parseFloat(style.paddingBottom) / em }
        range.setStart(node, offset)
        range.setEnd(node, offset + 1)
        const indent = (range.getBoundingClientRect().left - block.getBoundingClientRect().left) / em
        return { indent, gap: parseFloat(style.paddingBottom) / em }
      }))
      expect(spacing[0].indent).toBeCloseTo(2, 1)
      expect(spacing[2].indent).toBe(0)
      expect(spacing.map(row => row.gap)).toEqual([1, 0, 1, 0, 0])
      // Capture Chromium's copy selection without changing the user's clipboard.
      const copied = await blocks.first().evaluate((block, width) => {
        const node = block.firstChild!
        const selection = window.getSelection()!
        if (width === 1180) {
          const range = document.createRange()
          range.setStart(node, 2)
          range.setEnd(node, node.textContent!.length - 1)
          selection.removeAllRanges()
          selection.addRange(range)
        }
        let text = ''
        const capture = (event: ClipboardEvent) => {
          event.preventDefault()
          text = selection.toString()
        }
        document.addEventListener('copy', capture, { once: true })
        document.execCommand('copy')
        document.removeEventListener('copy', capture)
        const result = { text, start: selection.anchorOffset, end: selection.focusOffset }
        if (width === 760) selection.removeAllRanges()
        return result
      }, width)
      expect(copied).toEqual({ text: paragraphs[0].slice(2), start: 2, end: paragraphs[0].length })
      await page.screenshot({ path: path.join(root, 'out/q14-01', width + '.png') })
    }
  } finally {
    await app.close()
  }
})
