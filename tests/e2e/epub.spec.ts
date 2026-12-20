import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { epubEntries, epubFixture, type EpubCase } from '../fixtures/epub'
import { fixtureZip } from '../fixtures/epub/zip'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged
  ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe')
  : (require('electron') as string)

async function launchApp(profile: string, importPath = ''): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    executablePath,
    args: packaged ? [] : [root],
    env: {
      ...process.env,
      CONGREAD_E2E_MODE: '1',
      CONGREAD_E2E_USER_DATA: profile,
      CONGREAD_E2E_IMPORT_PATH: importPath,
    },
  })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  return { app, page }
}

for (const format of ['txt', 'epub'] as const) {
  test(`分页边界 ${format} 长段缩放后连续往返不漏行${format === 'epub' ? '，图片完整显示' : ''}`, async ({}, info) => {
    const text = '潮声穿过薄雾，远方的灯塔照亮回家的路。'.repeat(260)
    const source = info.outputPath('分页样书.' + format)
    await mkdir(path.dirname(source), { recursive: true })
    await writeFile(source, format === 'txt' ? text : fixtureZip(epubEntries('epub3').map(([name, data]) => {
      if (name === 'OPS/text/a.xhtml') return [name, String(data).replace('潮水在石阶上写了一行字。', text)] as const
      if (name === 'OPS/book.css') return [name, data + ' img { width: 350px; height: 920px; }'] as const
      return [name, data] as const
    })))
    const { app, page } = await launchApp(info.outputPath('profile'), source)
    try {
      await page.getByRole('button', { name: '选择电子书' }).press('Enter')
      await page.getByRole('button', { name: format === 'txt' ? '打开《分页样书》' : '打开《潮声手记》' }).press('Enter')
      await page.getByRole('button', { name: '排版', exact: true }).press('Enter')
      await page.getByRole('radio', { name: '左右分页' }).press('Enter')
      await expect(page.getByRole('radio', { name: '左右分页' })).toBeEnabled()
      await page.getByRole('radio', { name: '左右分页' }).press('Escape')
      const scroll = page.getByTestId('reader-scroll')
      const next = page.getByRole('button', { name: '下一页', exact: true })
      const prev = page.getByRole('button', { name: '上一页', exact: true })
      await expect(next).toBeEnabled()
      // Post-import chapter analysis and search indexing resize the bottom task panel;
      // let them finish before recording fixed-viewport page boundaries.
      const bookId = await page.locator('article[data-book-id]').getAttribute('data-book-id')
      expect(bookId).toBeTruthy()
      if (format === 'txt') await expect.poll(() => page.evaluate(id =>
        window.congRead.chapters.status({ schemaVersion: 1, bookId: id }), bookId!), { timeout: 20_000 })
        .toMatchObject({ ok: true, value: { facts: { state: 'ready' } } })
      await expect.poll(() => page.evaluate(id =>
        window.congRead.search.status({ schemaVersion: 1, bookId: id }), bookId!), { timeout: 20_000 })
        .toMatchObject({ ok: true, value: { state: 'ready' } })
      await expect(page.getByRole('region', { name: '后台任务' }).getByText(/项进行中/)).toHaveCount(0)
      // Stay inside the 1024x768 CI screen so the OS never clamps the window after pagination.
      for (const [w, h] of [[850, 640], [1000, 740], [900, 650]] as const) {
        await app.evaluate(({ BrowserWindow }, [width, height]) => BrowserWindow.getAllWindows()[0]!.setSize(width, height),
          [w, h] as const)
      }
      await expect.poll(() => scroll.evaluate(async el => {
        await document.fonts.ready
        const height = el.clientHeight
        for (let i = 0; i < 8; i++) {
          await new Promise(requestAnimationFrame)
          if (height !== el.clientHeight || height !== parseFloat(el.style.getPropertyValue('--paged-viewport-height'))) return false
        }
        return true
      })).toBe(true)
      await expect(prev).toBeDisabled()
      await expect(next).toBeEnabled()
      const starts: number[] = []
      const lines: number[] = []
      let images = 0
      const total = Number((await page.getByTestId('reader-page-footer').innerText()).match(/\/ (\d+) 页/)?.[1])
      expect(total).toBeGreaterThan(3)
      expect(total).toBeLessThan(60)
      for (let i = 1; i <= total; i++) {
        await expect(page.getByTestId('reader-page-footer')).toContainText(`第 ${i} / ${total} 页`)
        const result = await scroll.evaluate(el => {
          const top = el.getBoundingClientRect().top
          const bottom = top + el.clientHeight - parseFloat(el.style.getPropertyValue('--paged-bottom-clip'))
          const rects = Array.from(el.querySelectorAll('.text-block,.congread-epub-content p')).flatMap(p => {
            const range = document.createRange()
            range.selectNodeContents(p)
            return Array.from(range.getClientRects()).filter(r => r.width > 1)
          })
          const images = Array.from(el.querySelectorAll('img'), img => img.getBoundingClientRect())
          const inside = (r: DOMRect) => r.top >= top - 1 && r.bottom <= bottom + 1
          return {
            top: el.scrollTop, lines: rects.flatMap((r, index) => inside(r) ? [index] : []), count: rects.length,
            images: images.filter(r => inside(r) && r.height > 100).length,
            cut: [...rects, ...images].filter(r => r.bottom > top + 1 && r.top < bottom - 1 && !inside(r)).length,
          }
        })
        expect(result.cut, JSON.stringify(result)).toBe(0)
        expect(result.top).toBeGreaterThan(starts.at(-1) ?? -1)
        starts.push(result.top)
        lines.push(...result.lines)
        images += result.images
        if (result.images) await expect.poll(() => scroll.locator('img').evaluate((img: HTMLImageElement) =>
          img.complete && img.naturalWidth === 1)).toBe(true)
        if (i < total) await scroll.press(i % 2 ? 'PageDown' : 'ArrowRight')
        else {
          expect(result.count).toBeGreaterThan(80)
          expect(lines).toEqual(Array.from({ length: result.count }, (_, index) => index))
        }
      }
      expect(images).toBe(format === 'epub' ? 1 : 0)
      await expect(next).toBeDisabled()
      await scroll.press('PageDown')
      for (let current = total; current > 0; current--) {
        await expect(page.getByTestId('reader-page-footer')).toContainText(`第 ${current} / ${total} 页`)
        await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBe(starts[current - 1])
        await scroll.press('PageUp')
      }
      await expect(prev).toBeDisabled()
      expect(await scroll.evaluate(el => el.scrollTop)).toBe(0)
    } finally { await app.close() }
  })
}

