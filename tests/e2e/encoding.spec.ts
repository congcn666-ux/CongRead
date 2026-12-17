import { _electron as electron, expect, test } from '@playwright/test'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import iconv from 'iconv-lite'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const raw = iconv.encode('繁體中文\r\n閱讀測試', 'big5')

test('移动原文件后通过公开接口预览 BIG5，不改写正文和书库', async ({}, info) => {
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
    expect(await readFile(source + '.moved')).toEqual(raw)
    expect(await readFile(path.join(profile, 'books', book.id, 'source.bin'))).toEqual(raw)
  } finally { await app.close() }
})
