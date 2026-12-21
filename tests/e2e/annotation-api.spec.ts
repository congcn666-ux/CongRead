import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createTxtLocator } from '../../src/shared/locator'

const root = path.resolve(__dirname, '../..')
async function expectIndexed(page: Page, bookId: string, keyword: string, count: number) {
  await expect.poll(async () => {
    const result = await page.evaluate(input => window.congRead.search.query(input), { schemaVersion: 1 as const,
      scope: { kind: 'book' as const, bookId }, keyword, filters: { fields: ['note' as const] } })
    return result.ok && result.value.state === 'ready' ? result.value.total : -1
  }, { timeout: 15_000 }).toBe(count)
}
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('公开批注接口保留重叠范围、拒绝过期编辑并在重启后按版本删除', async ({}, info) => {
  test.setTimeout(60_000)
  const source = info.outputPath('重叠批注.txt')
  const profile = info.outputPath('profile')
  const text = '第一章 出发\n\n沿着河岸，一路向前😀。\n\n第二章 抵达\n\n山谷。'
  await mkdir(info.outputDir, { recursive: true })
  await writeFile(source, text)
  const launch = () => electron.launch({ executablePath, args: packaged ? [] : [root], env: {
    ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source,
  } })
  const app = await launch()
  try {
    const page = await app.firstWindow()
    expect(await app.evaluate(({ app }) => app.isPackaged)).toBe(packaged)
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    await page.getByRole('button', { name: '打开《重叠批注》' }).waitFor()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error('读取样书失败')
    const [{ id: bookId, contentHash }] = books.value
    await expect.poll(() => page.evaluate(id => window.congRead.chapters.status({ schemaVersion: 1, bookId: id }), bookId))
      .toMatchObject({ ok: true, value: { facts: { state: 'ready' } } })
    const offset = text.indexOf('一路')
    const quote = '一路向前😀'
    const request = { bookId, contentHash, start: createTxtLocator(offset, text.length), quote,
      end: createTxtLocator(offset + quote.length, text.length) }
    for (const kind of ['highlight', 'underline', 'note'] as const) {
      const added = await page.evaluate(input => window.congRead.annotations.create(input), {
        ...request, kind, note: kind === 'note' ? '原始笔记' : null,
      })
      if (!added.ok) throw new Error(added.error.message)
      expect(added.value).toMatchObject({ start: request.start, end: request.end, kind, quote, chapterTitle: '第一章 出发' })
      if (kind === 'note') {
        await expectIndexed(page, bookId, '原始笔记', 1)
        await expectIndexed(page, bookId, '一路向前', 3)
        const update = { bookId, annotationId: added.value.id, expectedUpdatedAt: added.value.updatedAt,
          kind, note: '编辑后的笔记' }
        await page.getByRole('button', { name: '打开《重叠批注》' }).press('Enter')
        await expect(page.getByTestId('reader-scroll')).toBeVisible()
        const status = () => page.evaluate(id => window.congRead.search.status({ schemaVersion: 1, bookId: id }), bookId)
        await expect.poll(status).toMatchObject({ ok: true, value: { state: 'ready' } })
        // The cache rejects multiple links. Make just this isolated book temporarily unpublishable.
        const extra = info.outputPath('held-cache')
        await link(path.join(profile, 'search-cache', bookId + '.sqlite'), extra)
        try {
          expect(await page.evaluate(input => window.congRead.annotations.update(input), update))
            .toMatchObject({ ok: true, value: { note: update.note } })
          await page.getByRole('button', { name: '批注', exact: true }).press('Enter')
          await expect(page.getByText('搜索索引更新失败。')).toBeVisible()
          expect(await page.evaluate(id => window.congRead.annotations.listMarks({ bookId: id, cursor: null, pageSize: 10 }), bookId))
            .toMatchObject({ ok: true, value: { items: expect.arrayContaining([expect.objectContaining({ note: update.note })]) } })
        } finally { await unlink(extra) }
        await page.getByRole('button', { name: '重试搜索索引' }).click()
        await expect(page.getByRole('button', { name: '重试搜索索引' })).toBeHidden()
        expect(await page.evaluate(input => window.congRead.annotations.update(input), update))
          .toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
      }
    }
    await expectIndexed(page, bookId, '编辑后的笔记', 1)
    await expectIndexed(page, bookId, '原始笔记', 0)
    expect(await page.evaluate(id => window.congRead.annotations.list({ bookId: id, pageSize: 10, cursor: null }), bookId))
      .toEqual({ ok: true, value: { items: [], nextCursor: null } })
  } finally { await app.close() }
  const reopened = await launch()
  try {
    const page = await reopened.firstWindow()
    await page.getByRole('button', { name: '打开《重叠批注》' }).waitFor()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error('读取重启后的书库失败')
    const [{ id: bookId }] = books.value
    const list = () => page.evaluate(id => window.congRead.annotations.listMarks({ bookId: id, cursor: null, pageSize: 10 }), bookId)
    const result = await list()
    if (!result.ok) throw new Error(result.error.message)
    expect(result.value.items.map(row => row.kind).sort()).toEqual(['highlight', 'note', 'underline'])
    const note = result.value.items.find(row => row.kind === 'note')!
    expect(note.note).toBe('编辑后的笔记')
    await expectIndexed(page, bookId, '编辑后的笔记', 1)
    expect(await page.evaluate(input => window.congRead.annotations.deleteMark(input),
      { bookId, annotationId: note.id, expectedUpdatedAt: note.updatedAt })).toEqual({ ok: true, value: { deleted: true } })
    const remaining = await list()
    await expectIndexed(page, bookId, '编辑后的笔记', 0)
    await expectIndexed(page, bookId, '一路向前', 2)
    expect(remaining.ok && remaining.value.items.map(row => row.kind).sort()).toEqual(['highlight', 'underline'])
    expect(await readFile(source, 'utf8')).toBe(text)
  } finally { await reopened.close() }
})