for (const format of ['txt', 'epub'] as const) {
  test(`分页定位 ${format} 目录、书签、搜索、批注、模式切换和冷重启显示同一段原文`, async ({}, info) => {
    const profile = info.outputPath('profile')
    const source = info.outputPath('定位样书.' + format)
    const target = '暮色里，灯塔先眨了眼'
    const filler = '浪花在防波堤外追逐，白帆渐渐远去。'.repeat(150)
    await mkdir(path.dirname(source), { recursive: true })
    await writeFile(source, format === 'txt'
      ? ['第一章 渡口', filler, '第二章 灯塔', target, filler, '第三章 归途', filler].join('\n\n')
      : fixtureZip(epubEntries('epub3').map(([name, data]) => {
        if (/text\/[ab]\.xhtml$/.test(name)) return [name, String(data).replace('</body>', '<p>' + filler + '</p></body>')] as const
        return [name, data] as const
      })))
    let { app, page } = await launchApp(profile, source)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const open = () => button(format === 'txt' ? '打开《定位样书》' : '打开《潮声手记》').press('Enter')
    const reader = () => page.getByTestId('reader-scroll')
    const visible = async (select = false) => reader().evaluate(async (el, { target, select }) => {
      for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame)
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const start = node.textContent?.indexOf(target) ?? -1
        if (start < 0) continue
        const range = document.createRange()
        range.setStart(node, start)
        range.setEnd(node, start + target.length)
        const rect = range.getBoundingClientRect()
        const top = el.getBoundingClientRect().top
        const clip = parseFloat(el.style.getPropertyValue('--paged-bottom-clip')) || 0
        if (select) document.getSelection()?.setBaseAndExtent(node, start, node, start + target.length)
        return rect.height > 0 && rect.top >= top - 1 && rect.bottom <= top + el.clientHeight - clip + 1
      }
      return false
    }, { target, select })
    const check = (step: string) => expect.poll(() => visible(), { message: step }).toBe(true)
    const away = async () => {
      // Annotation indexing can change the task panel height and trigger a reflow.
      await expect(page.getByRole('region', { name: '后台任务' }).getByText(/项进行中/)).toHaveCount(0)
      await expect.poll(() => reader().evaluate(async el => {
        const height = el.clientHeight
        for (let i = 0; i < 8; i++) {
          await new Promise(requestAnimationFrame)
          if (height !== el.clientHeight || height !== parseFloat(el.style.getPropertyValue('--paged-viewport-height'))) return false
        }
        return true
      })).toBe(true)
      await expect(page.getByRole('button', { name: '下一页', exact: true })).toBeEnabled()
      for (let i = 0; i < 2; i++) {
        const before = await reader().evaluate(el => el.scrollTop)
        await reader().press('PageDown')
        await expect.poll(() => reader().evaluate(el => el.scrollTop)).toBeGreaterThan(before)
      }
      await expect.poll(() => visible()).toBe(false)
    }
    const mode = async (name: string) => {
      await button('排版').press('Enter')
      const radio = page.getByRole('radio', { name })
      await radio.press('Enter')
      await expect(radio).toBeEnabled()
      await radio.press('Escape')
      await expect(page.getByTestId('reader-page-footer')).toHaveCount(name === '左右分页' ? 1 : 0)
    }
    try {
      await button('选择电子书').press('Enter')
      // Import can publish the book before the chapter and search snapshots are ready.
      await expect.poll(() => page.evaluate(async () => {
        const books = await window.congRead.listBooks()
        return books.ok && books.value.length
      })).toBe(1)
      const bookId = await page.evaluate(async () => {
        const books = await window.congRead.listBooks()
        if (!books.ok) throw new Error(books.error.message)
        return books.value[0].id
      })
      if (format === 'txt') await expect.poll(() => page.evaluate(id =>
        window.congRead.chapters.status({ schemaVersion: 1, bookId: id }), bookId))
        .toMatchObject({ ok: true, value: { facts: { state: 'ready' } } })
      await expect.poll(() => page.evaluate(id =>
        window.congRead.search.status({ schemaVersion: 1, bookId: id }), bookId), { timeout: 20_000 })
        .toMatchObject({ ok: true, value: { state: 'ready' } })
      await open()
      await mode('左右分页')
      await button('目录').press('Enter')
      const toc = format === 'txt' ? page.getByRole('navigation', { name: '书籍目录' }) : page.getByRole('region', { name: '目录' })
      if (format === 'epub') {
        const entries = toc.getByRole('list', { name: '章节目录' }).getByRole('button')
        await expect(entries).toHaveText(['渡口', '灯塔'])
        const levels = await entries.evaluateAll(items => items.map(item => parseFloat(getComputedStyle(item).paddingLeft)))
        expect(levels[1]).toBeGreaterThan(levels[0])
        await entries.first().press('Enter')
        await expect(reader().getByText('潮水在石阶上写了一行字。')).toBeInViewport()
        if (!await toc.isVisible()) await button('目录').press('Enter')
        await page.screenshot({ path: path.join(root, 'out/q20-01/parent.png') })
      }
      await toc.getByRole('button', { name: format === 'txt' ? '第二章 灯塔' : '灯塔', exact: true }).press('Enter')
      await check('目录')
      if (format === 'epub') await page.screenshot({ path: path.join(root, 'out/q20-01/child.png') })
      await button('添加书签').press('Enter')
      await reader().evaluate(el => el.focus({ preventScroll: true }))
      await check('添加书签后')
      expect(await visible(true)).toBe(true)
      await page.getByRole('group', { name: '选区批注' }).getByRole('button', { name: '高亮', exact: true }).press('Enter')
      await expect(page.getByRole('group', { name: '选区批注' })).toBeHidden()
      await away()
      await button('书签').press('Enter')
      await page.getByRole('button', { name: /^跳转到书签/ }).press('Enter')
      await check('书签')
      await away()
      await button('搜索').press('Enter')
      const search = page.getByRole('region', { name: '书内搜索' })
      await search.getByLabel('搜索正文').fill(target)
      await search.getByRole('button', { name: '查找', exact: true }).press('Enter')
      const hit = search.getByRole('button', { name: /第1处匹配/ })
      await hit.press('Enter')
      const status = search.getByRole('status', { name: '搜索状态' })
      await expect(status).toContainText(/当前第 1 处|搜索结果已更新/)
      if ((await status.innerText()).includes('搜索结果已更新')) await hit.press('Enter')
      await expect(status).toContainText('当前第 1 处')
      await check('搜索')
      await away()
      await button('批注').press('Enter')
      await button('跳回原文').press('Enter')
      await check('批注')
      await mode('纵向滚动')
      await check('切回滚动')
      await mode('左右分页')
      await check('再次分页')
      await button('书架').press('Enter')
      await expect(page.getByRole('heading', { name: '我的书架' })).toBeVisible()
      await app.close()
      ;({ app, page } = await launchApp(profile))
      await open()
      await expect(page.getByTestId('reader-page-footer')).toBeVisible()
      await check('冷重启')
      if (format === 'epub') {
        // Exercise side-panel width reflow (matching CI's 1024x768 screen) across mode switch.
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(1000, 700))
        await away()
        const paragraph = reader().locator('[data-spine-index="1"] p').last()
        const offset = await paragraph.evaluate(p => {
          const range = document.createRange()
          const top = p.closest('.reader-scroll')!.getBoundingClientRect().top
          const text = p.firstChild!
          // A scrollbar can change wrapping when leaving paged mode. Check the
          // exact first character, since even its neighbour may move down a line.
          for (let i = 0; i < text.textContent!.length; i++) {
            range.setStart(text, i)
            range.setEnd(text, i + 1)
            if (range.getBoundingClientRect().top >= top - 1) return i
          }
          return -1
        })
        expect(offset).toBeGreaterThan(100)
        const original = (await paragraph.innerText()).slice(offset, offset + 24)
        expect(original).toHaveLength(24)
        await page.screenshot({ path: path.join(root, 'out/q22-02/paged.png') })
        await mode('纵向滚动')
        await expect.poll(() => paragraph.evaluate((p, index) => {
          const range = document.createRange()
          range.setStart(p.firstChild!, index)
          range.setEnd(p.firstChild!, index + 1)
          return Math.abs(range.getBoundingClientRect().top - p.closest('.reader-scroll')!.getBoundingClientRect().top)
        }, offset)).toBeLessThan(3)
        expect((await paragraph.innerText()).slice(offset, offset + 24)).toBe(original)
        await expect(reader().locator('[data-spine-index="1"] h2')).toHaveText('灯塔')
        await page.screenshot({ path: path.join(root, 'out/q22-02/scroll.png') })
      }
    } finally { await app.close() }
  })
}

