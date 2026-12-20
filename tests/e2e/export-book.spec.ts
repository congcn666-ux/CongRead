import { _electron as electron, expect, test } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import iconv from 'iconv-lite'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('从批注列表导出 Markdown 和 TXT，并反馈导出中、取消和失败', async ({}, info) => {
  const title = '导出笔记样书'
  const quote = '穿过晨雾'
  const line = `他们沿着河道${quote}，终于看见了远处的桥。`
  const note = '重读这一段。'
  const source = info.outputPath(`${title}.txt`)
  const markdown = info.outputPath('export.md')
  const txt = info.outputPath('export.txt')
  const wrongExtension = info.outputPath('existing.md')
  const profile = info.outputPath('profile')
  await mkdir(info.outputDir, { recursive: true })
  await writeFile(source, `${line}\n\n${'沿岸的芦苇随风轻摇。\n\n'.repeat(160)}`)
  await writeFile(wrongExtension, '原有文件')

  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: {
    ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile,
    CONGREAD_E2E_IMPORT_PATH: source,
  } })
  try {
    const dialogState = await app.evaluateHandle(({ app, dialog }, { markdown, txt, wrongExtension }) => {
      let resolveMarkdown!: () => void
      const pending = new Promise<Electron.SaveDialogReturnValue>(resolve => {
        resolveMarkdown = () => resolve({ canceled: false, filePath: markdown })
      })
      const results = [pending, { canceled: true, filePath: '' },
        { canceled: false, filePath: wrongExtension }, { canceled: false, filePath: txt }]
      dialog.showSaveDialog = async () => {
        const result = results.shift()
        if (!result) throw new Error('收到了额外的保存请求')
        return result
      }
      return {
        packaged: app.isPackaged,
        resolveMarkdown,
      }
    }, { markdown, txt, wrongExtension })
    expect(await dialogState.evaluate(state => state.packaged)).toBe(packaged)

    const page = await app.firstWindow()
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    await page.getByRole('button', { name: `打开《${title}》` }).press('Enter')
    const reader = page.getByTestId('reader-scroll')
    const row = reader.getByText(line, { exact: true })
    await expect(row).toBeInViewport()
    await reader.focus()
    await row.evaluate((element, quote) => {
      const node = element.firstChild
      const selection = document.getSelection()
      if (!(node instanceof Text) || !selection) throw new Error('正文选区不可用')
      const start = node.data.indexOf(quote)
      if (start < 0) throw new Error('样书中缺少预期原文')
      selection.setBaseAndExtent(node, start, node, start + quote.length)
    }, quote)
    await page.getByRole('group', { name: '选区批注' }).getByRole('button', { name: '写笔记', exact: true }).click()
    const editor = page.getByRole('dialog', { name: '写笔记' })
    await editor.getByRole('textbox', { name: '笔记内容' }).fill(note)
    await editor.getByRole('button', { name: '保存笔记' }).click()
    await expect(editor).toBeHidden()

    await page.getByRole('button', { name: '批注', exact: true }).press('Enter')
    const panel = page.getByRole('region', { name: '批注列表' })
    await expect(panel.getByText(note, { exact: true })).toBeVisible()
    const exportControls = panel.locator('footer')
    const format = exportControls.getByRole('combobox', { name: '导出格式', exact: true })
    const exportButton = exportControls.getByRole('button', { name: '导出笔记与摘录', exact: true })
    const alert = exportControls.getByRole('alert')
    const status = exportControls.getByRole('status')
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
    await expect(exportButton).toBeInViewport({ ratio: 1 })
    await expect(format).toHaveValue('md')
    await exportButton.click()
    await expect(format).toBeDisabled()
    await expect(exportButton).toBeDisabled()
    await expect(status).toHaveText('正在导出…')
    await dialogState.evaluate(state => state.resolveMarkdown())
    await expect(status).toHaveText('已导出 Markdown。')
    const markdownText = await readFile(markdown, 'utf8')
    expect(markdownText).toContain(`# ${title}\n`)
    expect(markdownText).toContain(`原文\n\n> ${quote}\n`)
    expect(markdownText).toContain(`笔记\n\n> ${note}\n`)

    await format.selectOption('txt')
    await exportButton.click()
    await expect(status).toHaveText('已取消导出。')
    await expect(readFile(txt)).rejects.toMatchObject({ code: 'ENOENT' })
    await exportButton.click()
    await expect(alert).toContainText('请使用 .txt 扩展名保存。')
    await expect(readFile(wrongExtension, 'utf8')).resolves.toBe('原有文件')

    await exportButton.click()
    await expect(status).toHaveText('已导出 TXT。')
    await expect(alert).toBeHidden()
    await expect(panel.getByText(note, { exact: true })).toBeVisible()
    const txtText = await readFile(txt, 'utf8')
    expect(txtText).toContain(`书名  ${title}\r\n`)
    expect(txtText).toContain(`原文\r\n  ${quote}\r\n笔记\r\n  ${note}\r\n`)
    await page.screenshot({ path: info.outputPath('export-panel.png') })
  } finally { await app.close() }
})

