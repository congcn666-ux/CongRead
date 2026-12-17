import { _electron as electron, expect, test } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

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
    await page.getByRole('button', { name: '选择 TXT 文件' }).press('Enter')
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
