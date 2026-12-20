import { _electron as electron, expect, test } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('阅读选区支持键盘操作并将三种批注写入原文范围', async ({}, info) => {
  const title = '选区批注样书'
  const source = info.outputPath(`${title}.txt`)
  const quote = '一路向前😀'
  const line = `沿着河岸，${quote}。`
  const text = `第一章 出发\n\n${line}\n\n` + '远处是山谷。\n'.repeat(250)
  const note = '抵达山谷前回来看这一段。'
  await mkdir(info.outputDir, { recursive: true })
  await writeFile(source, text)
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: {
    ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: info.outputPath('profile'),
    CONGREAD_E2E_IMPORT_PATH: source,
  } })
  try {
    const page = await app.firstWindow()
    expect(await app.evaluate(({ app }) => app.isPackaged)).toBe(packaged)
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    await page.getByRole('button', { name: `打开《${title}》` }).press('Enter')
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok || books.value.length !== 1) throw new Error('未在隔离书库找到唯一的选区样书')
    const [{ id: bookId }] = books.value
    const reader = page.getByTestId('reader-scroll')
    const row = reader.locator('.text-block').filter({ hasText: line })
    await expect(row).toBeVisible()
    const select = (backward = false) => row.evaluate((element, { quote, backward }) => {
      const node = element.firstChild
      const selection = document.getSelection()
      if (!(node instanceof Text) || !selection) throw new Error('正文选区不可用')
      const start = node.data.indexOf(quote)
      if (start < 0) throw new Error('选区样书中缺少预期正文')
      const end = start + quote.length
      selection.setBaseAndExtent(node, backward ? end : start, node, backward ? start : end)
    }, { quote, backward })
    const group = page.getByRole('group', { name: '选区批注' })
    const highlight = group.getByRole('button', { name: '高亮', exact: true })
    const listMarks = () => page.evaluate(id => window.congRead.annotations.listMarks({ bookId: id, cursor: null, pageSize: 10 }), bookId)

    await reader.focus()
    await select()
    await expect(group).toBeVisible()
    await select(true)
    await expect(group).toBeHidden()
    await select()
    await expect(group).toBeVisible()
    await page.keyboard.press('Tab')
    await expect(highlight).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(group).toBeHidden()
    await expect(reader).toBeFocused()

    const dialog = page.getByRole('dialog', { name: '写笔记' })
    await select()
    await group.getByRole('button', { name: '写笔记', exact: true }).click()
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('textbox', { name: '笔记内容' })).toBeFocused()
    await expect(dialog.getByRole('button', { name: '保存笔记' })).toBeDisabled()
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await expect(dialog).toBeHidden()
    expect(await listMarks()).toEqual({ ok: true, value: { items: [], nextCursor: null } })

    const originalRow = await row.evaluateHandle((element, quote) => {
      const node = element.firstChild
      if (!(node instanceof Text)) throw new Error('正文缺少原始文本节点')
      const start = node.data.indexOf(quote)
      if (start < 0) throw new Error('选区样书中缺少预期正文')
      return { element, node, html: element.innerHTML, start, end: start + quote.length }
    }, quote)

    await select()
    await highlight.click()
    await expect(group).toBeHidden()
    await select()
    await group.getByRole('button', { name: '下划线', exact: true }).click()
    await expect(group).toBeHidden()
    await select()
    await group.getByRole('button', { name: '写笔记', exact: true }).click()
    const editor = dialog.getByRole('textbox', { name: '笔记内容', exact: true })
    await expect(editor).toBeFocused()
    await editor.fill(note)
    await dialog.getByRole('button', { name: '保存笔记', exact: true }).click()
    await expect(dialog).toBeHidden()

    const start = text.indexOf(quote)
    const range = { bookId, quote, start: { offset: start }, end: { offset: start + quote.length } }
    const read = await listMarks()
    if (!read.ok) throw new Error(read.error.message)
    expect(read.value.nextCursor).toBeNull()
    expect([...read.value.items].sort((a, b) => a.kind.localeCompare(b.kind))).toMatchObject([
      { ...range, kind: 'highlight', note: null },
      { ...range, kind: 'note', note },
      { ...range, kind: 'underline', note: null },
    ])

    // F09-04：三种标记共享同一段正文，按优先级绘制且保留原始 DOM。
    const names = ['congread-highlight', 'congread-underline', 'congread-note']
    await expect.poll(() => row.evaluate((element, { original, names }) => ({
      domIntact: element === original.element && element.firstChild === original.node && element.innerHTML === original.html,
      layers: names.map(name => {
        const layer = CSS.highlights.get(name)
        return {
          name,
          priority: layer?.priority,
          ranges: layer ? [...layer.values()].map(range => ({
            isStatic: range instanceof StaticRange,
            hasOriginalBoundaries: range.startContainer === original.node && range.endContainer === original.node
              && range.startOffset === original.start && range.endOffset === original.end,
          })) : [],
        }
      }),
    }), { original: originalRow, names })).toEqual({
      domIntact: true,
      layers: [-3, -2, -1].map((priority, index) => ({
        name: names[index], priority, ranges: [{ isStatic: true, hasOriginalBoundaries: true }],
      })),
    })
    await originalRow.dispose()
    const size = await row.evaluate(el => parseFloat(getComputedStyle(el).fontSize))
    await page.getByRole('button', { name: '增大字号' }).press('Enter')
    await expect.poll(() => row.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThan(size)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
    await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(760)
    await reader.click({ position: { x: 8, y: 8 } })
    await reader.evaluate(el => { el.scrollTop = el.scrollHeight })
    await expect(row).toHaveCount(0)
    await expect.poll(() => page.evaluate(keys => keys.some(key => CSS.highlights.has(key)), names)).toBe(false)
    await reader.evaluate(el => { el.scrollTop = 0 })
    await expect(row).toBeInViewport()
    await expect.poll(() => row.evaluate((el, keys) => keys.map(key => {
      const layer = CSS.highlights.get(key)
      if (!layer || layer.size !== 1) return null
      const [range] = layer.values()
      if (range.startContainer !== el.firstChild || range.endContainer !== el.firstChild) return null
      return el.textContent?.slice(range.startOffset, range.endOffset)
    }), names)).toEqual([quote, quote, quote])
    await page.screenshot({ path: info.outputPath('annotation-overlap.png') })
  } finally { await app.close() }
})