function customEpub(sample: EpubCase, title: string): Buffer {
  const entries = epubEntries(sample).map(([entryPath, content]) => {
    if (entryPath === 'OPS/book.opf' || entryPath === 'OPS/toc.ncx') {
      return [entryPath, String(content).replace('潮声手记', title)] as const
    }
    return [entryPath, content] as const
  })
  return fixtureZip(entries)
}

async function listDirSafe(target: string): Promise<string[]> {
  try {
    return await readdir(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return []
    throw error
  }
}

test('EPUB 2/3 与无封面样本端到端阅读、封面、目录、搜索、书签、批注与冷重启续读', async ({}, info) => {
  test.setTimeout(90_000)
  const profile = info.outputPath('profile')
  const booksDir = info.outputPath('books')
  await mkdir(profile, { recursive: true })
  await mkdir(booksDir, { recursive: true })

  const epub3Bytes = epubFixture('epub3')
  const epub2Bytes = customEpub('epub2', '潮声古卷')
  const noCoverBytes = customEpub('noCover', '无封潮声')

  const epub3Path = path.join(booksDir, 'coast-v3.epub')
  const epub2Path = path.join(booksDir, 'coast-v2.epub')
  const noCoverPath = path.join(booksDir, 'coast-nocover.epub')
  await Promise.all([
    writeFile(epub3Path, epub3Bytes),
    writeFile(epub2Path, epub2Bytes),
    writeFile(noCoverPath, noCoverBytes),
  ])

  let { app, page } = await launchApp(profile)
  let epub3Id = ''
  try {
    await app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog
    }, [epub3Path, epub2Path, noCoverPath])

    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByText('已导入 3 本，重复 0 本，失败 0 本，取消 0 本。')).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: '关闭结果' }).click()

    await expect(page.getByRole('heading', { name: '潮声手记' })).toBeVisible()
    await expect(page.getByRole('heading', { name: '潮声古卷' })).toBeVisible()
    await expect(page.getByRole('heading', { name: '无封潮声' })).toBeVisible()

    // 验证窗口保持后台不可聚焦（遵守 docs/test-window-behavior.md）
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isFocused())).toBe(false)

    // 校验原文件完全不被修改
    expect((await readFile(epub3Path)).equals(epub3Bytes)).toBe(true)
    expect((await readFile(epub2Path)).equals(epub2Bytes)).toBe(true)
    expect((await readFile(noCoverPath)).equals(noCoverBytes)).toBe(true)

    // 校验元数据与内嵌封面（epub3/epub2 提取封面，noCover 无封面）
    const shelf = await page.evaluate(() => window.congRead.library.shelfPage({ cursor: null, pageSize: 20 }))
    if (!shelf.ok) throw new Error(shelf.error.message)
    const byTitle = new Map(shelf.value.items.map(item => [item.title, item]))
    expect(byTitle.get('潮声手记')?.author).toBe('岑舟')
    expect(byTitle.get('潮声手记')?.coverAssetId).toBeTruthy()
    expect(byTitle.get('潮声古卷')?.coverAssetId).toBeTruthy()
    expect(byTitle.get('无封潮声')?.coverAssetId).toBeUndefined()
    epub3Id = byTitle.get('潮声手记')!.id

    // 等待全部 EPUB 搜索索引完成
    await expect.poll(async () => {
      const statuses = await page.evaluate(async (ids) => {
        const list = []
        for (const id of ids) list.push(await window.congRead.search.status({ schemaVersion: 1, bookId: id }))
        return list
      }, [...byTitle.values()].map(item => item.id))
      return statuses.every(res => res.ok && res.value.state === 'ready')
    }, { timeout: 20_000 }).toBe(true)

    // 打开 EPUB 3 阅读页，验证正文与书内 congread-epub:// 图片真实加载
    await page.getByRole('button', { name: '打开《潮声手记》' }).click()
    const epubView = page.getByTestId('epub-reflow-view')
    await expect(epubView).toBeVisible()
    await expect(epubView.getByText('潮水在石阶上写了一行字。')).toBeVisible()
    await expect(epubView.getByText('暮色里，灯塔先眨了眼。🌊')).toBeVisible()
    await expect.poll(() => epubView.locator('img').first().evaluate((img: HTMLImageElement) =>
      img.src.startsWith('congread-epub://book/') && img.complete && img.naturalWidth === 1,
    )).toBe(true)

    // 多级目录导航
    await page.getByRole('button', { name: '目录', exact: true }).click()
    const toc = page.getByRole('region', { name: '目录' })
    await expect(toc).toBeVisible()
    await expect(toc.getByRole('button', { name: '渡口' })).toBeVisible()
    await expect(toc.getByRole('button', { name: '灯塔' })).toBeVisible()
    await toc.getByRole('button', { name: '灯塔' }).click()

    // 单书搜索命中并跳转
    await page.getByRole('button', { name: '搜索', exact: true }).click()
    const searchPanel = page.getByRole('region', { name: '书内搜索' })
    await expect(searchPanel).toBeVisible()
    await searchPanel.getByLabel('搜索正文').fill('灯塔先眨了眼')
    await searchPanel.getByRole('button', { name: '查找', exact: true }).click()
    const hitButton = searchPanel.getByRole('button', { name: /第1处匹配/ })
    await expect(hitButton).toBeVisible({ timeout: 10_000 })
    await hitButton.click()

    // 添加书签并在书签面板可见
    await page.getByRole('button', { name: '添加书签' }).click()
    await page.getByRole('button', { name: '书签', exact: true }).click()
    const bookmarkPanel = page.getByRole('region', { name: '书签列表' })
    await expect(bookmarkPanel).toBeVisible()
    await expect(bookmarkPanel.getByRole('listitem')).toHaveCount(1)

    // 选区划线与写笔记
    const paragraph = epubView.locator('p').filter({ hasText: '潮水在石阶上写了一行字。' })
    await paragraph.evaluate((el) => {
      const textNode = el.firstChild
      const selection = document.getSelection()
      if (!(textNode instanceof Text) || !selection) throw new Error('EPUB 段落文本节点不可用')
      const quote = '潮水在石阶上写了一行字'
      const start = textNode.data.indexOf(quote)
      selection.setBaseAndExtent(textNode, start, textNode, start + quote.length)
    })
    const toolbar = page.getByRole('group', { name: '选区批注' })
    await expect(toolbar).toBeVisible()
    await toolbar.getByRole('button', { name: '写笔记', exact: true }).click()
    const noteDialog = page.getByRole('dialog', { name: '写笔记' })
    await expect(noteDialog).toBeVisible()
    await noteDialog.getByRole('textbox', { name: '笔记内容' }).fill('端到端 EPUB 海岸批注')
    await noteDialog.getByRole('button', { name: '保存笔记', exact: true }).click()
    await expect(noteDialog).toBeHidden()

    await page.getByRole('button', { name: '批注', exact: true }).click()
    await expect(page.getByRole('region', { name: '批注列表' })).toContainText('端到端 EPUB 海岸批注')

    // 通过目录跳转到第二章并持久化该 EPUB Locator，再返回书架
    await page.getByRole('button', { name: '目录', exact: true }).click()
    await page.getByRole('region', { name: '目录' }).getByRole('button', { name: '灯塔' }).click()
    await expect.poll(async () => {
      const list = await page.evaluate(() => window.congRead.listBooks())
      if (!list.ok) return -1
      const target = list.value.find(book => book.id === epub3Id)
      return target?.progress.locator?.format === 'epub' ? target.progress.locator.spineIndex : -1
    }).toBe(1)

    await page.getByRole('button', { name: /书架/ }).click()
    await expect(page.getByRole('heading', { name: '我的书架' })).toBeVisible()

    // 验证全书库搜索可命中 EPUB 书名和正文并打开书籍
    await page.getByRole('button', { name: '全库搜索' }).click()
    await page.getByRole('searchbox', { name: '全书库搜索关键词' }).fill('潮声古卷')
    await expect(page.getByText(/共找到 .* 条结果/)).toBeVisible({ timeout: 10_000 })
    await page.getByRole('button', { name: /潮声古卷/ }).first().click()
    await expect(page.getByTestId('epub-reflow-view')).toBeVisible()
    await expect(page.getByRole('heading', { name: '潮声古卷' })).toBeVisible()
  } finally {
    await app.close()
  }

  // 冷重启后验证 EPUB 书架、进度和批注持久化恢复
  ;({ app, page } = await launchApp(profile))
  try {
    await expect(page.getByRole('heading', { name: '潮声手记' })).toBeVisible()
    const reloaded = await page.evaluate(() => window.congRead.listBooks())
    if (!reloaded.ok) throw new Error(reloaded.error.message)
    const resumed = reloaded.value.find(book => book.id === epub3Id)
    expect(resumed?.format).toBe('epub')
    expect(resumed?.progress.locator).toMatchObject({ format: 'epub', spineIndex: 1 })

    await page.getByRole('button', { name: '打开《潮声手记》' }).click()
    await expect(page.getByTestId('epub-reflow-view')).toBeVisible()
    await page.getByRole('button', { name: '批注', exact: true }).click()
    await expect(page.getByRole('region', { name: '批注列表' })).toContainText('端到端 EPUB 海岸批注')
  } finally {
    await app.close()
  }
})

