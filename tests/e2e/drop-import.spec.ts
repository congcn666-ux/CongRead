import { _electron as electron, expect, test } from '@playwright/test'
import path from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('原生文件和目录混合拖入书架后使用批量导入结果', async ({}, info) => {
  const profile = info.outputPath('profile')
  const file = info.outputPath('独立.txt')
  const unsupported = info.outputPath('notes.md')
  await writeFile(unsupported, '其他格式')
  const folder = info.outputPath('系列')
  const nested = path.join(folder, '分册', '章节.txt')
  await mkdir(profile, { recursive: true })
  await mkdir(path.dirname(nested), { recursive: true })
  await writeFile(file, '春雨')
  await writeFile(nested, '秋风')
  await writeFile(path.join(folder, '同文.txt'), '春雨')
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: '' } })
  try {
    const page = await app.firstWindow()
    await expect(page.getByRole('button', { name: '选择 TXT 文件' })).toBeVisible()
    const denied = await page.evaluate(async forged => {
      const data = new DataTransfer()
      data.items.add(new File(['脚本正文'], '伪造.txt'))
      document.querySelector('.library-page')!.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: data }))
      return Reflect.apply(window.congRead.chooseAndImportBook, null, ['drop', [forged]])
    }, file)
    expect(denied).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(await page.evaluate(() => window.congRead.listBooks())).toEqual({ ok: true, value: [] })
    const session = await page.context().newCDPSession(page)
    const drag = { x: 100, y: 230, data: { items: [], files: [file, folder, unsupported], dragOperationsMask: 1 } }
    await session.send('Input.dispatchDragEvent', { type: 'dragEnter', ...drag })
    await session.send('Input.dispatchDragEvent', { type: 'dragOver', ...drag })
    await expect(page.getByText('松开以导入 TXT 文件或文件夹')).toBeVisible()
    await session.send('Input.dispatchDragEvent', { type: 'drop', ...drag })
    await expect(page.getByText('已导入 2 本，重复 1 本，失败 1 本，取消 0 本。')).toBeVisible()
    await expect(page.getByText('不支持此格式')).toBeVisible()
    for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
      await session.send('Input.dispatchDragEvent', { type, ...drag })
    }
    await expect(page.getByText('已导入 0 本，重复 3 本，失败 1 本，取消 0 本。')).toBeVisible()
    expect(await page.evaluate(() => window.congRead.chooseAndImportBook('drop')))
      .toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    const result = await page.evaluate(() => window.congRead.listBooks())
    if (!result.ok) throw new Error(result.error.message)
    expect(result.value.map(book => book.originalPath).sort()).toEqual([file, nested].sort())
  } finally { await app.close() }
})
