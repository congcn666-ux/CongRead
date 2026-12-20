import { _electron as electron, expect, test } from '@playwright/test'
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import iconv from 'iconv-lite'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const raw = iconv.encode('繁體中文\r\n閱讀測試', 'big5')

function launch(profile: string, source: string) {
  return electron.launch({ executablePath, args: packaged ? [] : [root], env: {
    ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source,
  } })
}

test('移动原文件后预览 BIG5，取消保留旧正文，确认后切换并保留失效书签', async ({}, info) => {
  const source = info.outputPath('编码样书.txt')
  const profile = info.outputPath('profile')
  await mkdir(info.outputDir, { recursive: true })
  await writeFile(source, raw)
  const app = await launch(profile, source)
  try {
    const page = await app.firstWindow()
    expect(await app.evaluate(({ app }) => app.isPackaged)).toBe(packaged)
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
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
    const quote = iconv.decode(raw, 'gb18030').slice(0, 3)
    const mark = await page.evaluate(({ book, quote }) => window.congRead.annotations.create({
      bookId: book.id, contentHash: book.contentHash, kind: 'note', note: '切换前的笔记', quote,
      start: { schemaVersion: 1, format: 'txt', offset: 0 },
      end: { schemaVersion: 1, format: 'txt', offset: quote.length },
    }), { book, quote })
    expect(mark.ok).toBe(true)
    const font = page.getByRole('textbox', { name: '字体' })
    await font.fill('宋体')
    const apply = async () => {
      await trigger.press('Enter')
      await select.selectOption('big5')
      await dialog.getByRole('button', { name: '切换到 BIG5' }).press('Enter')
      await expect(dialog.getByRole('alert')).toContainText('未找到 2 处')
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
    await page.screenshot({ path: path.join(root, 'out/q19-02/before.png') })
    await confirm.press('Enter')
    await expect(page.getByRole('button', { name: '编码 · BIG5' })).toBeVisible()
    await expect(font).toHaveValue('宋体')
    await page.screenshot({ path: path.join(root, 'out/q19-02/after.png') })
    await expect(page.getByTestId('reader-scroll')).toContainText('繁體中文')
    expect(await page.evaluate(id => window.congRead.annotations.list({ bookId: id, pageSize: 10, cursor: null }), book.id))
      .toMatchObject({ ok: true, value: { items: [{ orphaned: true }] } })
    expect(await readFile(path.join(profile, 'books', book.id, 'content.txt'), 'utf8')).toBe('繁體中文\n閱讀測試')
    await expect.poll(() => page.evaluate(id => window.congRead.search.status({ schemaVersion: 1, bookId: id }), book.id))
      .toMatchObject({ ok: true, value: { state: 'ready' } })
    expect(await readFile(source + '.moved')).toEqual(raw)
    expect(await readFile(path.join(profile, 'books', book.id, 'source.bin'))).toEqual(raw)
    await page.getByRole('button', { name: '批注', exact: true }).press('Enter')
    const marks = page.getByRole('region', { name: '批注列表' })
    await expect(marks.getByText(quote, { exact: true })).toBeVisible()
    await expect(marks.getByText(/原文位置可能已变化/)).toBeVisible()
    await expect(marks.getByRole('button', { name: '跳回原文' })).toBeDisabled()
    await marks.getByRole('button', { name: '编辑' }).click()
    const editor = page.getByRole('textbox', { name: '笔记内容' })
    await expect(editor).toHaveValue('切换前的笔记')
    await editor.fill('切换后补充')
    await page.getByRole('dialog', { name: '编辑批注' }).getByRole('button', { name: '保存' }).click()
    await expect(marks.getByText('切换后补充')).toBeVisible()
  } finally { await app.close() }

  const reopened = await launch(profile, source)
  try {
    const page = await reopened.firstWindow()
    await page.getByRole('button', { name: '打开《编码样书》' }).press('Enter')
    await expect(page.getByTestId('reader-scroll')).toContainText('閱讀測試')
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error('重启后无法读取书库')
    const [book] = books.value
    expect(book.sourceEncoding).toBe('big5')
    expect(await page.evaluate(id => window.congRead.annotations.listMarks({ bookId: id, pageSize: 10, cursor: null }), book.id))
      .toMatchObject({ ok: true, value: { items: [{ orphaned: true, note: '切换后补充', quote: iconv.decode(raw, 'gb18030').slice(0, 3) }] } })
    expect(await page.evaluate(id => window.congRead.annotations.list({ bookId: id, pageSize: 10, cursor: null }), book.id))
      .toMatchObject({ ok: true, value: { items: [{ orphaned: true }] } })
    await expect.poll(() => page.evaluate(id => window.congRead.search.status({ schemaVersion: 1, bookId: id }), book.id))
      .toMatchObject({ ok: true, value: { state: 'ready' } })
  } finally { await reopened.close() }
})

test('多语言 UTF-8 取消后跨 GB18030 往返，缺少原始字节的旧书仍可阅读', async ({}, info) => {
  const source = info.outputPath('多语言.txt')
  const profile = info.outputPath('profile')
  const quote = 'stable annotation'
  const input = '你好世界\r\n日本語版 한국 Привет café 🚀\r\n第二章節 中文\r\n' +
    'unchanged prefix before ' + quote + ' unchanged suffix after\r\n'
  const bytes = Buffer.from(input)
  await mkdir(info.outputDir, { recursive: true })
  await writeFile(source, bytes)
  const app = await launch(profile, source)
  let directory: string
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    await page.getByRole('button', { name: '打开《多语言》' }).waitFor()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error('无法读取编码样书')
    const [book] = books.value
    directory = path.join(profile, 'books', book.id)
    await expect.poll(() => page.evaluate(id => window.congRead.search.status({ schemaVersion: 1, bookId: id }), book.id),
      { timeout: 20_000 }).toMatchObject({ ok: true, value: { state: 'ready' } })
    await expect.poll(async () => JSON.parse(await readFile(path.join(directory, 'processing.pending.json'), 'utf8')).pending).toEqual([])
    const before = await page.evaluate(id => window.congRead.readBook(id), book.id)
    const offset = input.replaceAll('\r\n', '\n').indexOf(quote)
    const added = await page.evaluate(({ book, quote, offset }) => window.congRead.annotations.create({
      bookId: book.id, contentHash: book.contentHash, kind: 'note', note: '保留这条笔记', quote,
      start: { schemaVersion: 1, format: 'txt', offset }, end: { schemaVersion: 1, format: 'txt', offset: offset + quote.length },
    }), { book, quote, offset })
    expect(added.ok).toBe(true)
    await expect.poll(() => page.evaluate(id => window.congRead.search.status({ schemaVersion: 1, bookId: id }), book.id),
      { timeout: 15_000 }).toMatchObject({ ok: true, value: { state: 'ready' } })
    const [cancelled, cancellation] = await page.evaluate(id => Promise.all([
      window.congRead.switchEncoding(id, 'gb18030'), window.congRead.cancelEncoding(id),
    ]), book.id)
    expect(cancellation.ok).toBe(true)
    expect(cancelled).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    expect(await page.evaluate(id => window.congRead.readBook(id), book.id)).toEqual(before)
    for (const encoding of ['gb18030', 'utf-8'] as const) {
      const change = await page.evaluate(({ id, encoding }) => window.congRead.switchEncoding(id, encoding), { id: book.id, encoding })
      if (!change.ok) throw new Error(change.error.message)
      expect(change.value).toMatchObject({ state: 'applied', book: { sourceEncoding: encoding } })
      const moved = iconv.decode(bytes, encoding).replaceAll('\r\n', '\n').indexOf(quote)
      if (encoding === 'gb18030') expect(moved).not.toBe(offset)
      const marks = await page.evaluate(id => window.congRead.annotations.listMarks({ bookId: id, pageSize: 10, cursor: null }), book.id)
      if (!marks.ok) throw new Error(marks.error.message)
      expect(marks.value.items).toMatchObject([{ quote, note: '保留这条笔记', start: { offset: moved }, end: { offset: moved + quote.length } }])
      expect(marks.value.items[0].orphaned).not.toBe(true)
      const { start, end } = marks.value.items[0]
      if (start.format !== 'txt' || end?.format !== 'txt') throw new Error('批注未返回 TXT 定位')
      const canonical = await readFile(path.join(directory, 'content.txt'), 'utf8')
      expect(canonical.slice(start.offset, end.offset)).toBe(quote)
      expect(await readFile(path.join(directory, 'content.txt'), 'utf8')).toBe(iconv.decode(bytes, encoding).replaceAll('\r\n', '\n'))
      expect(await readFile(source)).toEqual(bytes)
      expect(await readFile(path.join(directory, 'source.bin'))).toEqual(bytes)
      expect((await readdir(directory)).filter(name => name.startsWith('.encoding-'))).toEqual([])
    }
    expect(await page.evaluate(id => window.congRead.readBook(id), book.id)).toEqual(before)
  } finally { await app.close() }
  await rename(source, source + '.moved')
  await rename(path.join(directory, 'source.bin'), info.outputPath('saved.bin'))
  const legacy = await launch(profile, source)
  try {
    const page = await legacy.firstWindow()
    await page.getByRole('button', { name: '打开《多语言》' }).press('Enter')
    await expect(page.getByTestId('reader-scroll')).toContainText('日本語版 한국 Привет café 🚀')
    await page.getByRole('button', { name: '排版', exact: true }).press('Enter')
    await page.getByRole('button', { name: '编码 · UTF-8' }).press('Enter')
    const dialog = page.getByRole('dialog', { name: '文本编码' })
    await dialog.getByLabel('候选编码').selectOption('big5')
    await expect(dialog.getByRole('status')).toContainText('缺少原始文件')
    await expect(dialog.getByRole('button', { name: /切换到/ })).toHaveCount(0)
    await dialog.getByRole('button', { name: '取消' }).press('Enter')
    await expect(page.getByTestId('reader-scroll')).toContainText('你好世界')
  } finally { await legacy.close() }
})
