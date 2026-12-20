import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const books = [
  { file: '有封短名.txt', title: '有封短名', displayTitle: '有封短名', cover: [62, 92, 74] },
  { file: '无封短名.txt', title: '无封短名', displayTitle: '无封短名', cover: null },
  { file: '无封长名.txt', title: '无封长名', displayTitle: '一部需要在书架上截断显示的非常长的无封面合成样书标题', cover: null },
  { file: '有封长名.txt', title: '有封长名', displayTitle: '一部需要在书架上截断显示的非常长的有封面合成样书标题', cover: [70, 86, 118] },
] as const

async function sampleCards(page: Page) {
  return page.evaluate(() => {
    return [...document.querySelectorAll('.book-card')].map((card) => {
      const cover = card.querySelector('.book-cover') as HTMLElement
      const title = card.querySelector('.book-details h3') as HTMLElement
      const open = card.querySelector('.book-open') as HTMLElement
      const del = card.querySelector('.delete-button') as HTMLElement
      const image = cover.querySelector('img') as HTMLImageElement | null
      const coverBox = cover.getBoundingClientRect()
      const titleBox = title.getBoundingClientRect()
      const deleteBox = del.getBoundingClientRect()
      const cardBox = card.getBoundingClientRect()
      return {
        title: title.textContent,
        openLabel: open.getAttribute('aria-label'),
        hasImage: Boolean(image && image.naturalWidth > 0),
        coverWidth: Math.round(coverBox.width),
        coverHeight: Math.round(coverBox.height),
        coverTop: Math.round(coverBox.top - cardBox.top),
        cardHeight: Math.round(cardBox.height),
        cardRight: Math.round(cardBox.right),
        titleSize: getComputedStyle(title).fontSize,
        titleOverflow: getComputedStyle(title).textOverflow,
        titleClipped: title.scrollWidth > title.clientWidth + 1,
        titleRight: Math.round(titleBox.right),
        deleteLeft: Math.round(deleteBox.left),
        titleOverlapsDelete: titleBox.right > deleteBox.left + 1 && titleBox.bottom > deleteBox.top && titleBox.top < deleteBox.bottom,
      }
    })
  })
}

test('Q12-02 无封面与长书名卡片保持同一封面尺寸和书名节奏', async ({}, info) => {
  test.setTimeout(90_000)
  const data = info.outputPath('data')
  const folder = info.outputPath('books')
  const shots = path.join(root, 'out', 'q12-02')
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

    for (const book of books.filter((item) => item.displayTitle !== item.title)) {
      await page.getByRole('button', { name: `书籍信息《${book.title}》` }).click()
      const editor = page.getByRole('dialog', { name: '书籍信息' })
      await editor.getByRole('textbox', { name: '书名' }).fill(book.displayTitle)
      await editor.getByRole('button', { name: '保存' }).click()
      await expect(editor).toBeHidden()
    }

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
      await page.getByRole('button', { name: `书籍信息《${book.displayTitle}》` }).click()
      const editor = page.getByRole('dialog', { name: '书籍信息' })
      await editor.getByRole('button', { name: '选择封面' }).click()
      await expect(editor.locator('img')).toBeVisible()
      await editor.getByRole('button', { name: '保存' }).click()
      await expect(editor).toBeHidden()
      await expect(page.getByRole('button', { name: `打开《${book.displayTitle}》` }).locator('img')).toBeVisible()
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
        const cards = await sampleCards(page)
        expect(cards).toHaveLength(4)
        const heights = new Set(cards.map((card) => card.cardHeight))
        const coverTops = new Set(cards.map((card) => card.coverTop))
        expect(heights.size).toBe(1)
        expect(coverTops.size).toBe(1)
        for (const card of cards) {
          expect(card.coverWidth).toBe(74)
          expect(card.coverHeight).toBe(98)
          expect(card.titleSize).toBe('16px')
          expect(card.titleOverflow).toBe('ellipsis')
          expect(card.titleOverlapsDelete).toBe(false)
          expect(card.cardRight).toBeLessThanOrEqual(await page.evaluate(() => window.innerWidth))
          expect(card.openLabel).toBe(`打开《${card.title}》`)
        }
        expect(cards.filter((card) => card.hasImage)).toHaveLength(2)
        expect(cards.filter((card) => !card.hasImage)).toHaveLength(2)
        for (const book of books.filter((item) => item.displayTitle !== item.title)) {
          expect(cards.find((card) => card.title === book.displayTitle)?.titleClipped).toBe(true)
        }
        for (const book of books.filter((item) => item.displayTitle === item.title)) {
          expect(cards.find((card) => card.title === book.displayTitle)?.titleClipped).toBe(false)
        }
        const shot = `shelf-${theme}-${width}.png`
        await page.screenshot({ path: path.join(shots, shot) })
        evidence.push({ theme, width, cards, shot })
      }
    }
    await writeFile(path.join(shots, 'cover-title-layout.json'), JSON.stringify(evidence, null, 2))
  } finally {
    await app.close()
  }
})
