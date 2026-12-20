import { _electron as electron, expect, test } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged
  ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe')
  : (require('electron') as string)

function launchApp(profile: string, importPath = '') {
  return electron.launch({
    executablePath,
    args: packaged ? [] : [root],
    env: {
      ...process.env,
      CONGREAD_E2E_MODE: '1',
      CONGREAD_E2E_USER_DATA: profile,
      CONGREAD_E2E_IMPORT_PATH: importPath,
    },
  })
}

test('Q23-02 全库检索纯划线摘录后直达长文深处原文，并可从批注面板再次跳回原文', async ({}, info) => {
  const title = '摘录检索回跳样书'
  const excerpt = '琥珀色礁石间的潮汐钟'
  const deepLine = `第三章深处，人们终于找到了${excerpt}，钟声在雾里回荡。`
  const padding = '海风掠过长堤，浪花在石阶边反复起落，远处灯火安静闪烁。\n\n'.repeat(85)
  const text = `第一章 启程\n\n${padding}第二章 远航\n\n${padding}第三章 潮汐钟\n\n${deepLine}\n\n${padding}`
  const source = info.outputPath(`${title}.txt`)
  const profile = info.outputPath('profile')
  const shotDir = path.join(root, 'out', 'q23-02')
  await mkdir(info.outputDir, { recursive: true })
  await mkdir(shotDir, { recursive: true })
  await writeFile(source, text, 'utf8')

  const app = await launchApp(profile, source)
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    await expect(page.getByRole('button', { name: `打开《${title}》` })).toBeVisible({ timeout: 15_000 })

    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok || !books.value.length) throw new Error('样书导入失败')
    const book = books.value[0]!

    // 等待章节与初始搜索索引就绪，在第三章深处创建一条纯高亮摘录（无额外笔记正文）
    await expect.poll(() => page.evaluate(id =>
      window.congRead.chapters.status({ schemaVersion: 1, bookId: id }), book.id), { timeout: 20_000 })
      .toMatchObject({ ok: true, value: { facts: { state: 'ready' } } })

    const startOffset = text.indexOf(excerpt)
    expect(startOffset).toBeGreaterThan(2000)
    const created = await page.evaluate(({ bookId, contentHash, startOffset, excerpt }) =>
      window.congRead.annotations.create({
        bookId,
        contentHash,
        kind: 'highlight',
        start: { schemaVersion: 1, format: 'txt', offset: startOffset },
        end: { schemaVersion: 1, format: 'txt', offset: startOffset + excerpt.length },
        quote: excerpt,
        note: null,
      }), { bookId: book.id, contentHash: book.contentHash, startOffset, excerpt })
    expect(created.ok).toBe(true)

    // 等待增量索引包含该摘录的 note 字段命中
    await expect.poll(async () => {
      const res = await page.evaluate((kw) => window.congRead.search.query({
        schemaVersion: 1,
        scope: { kind: 'library' },
        keyword: kw,
        filters: { fields: ['note'], formats: ['txt'], includeDeleted: false },
        pageSize: 20,
      }), '潮汐钟')
      return res.ok && res.value.state === 'ready' ? res.value.items.length : 0
    }, { timeout: 20_000 }).toBeGreaterThan(0)

    // 打开全库搜索 -> 筛选“笔记” -> 搜索摘录词“潮汐钟” -> 点击命中
    await page.getByRole('button', { name: '全库搜索' }).click()
    await expect(page.getByRole('heading', { name: '全书库搜索', exact: true })).toBeVisible()
    await page.getByRole('group', { name: '按内容类型筛选' }).getByRole('button', { name: /^笔记/ }).click()
    await page.getByRole('searchbox', { name: '全书库搜索关键词' }).fill('潮汐钟')
    const hitButton = page.getByRole('button', { name: new RegExp(excerpt) })
    await expect(hitButton).toBeVisible({ timeout: 10_000 })
    await hitButton.click()

    // 验证直接跳转到第三章深处原文，原文在视口中可见且批注面板高亮该条摘录
    await expect(page.getByRole('heading', { name: title })).toBeVisible({ timeout: 10_000 })
    const reader = page.getByTestId('reader-scroll')
    const targetParagraph = reader.getByText(deepLine, { exact: true })
    await expect(targetParagraph).toBeInViewport({ timeout: 10_000 })
    await expect.poll(() => reader.evaluate(el => el.scrollTop)).toBeGreaterThan(1000)

    const panel = page.getByRole('region', { name: '批注列表' })
    await expect(panel).toBeVisible()
    const highlightedItem = panel.locator('li[data-highlighted="true"]')
    await expect(highlightedItem).toContainText('高亮')
    await expect(highlightedItem).toContainText('第三章 潮汐钟')
    await expect(highlightedItem).toContainText(excerpt)
    await page.screenshot({ path: path.join(shotDir, 'search-hit-to-source.png') })

    // 滚回书头令原句离开视口，点击“跳回原文”再次精确定位原文并聚焦阅读区
    await reader.evaluate(el => { el.scrollTop = 0 })
    await expect(targetParagraph).not.toBeInViewport()
    await highlightedItem.getByRole('button', { name: '跳回原文', exact: true }).click()
    await expect(panel).toBeHidden()
    await expect(targetParagraph).toBeInViewport({ timeout: 10_000 })
    await expect(reader).toBeFocused()
    await expect.poll(() => targetParagraph.evaluate((el, q) => {
      const layer = CSS.highlights.get('congread-highlight')
      if (!layer || layer.size !== 1) return null
      const [range] = layer.values()
      return range.startContainer === el.firstChild ? el.textContent?.slice(range.startOffset, range.endOffset) : null
    }, excerpt)).toBe(excerpt)
    await page.screenshot({ path: path.join(shotDir, 'jump-back-source.png') })
  } finally {
    await app.close()
  }
})
