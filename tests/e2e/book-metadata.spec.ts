import { _electron as electron, expect, test, type Locator, type Page } from '@playwright/test'
import path from 'node:path'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('书籍信息接口拒绝非法提交，保存后跨重启恢复导入值且不修改原文件', async ({}, info) => {
  const profile = info.outputPath('profile')
  const source = info.outputPath('山路.txt')
  await mkdir(profile, { recursive: true })
  await writeFile(source, '绕过溪谷，听见松涛。')
  const launch = () => electron.launch({ executablePath, args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source } })
  let app = await launch()
  let id: string
  const imported = { title: '山路', author: null, description: null }
  const current = { title: '溪谷', author: '林', description: '山间\n见闻' }
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '选择 TXT 文件' }).press('Enter')
    await expect(page.getByRole('heading', { name: '山路' })).toBeVisible()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error(books.error.message)
    id = books.value[0]!.id
    const save = (title: string) => page.evaluate(({ bookId, metadata }) =>
      window.congRead.library.metadata({ bookId, action: 'save', metadata }),
    { bookId: id, metadata: { ...current, title } })
    expect(await save('  ')).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(await save(' 溪谷 ')).toEqual({ ok: true, value: { current, imported } })
  } finally { await app.close() }
  app = await launch()
  try {
    const page = await app.firstWindow()
    await expect(page.getByRole('heading', { name: '溪谷' })).toBeVisible()
    const metadata = (action: 'read' | 'restore') => page.evaluate(request =>
      window.congRead.library.metadata(request), { bookId: id, action })
    expect(await metadata('read')).toEqual({ ok: true, value: { current, imported } })
    expect(await metadata('restore')).toEqual({ ok: true, value: { current: imported, imported } })
    expect(await readFile(source, 'utf8')).toBe('绕过溪谷，听见松涛。')
  } finally { await app.close() }
})

test('在书架编辑书籍信息和透明封面，移走原图并重启后仍可恢复默认封面和导入值', async ({}, info) => {
  test.setTimeout(60_000)
  const profile = info.outputPath('profile')
  const source = info.outputPath('山路.txt')
  const cover = info.outputPath('封面.png')
  const movedCover = info.outputPath('已移走的封面.png')
  const originalTitle = '山路'
  const title = '溪谷散记'
  const author = '林青'
  const description = '一段沿山路而行的见闻。'
  await mkdir(profile, { recursive: true })
  await writeFile(source, '绕过溪谷，听见松涛。')

  const launch = () => electron.launch({
    executablePath,
    args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source },
  })
  const openEditor = async (page: Page, bookTitle: string) => {
    await page.getByRole('button', { name: `书籍信息《${bookTitle}》`, exact: true }).press('Enter')
    const editor = page.getByRole('dialog', { name: '书籍信息', exact: true })
    await expect(editor).toBeVisible()
    return editor
  }
  const field = (editor: Locator, name: string) => editor.getByRole('textbox', { name, exact: true })
  const action = (editor: Locator, name: string) => editor.getByRole('button', { name, exact: true })
  const expectLoadedImage = async (image: Locator) => {
    await expect(image).toBeVisible()
    await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  }

  const app = await launch()
  try {
    const png = await app.evaluate(({ nativeImage, dialog }, selectedPath) => {
      const width = 48
      const height = 72
      const pixels = Buffer.alloc(width * height * 4)
      for (let y = 12; y < height - 12; y++) {
        for (let x = 8; x < width - 8; x++) {
          pixels.writeUInt32LE(0xff3e8876, (y * width + x) * 4)
        }
      }
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selectedPath] })
      return [...nativeImage.createFromBitmap(pixels, { width, height }).toPNG()]
    }, cover)
    await writeFile(cover, Buffer.from(png))

    const page = await app.firstWindow()
    await page.getByRole('button', { name: '选择 TXT 文件', exact: true }).press('Enter')
    const editor = await openEditor(page, originalTitle)
    await expect(field(editor, '书名')).toHaveValue(originalTitle)
    await field(editor, '书名').fill('取消后的书名')
    await action(editor, '取消').press('Enter')
    await expect(editor).toBeHidden()
    await expect(page.getByRole('heading', { name: originalTitle, exact: true })).toBeVisible()

    await openEditor(page, originalTitle)
    await field(editor, '书名').fill(title)
    await field(editor, '作者').fill(author)
    await field(editor, '简介').fill(description)
    await action(editor, '选择封面').press('Enter')
    await expectLoadedImage(editor.locator('img'))
    await page.screenshot({ path: info.outputPath('metadata.png') })
    await action(editor, '保存').press('Enter')
    await expect(editor).toBeHidden()
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible()
    await expectLoadedImage(page.locator('.book-cover img'))
    expect(await page.locator('.book-cover img').evaluate(element => {
      const image = element as HTMLImageElement
      const canvas = document.createElement('canvas')
      canvas.width = image.naturalWidth
      canvas.height = image.naturalHeight
      const context = canvas.getContext('2d')!
      context.drawImage(image, 0, 0)
      const alpha = (x: number, y: number) => context.getImageData(x, y, 1, 1).data[3]
      return [canvas.width, canvas.height, alpha(0, 0), alpha(111, 147)]
    })).toEqual([222, 294, 0, 255])
  } finally { await app.close() }

  await rename(cover, movedCover)
  const reopened = await launch()
  try {
    const page = await reopened.firstWindow()
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible()
    const shelfImage = page.locator('.book-cover img')
    await expectLoadedImage(shelfImage)
    const editor = await openEditor(page, title)
    await expect(field(editor, '书名')).toHaveValue(title)
    await expect(field(editor, '作者')).toHaveValue(author)
    await expect(field(editor, '简介')).toHaveValue(description)
    await expectLoadedImage(editor.locator('img'))
    await action(editor, '使用默认封面').press('Enter')
    await expect(editor.locator('img')).toHaveCount(0)
    await action(editor, '保存').press('Enter')
    await expect(editor).toBeHidden()
    await expect(shelfImage).toHaveCount(0)
    await expect(page.locator('.book-cover')).toBeVisible()

    await openEditor(page, title)
    await action(editor, '恢复导入值').press('Enter')
    await expect(field(editor, '书名')).toHaveValue(originalTitle)
    await expect(field(editor, '作者')).toHaveValue('')
    await expect(field(editor, '简介')).toHaveValue('')
    await action(editor, '保存').press('Enter')
    await expect(editor).toBeHidden()
    await expect(page.getByRole('heading', { name: originalTitle, exact: true })).toBeVisible()
    await expect(shelfImage).toHaveCount(0)
  } finally { await reopened.close() }
})
