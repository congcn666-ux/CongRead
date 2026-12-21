import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

async function focusInfo(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null
    const shelf = document.querySelector('.library-page') as HTMLElement | null
    if (!el || !shelf) return null
    const box = el.getBoundingClientRect()
    const view = shelf.getBoundingClientRect()
    const style = getComputedStyle(el)
    const card = el.closest('.book-card') as HTMLElement | null
    const cardBox = card?.getBoundingClientRect()
    const task = document.querySelector('.task-status-panel')?.getBoundingClientRect()
    return {
      label: el.getAttribute('aria-label') || el.textContent?.trim() || el.tagName,
      outline: style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0,
      inShelf: box.bottom > view.top + 1 && box.top < view.bottom - 1,
      fullyVisible: box.top >= view.top - 1 && box.bottom <= view.bottom + 1,
      cardFullyVisible: cardBox ? cardBox.top >= view.top - 1 && cardBox.bottom <= view.bottom + 1 : null,
      taskTop: task ? Math.round(task.top) : null,
      shelfBottom: Math.round(view.bottom),
      firstCardBottom: Math.round((document.querySelector('.book-card') as HTMLElement).getBoundingClientRect().bottom),
    }
  })
}

async function tabUntil(page: Page, match: (label: string) => boolean, limit = 220) {
  for (let i = 0; i < limit; i++) {
    await page.keyboard.press('Tab')
    const info = await focusInfo(page)
    if (info && match(info.label ?? '')) return info
  }
  throw new Error('键盘未能到达目标控件')
}

async function cardTitles(page: Page) {
  return page.locator('.book-card h3').allTextContents()
}

