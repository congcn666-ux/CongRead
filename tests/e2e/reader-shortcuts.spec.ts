import { _electron as electron, expect, test } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('阅读移动只滚动一次，原生按钮保留空格操作', async ({}, info) => {
  const source = info.outputPath('快捷键样书.txt')
  await mkdir(path.dirname(source), { recursive: true })
  await writeFile(source, '沿着长长的海岸线行走，直到远处的灯塔亮起。'.repeat(600))
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: {
    ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: info.outputPath('profile'),
    CONGREAD_E2E_IMPORT_PATH: source,
  } })
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '选择 TXT 文件' }).press('Enter')
    await page.getByRole('button', { name: '打开《快捷键样书》' }).press('Enter')
    const reader = page.getByTestId('reader-scroll')
    await expect(reader.locator('.text-block').first()).toBeVisible()
    await reader.focus()
    // The task panel can change height while the imported book is indexed.
    await reader.evaluate(el => el.addEventListener('keydown', () => {
      el.dataset.before = String(el.scrollTop)
      el.dataset.height = String(el.clientHeight)
    }))
    const top = () => reader.evaluate(async el => {
      await new Promise(requestAnimationFrame)
      await new Promise(requestAnimationFrame)
      return el.scrollTop
    })
    await top()
    for (const [key, direction] of [
      ['ArrowUp', -1], ['ArrowDown', 1], ['PageDown', 1], ['PageUp', -1],
      ['ArrowRight', 1], ['ArrowLeft', -1], ['Space', 1], ['Shift+Space', -1],
    ] as const) {
      await page.keyboard.press(key)
      const { before, height } = await reader.evaluate(el => ({ ...el.dataset }))
      const step = key === 'ArrowDown' || key === 'ArrowUp' ? 36 : Number(height) - 36
      const expected = Math.max(0, Number(before) + direction * step)
      expect(Math.abs(await top() - expected), key).toBeLessThan(1)
    }
    const beforeDialog = await top()
    await page.getByRole('button', { name: '主题', exact: true }).press('Space')
    await expect(page.getByRole('dialog', { name: '阅读主题' })).toBeVisible()
    expect(await top()).toBe(beforeDialog)
  } finally { await app.close() }
})
