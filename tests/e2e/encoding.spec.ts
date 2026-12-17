import { _electron as electron, expect, test } from '@playwright/test'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import iconv from 'iconv-lite'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const raw = iconv.encode('繁體中文\r\n閱讀測試', 'big5')

test('移动原文件后预览 BIG5，取消保留旧正文，确认后切换并保留失效书签', async ({}, info) => {
  const source = info.outputPath('编码样书.txt')
  const profile = info.outputPath('profile')
  await mkdir(info.outputDir, { recursive: true })
  await writeFile(source, raw)
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: {
    ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source,
  } })
  try {
    const page = await app.firstWindow()
    expect(await app.evaluate(({ app }) => app.isPackaged)).toBe(packaged)
    await page.getByRole('button', { name: '选择 TXT 文件' }).press('Enter')
    await expect(page.getByRole('button', { name: '打开《编码样书》' })).toBeVisible()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error('无法读取样书')
    const [book] = books.value
    expect(book.sourceEncoding).toBe('gb18030')
    await rename(source, source + '.moved')
    const before = await page.evaluate(id => window.congRead.readBook(id), book.id)
    const previews = await page.evaluate(async id => {
      const preview = window.congRead.previewEncoding
      return [
        await preview(id, 'big5'), await preview(id, 'gb18030', 4), await preview(id, 'utf-8'),
        await preview(id, 'big5', 4097), await preview(id, 'unknown' as 'big5'),
      ]
    }, book.id)
    expect(previews[0]).toEqual({ ok: true, value: {
      state: 'available', encoding: 'big5', text: '繁體中文\n閱讀測試', truncated: false,
    } })
    expect(previews[1]).toMatchObject({ ok: true, value: { text: iconv.decode(raw, 'gb18030').slice(0, 4), truncated: true } })
    expect(previews[2]).toMatchObject({ ok: false, error: { code: 'DECODE_FAILED' } })
    for (const invalid of previews.slice(3)) expect(invalid).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(await page.evaluate(id => window.congRead.readBook(id), book.id)).toEqual(before)
    await page.getByRole('button', { name: '打开《编码样书》' }).press('Enter')
    await page.getByRole('button', { name: '排版', exact: true }).press('Enter')
    const trigger = page.getByRole('button', { name: '编码 · GB18030' })
    await trigger.press('Enter')
    const dialog = page.getByRole('dialog', { name: '文本编码' })
    const select = dialog.getByLabel('候选编码')
    await expect(select).toHaveValue('gb18030')
    await select.selectOption('utf-8')
    await expect(dialog.getByRole('alert')).toContainText('请尝试其他编码')
    await select.selectOption('big5')
    await expect(dialog.getByRole('region')).toHaveText('繁體中文\n閱讀測試')
    await page.screenshot({ path: info.outputPath('encoding.png') })
    await dialog.getByRole('button', { name: '取消' }).press('Enter')
    await expect(trigger).toBeFocused()
    await trigger.press('Enter')
    await expect(select).toHaveValue('gb18030')
    await select.press('Escape')
    await expect(trigger).toBeFocused()
    await expect(page.getByRole('region', { name: '正文排版' })).toBeVisible()
    expect(await readFile(path.join(profile, 'books', book.id, 'content.txt'), 'utf8')).toBe(iconv.decode(raw, 'gb18030').replace('\r\n', '\n'))
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
    await expect.poll(() => page.evaluate(id => window.congRead.search.status({ schemaVersion: 1, bookId: id }), book.id),
      { timeout: 20_000 }).toMatchObject({ ok: true, value: { state: 'ready' } })
    const added = await page.evaluate(({ id, contentHash }) => window.congRead.annotations.create({
      bookId: id, contentHash, kind: 'bookmark', start: { schemaVersion: 1, format: 'txt', offset: 1 },
      end: null, quote: null, note: null,
    }), book)
    expect(added.ok).toBe(true)
    const font = page.getByRole('textbox', { name: '字体' })
    await font.fill('宋体')
    const apply = async () => {
      await trigger.press('Enter')
      await select.selectOption('big5')
      await dialog.getByRole('button', { name: '切换到 BIG5' }).press('Enter')
      await expect(dialog.getByRole('alert')).toContainText('未找到 1 处')
    }
    await apply()
    await dialog.getByRole('button', { name: '取消', exact: true }).press('Enter')
    await expect(trigger).toBeFocused()
    expect(await page.evaluate(id => window.congRead.readBook(id), book.id)).toMatchObject({
      ok: true, value: { book: { sourceEncoding: 'gb18030' } },
    })
    await apply()
    const confirm = dialog.getByRole('button', { name: '确认迁移并切换' })
    await expect(confirm).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: info.outputPath('encoding-impact.png') })
    await confirm.press('Enter')
    await expect(page.getByRole('button', { name: '编码 · BIG5' })).toBeVisible()
    await expect(font).toHaveValue('宋体')
    await expect(page.getByTestId('reader-scroll')).toContainText('繁體中文')
    expect(await page.evaluate(id => window.congRead.annotations.list({ bookId: id, pageSize: 10, cursor: null }), book.id))
      .toMatchObject({ ok: true, value: { items: [{ orphaned: true }] } })
    expect(await readFile(path.join(profile, 'books', book.id, 'content.txt'), 'utf8')).toBe('繁體中文\n閱讀測試')
    await expect.poll(() => page.evaluate(id => window.congRead.search.status({ schemaVersion: 1, bookId: id }), book.id))
      .toMatchObject({ ok: true, value: { state: 'ready' } })
    expect(await readFile(source + '.moved')).toEqual(raw)
    expect(await readFile(path.join(profile, 'books', book.id, 'source.bin'))).toEqual(raw)
  } finally { await app.close() }
})
