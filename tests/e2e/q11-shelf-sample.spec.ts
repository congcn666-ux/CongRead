import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const books = [
  { file: '山海旧录.txt', title: '山海旧录', cover: [62, 92, 74] },
  { file: '溪谷散记.txt', title: '溪谷散记', cover: [70, 86, 118] },
  { file: '长标题.txt', title: '长标题', displayTitle: '一部需要在书架上截断显示的非常长的合成样书标题', cover: null },
  { file: '无封样书.txt', title: '无封样书', cover: null },
] as const

async function sampleShelf(page: Page) {
  return page.evaluate(() => {
    const cards = [...document.querySelectorAll('.book-card')].map((card) => {
      const cover = card.querySelector('.book-cover') as HTMLElement
      const title = card.querySelector('.book-details h3') as HTMLElement
      const image = cover.querySelector('img') as HTMLImageElement | null
      const box = cover.getBoundingClientRect()
      const titleStyle = getComputedStyle(title)
      return {
        title: title.textContent,
        coverWidth: Math.round(box.width),
        coverHeight: Math.round(box.height),
        hasImage: Boolean(image && image.naturalWidth > 0),
        titleSize: titleStyle.fontSize,
        titleOverflow: titleStyle.textOverflow,
        titleClipped: title.scrollWidth > title.clientWidth + 1,
        cardRight: Math.round(card.getBoundingClientRect().right),
      }
    })
    const grid = getComputedStyle(document.querySelector('.book-grid')!)
    const pageBox = document.querySelector('.library-page')!.getBoundingClientRect()
    const taskBox = document.querySelector('.task-status-panel')?.getBoundingClientRect()
    return {
      cards,
      gap: grid.gap,
      viewport: window.innerWidth,
      pageBottom: Math.round(pageBox.bottom),
      taskTop: taskBox ? Math.round(taskBox.top) : null,
    }
  })
}

test('Q11-03 合成封面书架样张在宽窄窗和浅深主题下保持封面与书名节奏', async ({}, info) => {
  test.setTimeout(90_000)
  const data = info.outputPath('data')
  const folder = info.outputPath('books')
  const shots = path.join(root, 'out', 'q11-03')
  await mkdir(data, { recursive: true })
  await mkdir(folder, { recursive: true })
  await mkdir(shots, { recursive: true })
  const paths = []
  for (const book of books) {
    const file = path.join(folder, book.file)
    await writeFile(file, `第一章 起航\n\n${book.title}的合成正文，青松翠竹间有清风徐来。\n`, 'utf8')
    paths.push(file)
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
    }, paths)
    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByText('已导入 4 本，重复 0 本，失败 0 本，取消 0 本。')).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: '关闭结果' }).click()

    await page.getByRole('button', { name: '书籍信息《长标题》' }).click()
    const longEditor = page.getByRole('dialog', { name: '书籍信息' })
    await longEditor.getByRole('textbox', { name: '书名' }).fill(books[2].displayTitle)
    await longEditor.getByRole('button', { name: '保存' }).click()
    await expect(longEditor).toBeHidden()
    await expect(page.getByRole('heading', { name: books[2].displayTitle })).toBeVisible()

    for (const book of books.filter((item) => item.cover)) {
      const coverPath = info.outputPath(`${book.title}.png`)
      const png = await app.evaluate(({ nativeImage }, color) => {
        const width = 74, height = 98
        const pixels = Buffer.alloc(width * height * 4)
        for (let i = 0; i < width * height; i++) {
          pixels[i * 4] = color[2]
          pixels[i * 4 + 1] = color[1]
          pixels[i * 4 + 2] = color[0]
          pixels[i * 4 + 3] = 255
        }
        return [...nativeImage.createFromBitmap(pixels, { width, height }).toPNG()]
      }, book.cover!)
      await writeFile(coverPath, Buffer.from(png))
      await app.evaluate(({ dialog }, selectedPath) => {
        dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [selectedPath] })) as typeof dialog.showOpenDialog
      }, coverPath)
      await page.getByRole('button', { name: `书籍信息《${book.title}》` }).click()
      const editor = page.getByRole('dialog', { name: '书籍信息' })
      await editor.getByRole('button', { name: '选择封面' }).click()
      await expect(editor.locator('img')).toBeVisible()
      await editor.getByRole('button', { name: '保存' }).click()
      await expect(editor).toBeHidden()
      await expect(page.getByRole('button', { name: `打开《${book.title}》` }).locator('img')).toBeVisible()
    }

    const evidence = []
    for (const theme of ['light', 'dark'] as const) {
      await page.getByRole('button', { name: '主题' }).click()
      await page.getByRole('radio', { name: theme === 'light' ? '浅色' : '深色' }).press('Space')
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      await page.getByRole('button', { name: '关闭', exact: true }).click()
      for (const width of [1180, 760] as const) {
        await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(size, 800), width)
        await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeGreaterThan(width - 40)
        const sample = await sampleShelf(page)
        expect(sample.cards).toHaveLength(4)
        expect(sample.gap).toBe('18px')
        if (sample.taskTop !== null) expect(sample.pageBottom).toBeLessThanOrEqual(sample.taskTop + 1)
        for (const card of sample.cards) {
          expect(card.coverWidth).toBe(74)
          expect(card.coverHeight).toBe(98)
          expect(card.titleSize).toBe('16px')
          expect(card.titleOverflow).toBe('ellipsis')
          expect(card.cardRight).toBeLessThanOrEqual(sample.viewport)
        }
        expect(sample.cards.filter((card) => card.hasImage)).toHaveLength(2)
        expect(sample.cards.find((card) => card.title === books[2].displayTitle)?.titleClipped).toBe(true)
        expect(sample.cards.find((card) => card.title === '无封样书')?.hasImage).toBe(false)
        const shot = `shelf-${theme}-${width}.png`
        await page.screenshot({ path: path.join(shots, shot) })
        await page.locator('.book-card').last().scrollIntoViewIfNeeded()
        const scrolled = await sampleShelf(page)
        const last = scrolled.cards.at(-1)!
        expect(last.cardRight).toBeLessThanOrEqual(scrolled.viewport)
        if (scrolled.taskTop !== null) {
          const lastBottom = await page.locator('.book-card').last().evaluate((card) => Math.round(card.getBoundingClientRect().bottom))
          expect(lastBottom).toBeLessThanOrEqual(scrolled.taskTop + 1)
        }
        const scrolledShot = `shelf-${theme}-${width}-scrolled.png`
        await page.screenshot({ path: path.join(shots, scrolledShot) })
        evidence.push({ theme, width, sample, shot, scrolledShot })
      }
    }
    await writeFile(path.join(shots, 'shelf-sample.json'), JSON.stringify(evidence, null, 2))
  } finally {
    await app.close()
  }
})
