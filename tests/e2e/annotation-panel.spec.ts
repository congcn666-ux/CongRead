import { _electron as electron, expect, test } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('从批注列表编辑笔记、跳回原文并确认删除', async ({}, info) => {
  const title = '批注列表样书'
  const quote = '穿过晨雾'
  const line = `他们沿着河道${quote}，终于看见了远处的桥。`
  const note = '重读这一段。'
  const editedNote = '下次从石桥读起。'
  const text = `${line}\n\n${'沿岸的芦苇随风轻摇。\n\n'.repeat(160)}`
  const source = info.outputPath(`${title}.txt`)
  await mkdir(info.outputDir, { recursive: true })
  await writeFile(source, text)
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: {
    ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: info.outputPath('profile'),
    CONGREAD_E2E_IMPORT_PATH: source,
  } })
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '选择 TXT 文件' }).press('Enter')
    await page.getByRole('button', { name: `打开《${title}》` }).press('Enter')
    const reader = page.getByTestId('reader-scroll')
    const row = reader.getByText(line, { exact: true })
    const trigger = page.getByRole('button', { name: '批注', exact: true })
    const panel = page.getByRole('region', { name: '批注列表' })
    const empty = panel.getByText('还没有批注')

    await trigger.press('Enter')
    await expect(empty).toBeVisible()
    await trigger.press('Enter')
    await expect(panel).toBeHidden()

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
    const group = page.getByRole('group', { name: '选区批注' })
    await group.getByRole('button', { name: '写笔记', exact: true }).click()
    const createDialog = page.getByRole('dialog', { name: '写笔记' })
    await createDialog.getByRole('textbox', { name: '笔记内容' }).fill(note)
    await createDialog.getByRole('button', { name: '保存笔记' }).click()
    await expect(createDialog).toBeHidden()

    await trigger.press('Enter')
    await expect(panel.getByText(quote, { exact: true })).toBeVisible()
    await expect(panel.getByText(note, { exact: true })).toBeVisible()
    await panel.getByRole('button', { name: '编辑', exact: true }).click()
    const editDialog = page.getByRole('dialog', { name: '编辑批注' })
    const editor = editDialog.getByRole('textbox', { name: '笔记内容' })
    await expect(editor).toHaveValue(note)
    await editor.fill(editedNote)
    await editDialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(editDialog).toBeHidden()
    await expect(panel.getByText(editedNote, { exact: true })).toBeVisible()
    await expect(panel.getByText(note, { exact: true })).toBeHidden()

    await trigger.press('Enter')
    await expect(panel).toBeHidden()
    await reader.evaluate(element => { element.scrollTop = element.scrollHeight })
    await expect.poll(() => reader.evaluate(element => element.scrollTop)).toBeGreaterThan(1000)
    await expect(row).not.toBeInViewport()
    await trigger.press('Enter')
    await panel.getByRole('button', { name: '跳回原文', exact: true }).click()
    await expect(panel).toBeHidden()
    await expect(row).toBeInViewport()

    await trigger.press('Enter')
    const deleteButton = panel.getByRole('button', { name: '删除', exact: true })
    const deleteDialog = page.getByRole('dialog', { name: '删除批注' })
    await deleteButton.click()
    await deleteDialog.getByRole('button', { name: '取消', exact: true }).click()
    await expect(deleteDialog).toBeHidden()
    await expect(panel.getByText(editedNote, { exact: true })).toBeVisible()
    await deleteButton.click()
    await deleteDialog.getByRole('button', { name: '确认删除', exact: true }).click()
    await expect(deleteDialog).toBeHidden()
    await expect(empty).toBeVisible()
    await expect(panel.getByText(editedNote, { exact: true })).toBeHidden()
  } finally { await app.close() }
})