test('危险样本与资源缺失样本在真实 Electron 沙箱下零脚本执行、零远程请求并保持正文可读', async ({}, info) => {
  test.setTimeout(60_000)
  const profile = info.outputPath('profile')
  const booksDir = info.outputPath('books')
  await mkdir(profile, { recursive: true })
  await mkdir(booksDir, { recursive: true })

  const hazardousPath = path.join(booksDir, 'hazardous.epub')
  const missingImagePath = path.join(booksDir, 'missing-image.epub')
  await writeFile(hazardousPath, customEpub('hazardous', '危险样书'))
  await writeFile(missingImagePath, customEpub('missingImage', '缺图样书'))

  const { app, page } = await launchApp(profile)
  try {
    // 拦截主进程网络层记录一切外联尝试（不得向 example.invalid 或任何远程主机发起请求）
    await app.evaluate(({ session }) => {
      const globalBag = globalThis as { __congreadExternalRequests?: string[] }
      globalBag.__congreadExternalRequests = []
      session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
        if (/^https?:/i.test(details.url) && !/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(details.url)) {
          globalBag.__congreadExternalRequests!.push(details.url)
          callback({ cancel: true })
          return
        }
        callback({})
      })
    })

    const rendererExternalRequests: string[] = []
    page.on('request', req => {
      const url = req.url()
      if (/^https?:/i.test(url) && !/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(url)) {
        rendererExternalRequests.push(url)
      }
    })

    await app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog
    }, [hazardousPath, missingImagePath])

    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByText('已导入 2 本，重复 0 本，失败 0 本，取消 0 本。')).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: '关闭结果' }).click()

    // 1. 打开危险样本并校验全部安全不变量
    await page.getByRole('button', { name: '打开《危险样书》' }).click()
    const epubView = page.getByTestId('epub-reflow-view')
    await expect(epubView).toBeVisible()
    await expect(epubView.getByText('潮水在石阶上写了一行字。')).toBeVisible()
    await expect(epubView.getByText('保留链接文字')).toBeVisible()

    const securityAudit = await page.evaluate(() => {
      const view = document.querySelector('[data-testid="epub-reflow-view"]')!
      const inlineHandlers = [...view.querySelectorAll('*')].filter(el =>
        [...el.attributes].some(attr => attr.name.toLowerCase().startsWith('on')),
      ).length
      const unsafeLinks = [...view.querySelectorAll('a')].filter(a => {
        const href = a.getAttribute('href') ?? ''
        return /^(javascript|data|vbscript|file|https?):/i.test(href)
      }).length
      const imgs = [...view.querySelectorAll('img')]
      return {
        fixtureExecuted: (window as { fixtureExecuted?: unknown }).fixtureExecuted ?? null,
        nodeRequireType: typeof (window as { require?: unknown }).require,
        scripts: view.querySelectorAll('script').length,
        forms: view.querySelectorAll('form, input, textarea, select, button[type="submit"]').length,
        iframes: view.querySelectorAll('iframe, object, embed').length,
        inlineHandlers,
        unsafeLinks,
        remoteImgs: imgs.filter(img => /^https?:/i.test(img.getAttribute('src') ?? '')).length,
        validBookImgs: imgs.filter(img => (img.getAttribute('src') ?? '').startsWith('congread-epub://book/')).length,
        bookId: view.getAttribute('data-epub-book-id') ?? '',
      }
    })
    expect(securityAudit.fixtureExecuted).toBeNull()
    expect(securityAudit.nodeRequireType).toBe('undefined')
    expect(securityAudit.scripts).toBe(0)
    expect(securityAudit.forms).toBe(0)
    expect(securityAudit.iframes).toBe(0)
    expect(securityAudit.inlineHandlers).toBe(0)
    expect(securityAudit.unsafeLinks).toBe(0)
    expect(securityAudit.remoteImgs).toBe(0)
    expect(securityAudit.validBookImgs).toBe(1)

    // 验证书内合法图片可加载，而非法/敏感协议路径（目录穿越、META-INF）被主进程协议拒绝
    await expect.poll(() => epubView.locator('img').first().evaluate((img: HTMLImageElement) =>
      img.complete && img.naturalWidth === 1,
    )).toBe(true)
    const blockedStatus = await page.evaluate(async (bookId) => {
      const probeImage = (src: string) => new Promise<'loaded' | 'error'>(resolve => {
        const img = new Image()
        img.onload = () => resolve('loaded')
        img.onerror = () => resolve('error')
        img.src = src
      })
      return {
        traversal: await probeImage(`congread-epub://book/${bookId}/../outside.txt`),
        metaInf: await probeImage(`congread-epub://book/${bookId}/META-INF/container.xml`),
        xmlChapter: await probeImage(`congread-epub://book/${bookId}/OPS/text/a.xhtml`),
      }
    }, securityAudit.bookId)
    expect(blockedStatus).toEqual({ traversal: 'error', metaInf: 'error', xmlChapter: 'error' })

    const mainExternalRequests = await app.evaluate(() =>
      (globalThis as { __congreadExternalRequests?: string[] }).__congreadExternalRequests ?? [],
    )
    expect(mainExternalRequests).toEqual([])
    expect(rendererExternalRequests).toEqual([])

    await page.screenshot({ path: path.join(root, 'out/q20-02/before.png') })
    await epubView.locator('img').first().evaluate((img: HTMLImageElement) => {
      img.src = new URL('unavailable.png', img.src).href
    })
    const fallback = epubView.getByRole('img', { name: '海岸' })
    await expect(fallback).toHaveClass(/epub-missing-image/)
    await expect(fallback).toHaveText('海岸')
    await expect(epubView.locator('.epub-resource-notice')).toBeVisible()
    await page.screenshot({ path: path.join(root, 'out/q20-02/fallback.png') })
    await epubView.getByRole('button', { name: '知道了' }).press('Enter')
    await expect(epubView.locator('.epub-resource-notice')).toHaveCount(0)
    await expect(epubView).toContainText('潮水在石阶上写了一行字。')
    // 2. 返回书架打开缺图样本，验证缺失提示横幅与占位替代，正文可读
    await page.getByRole('button', { name: /书架/ }).click()
    await page.getByRole('button', { name: '打开《缺图样书》' }).click()
    await expect(page.getByTestId('epub-reflow-view')).toBeVisible()
    await expect(page.locator('.epub-resource-notice')).toContainText('1 项插图或样式资源缺失')
    const missingPlaceholder = page.locator('.epub-missing-image[role="img"]')
    await expect(missingPlaceholder).toHaveCount(1)
    await expect(missingPlaceholder).toHaveText('海岸')
    await expect(page.getByTestId('epub-reflow-view')).toContainText('潮水在石阶上写了一行字。')
    await expect(page.getByTestId('epub-reflow-view')).toContainText('暮色里，灯塔先眨了眼。🌊')
  } finally {
    await app.close()
  }
})

