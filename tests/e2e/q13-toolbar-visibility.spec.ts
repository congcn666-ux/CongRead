import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

async function firstVisible(page: Page, target?: { index: string, offset: number }) {
  return page.evaluate(async target => {
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
    const scroll = document.querySelector('[data-testid="reader-scroll"]') as HTMLElement
    const view = scroll.getBoundingClientRect()
    const blocks = [...scroll.querySelectorAll('.text-block')] as HTMLElement[]
    for (const block of blocks) {
      const index = block.dataset.index!
      if (target && target.index !== index) continue
      const node = block.firstChild
      if (!node || node.nodeType !== Node.TEXT_NODE) continue
      const text = node.textContent ?? ''
      const range = document.createRange()
      for (let i = target?.offset ?? 0; i < text.length; i++) {
        range.setStart(node, i)
        range.setEnd(node, i + 1)
        const box = range.getBoundingClientRect()
        if (target || box.bottom > view.top + 1 && box.top < view.bottom - 1 && text[i] !== '\n' && text[i] !== ' ') {
          return {
            index, offset: i, text: text.slice(i, i + 12),
            top: Math.round(box.top),
            viewTop: Math.round(view.top),
            delta: Math.round(box.top - view.top),
            toolbarHidden: (document.querySelector('.reader-toolbar') as HTMLElement).hidden,
            immersive: document.querySelector('.reader-page')?.hasAttribute('data-immersive') ?? false,
          }
        }
      }
    }
    throw new Error('未找到阅读锚点')
  }, target)
}

test('Q13-01 工具栏显隐后正文当前句保持可见', async ({}, info) => {
  test.setTimeout(90_000)
  const data = info.outputPath('data')
  const folder = info.outputPath('books')
  const shots = path.join(root, 'out', 'q13-01')
  await mkdir(data, { recursive: true })
  await mkdir(folder, { recursive: true })
  await mkdir(shots, { recursive: true })
  const file = path.join(folder, '灯塔样书.txt')
  await writeFile(file, `第一章 海岸\n\n${'沿着长长的海岸线行走，直到远处的灯塔亮起。\n\n'.repeat(80)}`, 'utf8')

  const app = await electron.launch({
    executablePath,
    args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: '' },
  })
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 800))
    await app.evaluate(({ dialog }, filePaths) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths })) as typeof dialog.showOpenDialog
    }, [file])
    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByRole('button', { name: '打开《灯塔样书》' })).toBeVisible({ timeout: 20_000 })
    const closeResult = page.getByRole('button', { name: '关闭结果' })
    if (await closeResult.isVisible()) await closeResult.click()
    await page.getByRole('button', { name: '打开《灯塔样书》' }).click()
    const reader = page.getByTestId('reader-scroll')
    await expect(reader).toBeVisible()
    await reader.evaluate((scroll) => {
      scroll.scrollTop = 480
      scroll.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    const before = await firstVisible(page)
    await page.screenshot({ path: path.join(shots, 'reader-toolbar-visible-1180.png') })

    await page.getByRole('button', { name: '沉浸', exact: true }).click()
    await expect(page.locator('.reader-toolbar')).toBeHidden()
    const hidden = await firstVisible(page, before)
    await page.screenshot({ path: path.join(shots, 'reader-toolbar-hidden-1180.png') })
    expect(hidden.text).toBe(before.text)
    expect(Math.abs(hidden.top - before.top)).toBeLessThan(2)

    const recall = page.getByRole('button', { name: '退出沉浸，显示工具栏' })
    const tasks = page.getByRole('region', { name: '后台任务' })
    await expect(tasks).toBeHidden()
    await recall.click()
    await expect(recall).toHaveCount(0)
    await expect(tasks).toBeVisible()
    await expect(page.locator('.reader-toolbar')).toBeVisible()
    const restored = await firstVisible(page, before)
    expect(restored.text).toBe(before.text)
    expect(Math.abs(restored.top - before.top)).toBeLessThan(2)
    await page.screenshot({ path: path.join(shots, 'reader-toolbar-restored-1180.png') })

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 800))
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThan(800)
    const narrowBefore = await firstVisible(page)
    await page.screenshot({ path: path.join(shots, 'reader-toolbar-visible-760.png') })
    await page.keyboard.press('Control+i')
    await expect(page.locator('.reader-toolbar')).toBeHidden()
    const narrowHidden = await firstVisible(page, narrowBefore)
    expect(narrowHidden.text).toBe(narrowBefore.text)
    expect(Math.abs(narrowHidden.top - narrowBefore.top)).toBeLessThan(2)
    await page.screenshot({ path: path.join(shots, 'reader-toolbar-hidden-760.png') })
    await writeFile(path.join(shots, 'toolbar-visibility.json'), JSON.stringify({
      before, hidden, restored, narrowBefore, narrowHidden,
    }, null, 2))
    await recall.click()
    await test.step('Q13-03 鼠标退出后可重新使用目录', async () => {
      const directory = page.getByRole('navigation', { name: '书籍目录' })
      await page.getByRole('button', { name: '目录', exact: true }).click()
      await expect(directory).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(directory).toBeHidden()
    })
  } finally {
    await app.close()
  }
})