test('Q23-04 导出 Markdown 与 TXT 与原书签、划线、多行编辑笔记及孤立摘录逐条精准一致', async ({}, info) => {
  const title = '导出比对样书'
  const author = '林海舟'
  const big5Text = 'Chapter 1 Harbor\r\n\r\n繁體潮聲拍打石堤，遠處漁火微明。\r\n\r\nChapter 2 Dawn\r\n\r\n晨風吹散薄霧，渡船再度啟航。\r\n'
  const raw = iconv.encode(big5Text, 'big5')
  const initialDecoded = iconv.decode(raw, 'gb18030').replaceAll('\r\n', '\n')
  const orphanQuote = initialDecoded.split('\n')[2]!.slice(0, 6)
  const orphanNote = '编码切换前的孤立批注，导出须保留出处。'
  const highlightQuote = '繁體潮聲拍打石堤'
  const underlineQuote = '遠處漁火微明'
  const noteQuote = '渡船再度啟航'
  const initialNote = '初稿笔记'
  const editedNote = '第一行修订想法\n第二行补充核对'

  const source = info.outputPath(`${title}.txt`)
  const profile = info.outputPath('profile')
  const markdownPath = info.outputPath('compare.md')
  const textPath = info.outputPath('compare.txt')
  const shotDir = path.join(root, 'out', 'q23-04')
  await mkdir(info.outputDir, { recursive: true })
  await mkdir(shotDir, { recursive: true })
  await writeFile(source, raw)

  const app = await electron.launch({
    executablePath,
    args: packaged ? [] : [root],
    env: {
      ...process.env,
      CONGREAD_E2E_MODE: '1',
      CONGREAD_E2E_USER_DATA: profile,
      CONGREAD_E2E_IMPORT_PATH: source,
    },
  })
  try {
    await app.evaluate(({ dialog }, targets) => {
      const queue = [...targets]
      dialog.showSaveDialog = async () => {
        const filePath = queue.shift()
        if (!filePath) throw new Error('意外的保存弹窗调用')
        return { canceled: false, filePath }
      }
    }, [markdownPath, textPath])

    const page = await app.firstWindow()
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    await expect(page.getByRole('button', { name: `打开《${title}》` })).toBeVisible({ timeout: 15_000 })

    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok || !books.value.length) throw new Error('导入失败')
    let book = books.value[0]!

    // 写入作者元数据
    const savedMeta = await page.evaluate(({ bookId, title, author }) =>
      window.congRead.library.metadata({
        action: 'save', bookId, metadata: { title, author, description: null },
      }), { bookId: book.id, title, author })
    expect(savedMeta.ok).toBe(true)

    await expect.poll(() => page.evaluate(id =>
      window.congRead.chapters.status({ schemaVersion: 1, bookId: id }), book.id), { timeout: 20_000 })
      .toMatchObject({ ok: true, value: { facts: { state: 'ready' } } })
    await expect.poll(() => page.evaluate(id =>
      window.congRead.search.status({ schemaVersion: 1, bookId: id }), book.id), { timeout: 20_000 })
      .toMatchObject({ ok: true, value: { state: 'ready' } })

    // 1. 先在 GB18030 下建一条批注并切换为 BIG5，生成带原章节出处的孤立摘录
    const orphanOffset = initialDecoded.indexOf(orphanQuote)
    expect(await page.evaluate(({ bookId, contentHash, orphanOffset, orphanQuote, orphanNote }) =>
      window.congRead.annotations.create({
        bookId, contentHash, kind: 'note',
        start: { schemaVersion: 1, format: 'txt', offset: orphanOffset },
        end: { schemaVersion: 1, format: 'txt', offset: orphanOffset + orphanQuote.length },
        quote: orphanQuote, note: orphanNote,
      }), { bookId: book.id, contentHash: book.contentHash, orphanOffset, orphanQuote, orphanNote })).toMatchObject({ ok: true })
    await expect.poll(() => page.evaluate(id =>
      window.congRead.search.status({ schemaVersion: 1, bookId: id }), book.id), { timeout: 20_000 })
      .toMatchObject({ ok: true, value: { state: 'ready' } })

    const confirm = await page.evaluate(id => window.congRead.switchEncoding(id, 'big5'), book.id)
    if (!confirm.ok || confirm.value.state !== 'confirmation') throw new Error('预期进入编码确认')
    const switched = await page.evaluate(
      ({ id, revision }) => window.congRead.switchEncoding(id, 'big5', revision),
      { id: book.id, revision: confirm.value.revision },
    )
    if (!switched.ok || switched.value.state !== 'applied') throw new Error('编码切换失败')
    book = switched.value.book

    const canonical = big5Text.replaceAll('\r\n', '\n')
    await expect.poll(() => page.evaluate(id =>
      window.congRead.chapters.status({ schemaVersion: 1, bookId: id }), book.id), { timeout: 20_000 })
      .toMatchObject({ ok: true, value: { facts: { state: 'ready' } } })

    // 2. 在 BIG5 正文里补齐书签、高亮、下划线与经修改的多行笔记
    const hlStart = canonical.indexOf(highlightQuote)
    const ulStart = canonical.indexOf(underlineQuote)
    const noteStart = canonical.indexOf(noteQuote)

    const createdNoteId = await page.evaluate(async ({ bookId, contentHash, hlStart, ulStart, noteStart, highlightQuote, underlineQuote, noteQuote, initialNote }) => {
      const bm = await window.congRead.annotations.create({
        bookId, contentHash, kind: 'bookmark',
        start: { schemaVersion: 1, format: 'txt', offset: hlStart }, end: null, quote: null, note: null,
      })
      if (!bm.ok) throw new Error(bm.error.message)
      const hl = await window.congRead.annotations.create({
        bookId, contentHash, kind: 'highlight',
        start: { schemaVersion: 1, format: 'txt', offset: hlStart },
        end: { schemaVersion: 1, format: 'txt', offset: hlStart + highlightQuote.length },
        quote: highlightQuote, note: null,
      })
      if (!hl.ok) throw new Error(hl.error.message)
      const ul = await window.congRead.annotations.create({
        bookId, contentHash, kind: 'underline',
        start: { schemaVersion: 1, format: 'txt', offset: ulStart },
        end: { schemaVersion: 1, format: 'txt', offset: ulStart + underlineQuote.length },
        quote: underlineQuote, note: null,
      })
      if (!ul.ok) throw new Error(ul.error.message)
      const note = await window.congRead.annotations.create({
        bookId, contentHash, kind: 'note',
        start: { schemaVersion: 1, format: 'txt', offset: noteStart },
        end: { schemaVersion: 1, format: 'txt', offset: noteStart + noteQuote.length },
        quote: noteQuote, note: initialNote,
      })
      if (!note.ok) throw new Error(note.error.message)
      return { id: note.value.id, updatedAt: note.value.updatedAt }
    }, { bookId: book.id, contentHash: book.contentHash, hlStart, ulStart, noteStart, highlightQuote, underlineQuote, noteQuote, initialNote })

    // 稍等 10ms 以确保修改时间晚于创建时间
    await page.waitForTimeout(15)
    const updated = await page.evaluate(({ bookId, annotationId, expectedUpdatedAt, editedNote }) =>
      window.congRead.annotations.update({
        bookId, annotationId, expectedUpdatedAt, kind: 'note', note: editedNote,
      }), { bookId: book.id, annotationId: createdNoteId.id, expectedUpdatedAt: createdNoteId.updatedAt, editedNote })
    expect(updated.ok).toBe(true)

    // 读取原始全部记录（书签 + 批注）用于逐条比对
    const [bookmarksRes, marksRes] = await page.evaluate((bookId) => Promise.all([
      window.congRead.annotations.list({ bookId, pageSize: 50, cursor: null }),
      window.congRead.annotations.listMarks({ bookId, pageSize: 50, cursor: null }),
    ]), book.id)
    if (!bookmarksRes.ok || !marksRes.ok) throw new Error('读取原始记录失败')
    const allRecords = [...bookmarksRes.value.items, ...marksRes.value.items]
    expect(allRecords).toHaveLength(5)

    // 3. 通过界面分别导出 Markdown 与 TXT
    await page.getByRole('button', { name: `打开《${title}》` }).click()
    await page.getByRole('button', { name: '批注', exact: true }).click()
    const panel = page.getByRole('region', { name: '批注列表' })
    const exportControls = panel.locator('footer')
    const format = exportControls.getByRole('combobox', { name: '导出格式', exact: true })
    const exportButton = exportControls.getByRole('button', { name: '导出笔记与摘录', exact: true })
    const status = exportControls.getByRole('status')

    await format.selectOption('md')
    await exportButton.click()
    await expect(status).toHaveText('已导出 Markdown。')

    await format.selectOption('txt')
    await exportButton.click()
    await expect(status).toHaveText('已导出 TXT。')
    await page.screenshot({ path: path.join(shotDir, 'export-verified.png') })

    // 4. 逐项比对导出文件（MD & TXT）与原始记录
    const mdBytes = await readFile(markdownPath)
    const txtBytes = await readFile(textPath)
    // 无 UTF-8 BOM
    expect(mdBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false)
    expect(txtBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false)

    const mdContent = mdBytes.toString('utf8')
    const txtContent = txtBytes.toString('utf8')

    // 书名、作者、章节与孤立分节
    expect(mdContent).toContain(`# ${title}\n\n作者 ${author}\n`)
    expect(mdContent).toContain('## Chapter 1 Harbor\n')
    expect(mdContent).toContain('## Chapter 2 Dawn\n')
    expect(mdContent).toContain('## 孤立摘录 · Chapter 1 Harbor\n')
    expect(mdContent).toContain('### 1. 书签\n')
    expect(mdContent).toContain('### 2. 高亮\n')
    expect(mdContent).toContain('### 3. 下划线\n')
    expect(mdContent).toContain('### 4. 笔记\n')
    expect(mdContent).toContain('### 5. 笔记\n')

    expect(txtContent).toContain(`书名  ${title}\r\n作者  ${author}\r\n`)
    expect(txtContent).toContain('【1】书签\r\n章节  Chapter 1 Harbor\r\n')
    expect(txtContent).toContain('【2】高亮\r\n章节  Chapter 1 Harbor\r\n')
    expect(txtContent).toContain('【3】下划线\r\n章节  Chapter 1 Harbor\r\n')
    expect(txtContent).toContain('【4】笔记\r\n章节  Chapter 2 Dawn\r\n')
    expect(txtContent).toContain('【5】笔记（孤立摘录）\r\n章节  Chapter 1 Harbor\r\n')

    // 逐条核对每条原始记录的时间、摘录、多行笔记在 MD 和 TXT 中均无丢失
    for (const record of allRecords) {
      expect(mdContent).toContain(`创建时间 ${record.createdAt}`)
      expect(txtContent).toContain(`创建时间  ${record.createdAt}\r\n`)
      if (record.updatedAt !== record.createdAt) {
        expect(mdContent).toContain(`修改时间 ${record.updatedAt}`)
        expect(txtContent).toContain(`修改时间  ${record.updatedAt}\r\n`)
      }
      if (record.quote) {
        for (const line of record.quote.split('\n')) {
          expect(txtContent).toContain(`  ${line}\r\n`)
          expect(mdContent).toContain(`> ${line}`)
        }
      }
      if (record.note) {
        for (const line of record.note.split('\n')) {
          expect(mdContent).toContain(`> ${line}`)
          expect(txtContent).toContain(`  ${line}\r\n`)
        }
      }
    }
    expect(mdContent).not.toContain(initialNote)
    expect(txtContent).not.toContain(initialNote)
  } finally {
    await app.close()
  }
})