test('6 类非法与异常 EPUB 样本矩阵全部被拒绝且不留下半导入记录，同时不阻断正常样本', async ({}, info) => {
  test.setTimeout(60_000)
  const profile = info.outputPath('profile')
  const booksDir = info.outputPath('books')
  await mkdir(profile, { recursive: true })
  await mkdir(booksDir, { recursive: true })

  const invalidCases: readonly EpubCase[] = [
    'encrypted',
    'malformedOpf',
    'truncated',
    'missingChapter',
    'traversal',
    'compressed',
  ]
  const originalMap = new Map<string, Buffer>()
  const filePaths: string[] = []
  for (const kind of invalidCases) {
    const filePath = path.join(booksDir, `${kind}.epub`)
    const bytes = epubFixture(kind)
    originalMap.set(filePath, bytes)
    filePaths.push(filePath)
    await writeFile(filePath, bytes)
  }
  const goodPath = path.join(booksDir, 'valid-epub3.epub')
  const goodBytes = epubFixture('epub3')
  originalMap.set(goodPath, goodBytes)
  filePaths.push(goodPath)
  await writeFile(goodPath, goodBytes)

  const { app, page } = await launchApp(profile)
  try {
    await app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog
    }, filePaths)

    await page.getByRole('button', { name: '选择电子书' }).click()
    const batchRegion = page.getByRole('region', { name: '批量导入' })
    await expect(batchRegion.getByText('已导入 1 本，重复 0 本，失败 6 本，取消 0 本。')).toBeVisible({ timeout: 20_000 })
    await expect(batchRegion.getByText('受 DRM 保护')).toBeVisible()
    await expect(batchRegion.getByText('文件已损坏或无法解析').first()).toBeVisible()
    const limitItem = batchRegion.getByText('文件或内部资源超限')
    await limitItem.scrollIntoViewIfNeeded()
    await expect(limitItem).toBeVisible()
    await page.screenshot({ path: info.outputPath('batch-limit.png') })

    // 导出错误码报告
    const reportPath = info.outputPath('epub-matrix-errors.txt')
    await app.evaluate(({ dialog }, destination) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: destination })
    }, reportPath)
    await batchRegion.getByRole('button', { name: '导出错误码' }).click()
    await expect(batchRegion.getByText('已导出错误码')).toBeVisible()
    const report = await readFile(reportPath, 'utf8')
    expect(report).toContain('1\tDRM_NOT_SUPPORTED')
    expect(report).toContain('2\tDECODE_FAILED')
    expect(report).toContain('6\tFILE_TOO_LARGE')

    await batchRegion.getByRole('button', { name: '关闭结果' }).click()
    await expect(page.getByRole('article')).toHaveCount(1)
    await expect(page.getByRole('heading', { name: '潮声手记' })).toBeVisible()
  } finally {
    await app.close()
  }

  // 直接校验数据库和磁盘：只保留 1 本正常 EPUB，无任何半导入残留，且 7 个原文件字节完全未改动
  const db = new DatabaseSync(path.join(profile, 'congread.sqlite'), { readOnly: true })
  try {
    const rows = db.prepare('SELECT id, format, title FROM books').all() as Array<{ id: string; format: string; title: string }>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ format: 'epub', title: '潮声手记' })
    const storedBookDirs = await listDirSafe(path.join(profile, 'books'))
    expect(storedBookDirs).toEqual([rows[0]!.id])
  } finally {
    db.close()
  }

  for (const [filePath, expectedBytes] of originalMap) {
    expect((await readFile(filePath)).equals(expectedBytes)).toBe(true)
  }
})