test('Q12-05 密集书架可滚动，键盘焦点保持可见', async ({}, info) => {
  test.setTimeout(120_000)
  const data = info.outputPath('data')
  const folder = info.outputPath('books')
  const shots = path.join(root, 'out', 'q12-05')
  await mkdir(data, { recursive: true })
  await mkdir(folder, { recursive: true })
  await mkdir(shots, { recursive: true })
  const files: string[] = []
  for (let i = 1; i <= 40; i++) {
    const title = '密架' + String(i).padStart(2, '0')
    const file = path.join(folder, title + '.txt')
    await writeFile(file, `第一章 ${title}\n\n${title}的合成正文，青松翠竹间有清风徐来。\n`, 'utf8')
    files.push(file)
  }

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
    }, files)
    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByText('已导入 40 本，重复 0 本，失败 0 本，取消 0 本。')).toBeVisible({ timeout: 40_000 })
    await page.getByRole('button', { name: '关闭结果' }).click()
    await expect(page.getByText('40 本', { exact: true })).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('article')).toHaveCount(36)
    await expect(page.getByRole('button', { name: '显示更多' })).toBeVisible()
    await expect(page.getByRole('button', { name: /书籍信息《密架/ }).first()).toBeVisible({ timeout: 20_000 })
    await expect.poll(async () => page.getByText('进行中').count(), { timeout: 30_000 }).toBe(0)

    const topTitles = await cardTitles(page)
    expect(topTitles).toHaveLength(36)
    await page.screenshot({ path: path.join(shots, 'shelf-dense-top-1180.png') })
    const topLayout = await focusInfo(page)

    const first = await tabUntil(page, (label) => label.startsWith('打开《密架'))
    expect(first.outline).toBe(true)
    expect(first.fullyVisible).toBe(true)
    expect(first.cardFullyVisible).toBe(true)
    await page.screenshot({ path: path.join(shots, 'shelf-dense-focus-1180.png') })

    const more = await tabUntil(page, (label) => label === '显示更多')
    expect(more.outline).toBe(true)
    expect(more.fullyVisible).toBe(true)
    await page.keyboard.press('Enter')
    await expect(page.getByRole('article')).toHaveCount(40)
    await expect(page.getByRole('button', { name: '显示更多' })).toHaveCount(0)

    const allTitles = await cardTitles(page)
    expect(allTitles).toHaveLength(40)
    const lastTitle = allTitles[39]!
    await page.locator('.library-page').evaluate((shelf) => { shelf.scrollTop = shelf.scrollHeight })
    const last = page.getByRole('button', { name: `打开《${lastTitle}》` })
    await last.focus()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    const lastFocus = await focusInfo(page)
    expect(lastFocus?.label).toBe(`打开《${lastTitle}》`)
    expect(lastFocus?.outline).toBe(true)
    expect(lastFocus?.fullyVisible).toBe(true)
    expect(lastFocus?.cardFullyVisible).toBe(true)
    await page.screenshot({ path: path.join(shots, 'shelf-dense-scrolled-1180.png') })

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 800))
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(760)
    expect(await page.evaluate(() => window.innerWidth)).toBeGreaterThan(720)
    await page.locator('.library-page').evaluate((shelf) => { shelf.scrollTop = 0 })
    await page.screenshot({ path: path.join(shots, 'shelf-dense-top-760.png') })
    const narrowTop = await page.evaluate(() => {
      const shelf = document.querySelector('.library-page')!.getBoundingClientRect()
      const card = document.querySelector('.book-card')!.getBoundingClientRect()
      return {
        firstCardFullyVisible: card.top >= shelf.top - 1 && card.bottom <= shelf.bottom + 1,
        firstCardBottom: Math.round(card.bottom),
        shelfBottom: Math.round(shelf.bottom),
      }
    })
    expect(narrowTop.firstCardFullyVisible).toBe(true)
    const narrow = await tabUntil(page, (label) => label.startsWith('打开《密架'))
    expect(narrow.outline).toBe(true)
    expect(narrow.fullyVisible).toBe(true)
    expect(narrow.cardFullyVisible).toBe(true)
    await page.screenshot({ path: path.join(shots, 'shelf-dense-focus-760.png') })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 700))
    await expect.poll(() => page.evaluate(() => window.innerHeight)).toBeLessThan(700)
    await page.locator('.library-page').evaluate((shelf) => { shelf.scrollTop = 0 })
    await page.screenshot({ path: path.join(shots, 'shelf-dense-760x700.png') })
    const compact = await focusInfo(page)
    if (!compact) throw new Error('书架布局不可用')
    expect(compact.firstCardBottom).toBeLessThanOrEqual(compact.shelfBottom + 1)
    // A running index job plus three recent tasks needs two rows. Exercise
    // that layout even when the real indexer has already finished.
    const busyLayout = await page.locator('.task-status-list').evaluate((list) => {
      const sample = list.querySelector('.task-status-item')!
      const extra = sample.cloneNode(true) as HTMLElement
      const cancel = extra.querySelector('button') ?? document.createElement('button')
      cancel.className = 'task-cancel-button'
      cancel.textContent = '取消'
      extra.append(cancel)
      list.prepend(extra)
      try {
        const card = document.querySelector('.book-card')!.getBoundingClientRect()
        const shelf = document.querySelector('.library-page')!.getBoundingClientRect()
        const panel = list.closest('.task-status-panel')!
        const button = cancel.getBoundingClientRect()
        return {
          cardVisible: card.top >= shelf.top - 1 && card.bottom <= shelf.bottom + 1,
          cancelVisible: button.top >= panel.getBoundingClientRect().top && button.bottom <= panel.getBoundingClientRect().bottom,
          scrollable: panel.scrollHeight > panel.clientHeight && getComputedStyle(panel).overflowY === 'auto',
        }
      } finally { extra.remove() }
    })
    expect(busyLayout).toEqual({ cardVisible: true, cancelVisible: true, scrollable: true })
    await page.locator('.library-page').evaluate((shelf) => { shelf.scrollTop = shelf.scrollHeight })
    await page.getByRole('button', { name: `打开《${lastTitle}》` }).focus()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    const narrowLast = await focusInfo(page)
    expect(narrowLast?.fullyVisible).toBe(true)
    expect(narrowLast?.cardFullyVisible).toBe(true)
    await page.screenshot({ path: path.join(shots, 'shelf-dense-narrow-760.png') })
    await writeFile(path.join(shots, 'dense-shelf-layout.json'), JSON.stringify({
      topTitles, lastTitle, topLayout, first, more, lastFocus, narrowTop, narrow, narrowLast, compact, busyLayout,
    }, null, 2))
  } finally {
    await app.close()
  }
})