test('Q20 跨章节脚注往返定位原句', async ({}, info) => {
  const source = info.outputPath('脚注.epub')
  await mkdir(info.outputDir, { recursive: true })
  const filler = '<p>潮水沿着岸线退去，渡船慢慢靠近石阶。</p>'.repeat(30)
  await writeFile(source, fixtureZip(epubEntries('epub3').map(([name, data]) => {
    if (name === 'OPS/text/a.xhtml') return [name, String(data).replace('</body>',
      '<p id="sentence">那是潮间带。<a epub:type="noteref" href="b.xhtml#note">注一</a></p>' + filler + '</body>')] as const
    if (name === 'OPS/text/b.xhtml') return [name, String(data).replace('</body>',
      filler + '<p id="note" epub:type="footnote">潮间带指涨潮和退潮之间的地带。<a href="a.xhtml#sentence">返回原句</a></p>' + filler + '</body>')] as const
    return [name, data] as const
  })))
  const { app, page } = await launchApp(info.outputPath('profile'), source)
  try {
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    await page.getByRole('button', { name: '打开《潮声手记》' }).press('Enter')
    const ref = page.getByRole('link', { name: '注一' })
    const back = page.getByRole('link', { name: '返回原句' })
    await expect(ref).toBeInViewport()
    await expect(back).not.toBeInViewport()
    await page.screenshot({ path: path.join(root, 'out/q20-03/before.png') })
    await ref.press('Enter')
    await expect(back).toBeInViewport()
    await expect(ref).not.toBeInViewport()
    await page.screenshot({ path: path.join(root, 'out/q20-03/note.png') })
    await back.press('Enter')
    await expect(ref).toBeInViewport()
    await expect(page.getByText('那是潮间带。')).toBeInViewport()
    await page.screenshot({ path: path.join(root, 'out/q20-03/returned.png') })
  } finally {
    await app.close()
  }
})

test('Q20 书内标题样式不影响工具栏，缩窄后段落完整重排', async ({}, info) => {
  const source = info.outputPath('重排.epub')
  const paragraph = '潮水绕过石阶，停在渡口的木桩旁。'.repeat(15)
  await mkdir(info.outputDir, { recursive: true })
  await writeFile(source, fixtureZip(epubEntries('epub3').map(([name, data]) => {
    if (name === 'OPS/book.css') return [name, 'h1 { font-style: italic; }'] as const
    if (name === 'OPS/text/a.xhtml') return [name, String(data).replace('潮水在石阶上写了一行字。', paragraph)] as const
    return [name, data] as const
  })))
  const { app, page } = await launchApp(info.outputPath('profile'), source)
  try {
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    await page.getByRole('button', { name: '打开《潮声手记》' }).press('Enter')
    const view = page.getByTestId('epub-reflow-view')
    const body = view.getByText(paragraph, { exact: true })
    const heights = []
    for (const width of [1280, 760]) {
      await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 800), width)
      await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(width)
      await expect(view.locator('h1')).toHaveCSS('font-style', 'italic')
      await expect(page.locator('.reader-toolbar h1')).toHaveCSS('font-style', 'normal')
      await expect(body).toHaveText(paragraph)
      expect(await body.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      heights.push(await body.evaluate(el => el.clientHeight))
      await page.screenshot({ path: path.join(root, 'out/q20-04', width + '.png') })
    }
    expect(heights[1]).toBeGreaterThan(heights[0])
  } finally {
    await app.close()
  }
})
