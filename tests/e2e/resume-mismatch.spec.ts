import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { epubFixture } from '../fixtures/epub'
import { pdfFixture } from '../fixtures/pdf'

const root = path.resolve(__dirname, '../..')
const shotDir = path.join(root, 'out', 'q22-04')

async function launchApp(profile: string, importPath = ''): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    executablePath: require('electron') as string,
    args: [root],
    env: {
      ...process.env,
      CONGREAD_E2E_MODE: '1',
      CONGREAD_E2E_USER_DATA: profile,
      CONGREAD_E2E_IMPORT_PATH: importPath,
    },
  })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  return { app, page }
}

test('Q22-04 三格式续读失配时保留原记录并提示恢复方式，确认后才更新进度', async ({}, info) => {
  await mkdir(shotDir, { recursive: true })
  const profile = info.outputPath('profile')
  const txtFile = info.outputPath('失配TXT.txt')
  const epubFile = info.outputPath('失配EPUB.epub')
  const pdfFile = info.outputPath('失配PDF.pdf')

  const txtBody = [
    '第一章 晨雾码头',
    '潮水退去之后，木栈道上留下一串细碎的贝壳，远处灯塔的轮廓渐渐清晰。'.repeat(12),
    '',
    '第二章 晚风灯塔',
    '守塔人合上日志，把桌上的铜灯调亮，窗外海面正泛起一层微弱的银光。'.repeat(12),
  ].join('\n')
  await writeFile(txtFile, txtBody, 'utf8')
  await writeFile(epubFile, epubFixture('epub3'))
  await writeFile(pdfFile, pdfFixture('outline'), 'utf8')

  let txtBookId = ''
  let epubBookId = ''
  let pdfBookId = ''

  // 第一轮：导入三本书并写入失配的续读记录，验证打开后显示恢复提示且退出/滚动不覆盖原记录
  for (const [label, file, openLabel] of [
    ['txt', txtFile, '打开《失配TXT》'],
    ['epub', epubFile, '打开《潮声手记》'],
    ['pdf', pdfFile, '打开《失配PDF》'],
  ] as const) {
    const { app, page } = await launchApp(profile, file)
    try {
      await page.getByRole('button', { name: /选择电子书|导入电子书/ }).first().click()
      await page.getByRole('button', { name: openLabel }).waitFor()
      const booksRes = await page.evaluate(() => window.congRead.listBooks())
      expect(booksRes.ok).toBe(true)
      if (!booksRes.ok) throw new Error('listBooks failed')
      if (label === 'txt') {
        txtBookId = booksRes.value.find(b => b.title === '失配TXT')!.id
        const saved = await page.evaluate((bookId) => window.congRead.updateProgress({
          bookId,
          anchorOffset: 24,
          locator: { schemaVersion: 1, format: 'txt', offset: 24, quote: { exact: '已被替换的旧段落句子' } },
        }), txtBookId)
        expect(saved.ok).toBe(true)
      } else if (label === 'epub') {
        epubBookId = booksRes.value.find(b => b.format === 'epub')!.id
        const saved = await page.evaluate((bookId) => window.congRead.updateProgress({
          bookId,
          anchorOffset: 0,
          percentage: 68,
          locator: { schemaVersion: 1, format: 'epub', spineIndex: 9, cfi: 'epubcfi(/6/20!/4/2)', quote: { exact: '旧版失配章节摘录' } },
        }), epubBookId)
        expect(saved.ok).toBe(true)
      } else {
        pdfBookId = booksRes.value.find(b => b.format === 'pdf')!.id
        const saved = await page.evaluate((bookId) => window.congRead.updateProgress({
          bookId,
          anchorOffset: 0,
          percentage: 82,
          locator: { schemaVersion: 1, format: 'pdf', pageIndex: 8, y: 0.4, quote: { exact: '旧版第 9 页摘录' } },
        }), pdfBookId)
        expect(saved.ok).toBe(true)
      }
    } finally {
      await app.close()
    }
  }

  // 第二轮冷重启：分别打开 TXT / EPUB / PDF，验证提示、视觉截图与原记录防覆盖保护
  const second = await launchApp(profile)
  try {
    const { app, page } = second

    // 1. TXT 失配：标准宽窗浅色 + 深色 + 760px 窄窗截图，并验证滚动后返回书架不覆盖原记录
    await page.getByRole('button', { name: '打开《失配TXT》' }).click()
    const banner = page.getByTestId('resume-mismatch-banner')
    await expect(banner).toBeVisible()
    await expect(banner).toHaveAttribute('role', 'alert')
    await expect(banner).toContainText('已保留原记录')
    await expect(banner).toContainText('已被替换的旧段落句子')
    await page.screenshot({ path: path.join(shotDir, 'txt-light.png') })

    // 切换深色主题截图核验对比度
    await page.getByRole('button', { name: '主题' }).click()
    const themeDialog = page.getByRole('dialog', { name: '阅读主题' })
    await themeDialog.getByRole('radio', { name: '深色' }).click()
    await themeDialog.getByRole('button', { name: '关闭', exact: true }).click()
    await page.screenshot({ path: path.join(shotDir, 'txt-dark.png') })
    await page.getByRole('button', { name: '主题' }).click()
    await themeDialog.getByRole('radio', { name: '浅色' }).click()
    await themeDialog.getByRole('button', { name: '关闭', exact: true }).click()

    // 760px 窄窗截图核验换行不截断
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(760, 720))
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(760)
    await page.screenshot({ path: path.join(shotDir, 'txt-narrow.png') })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(1180, 760))

    // 滚动并直接返回书架：原记录必须原封不动保留
    await page.getByTestId('reader-scroll').evaluate(el => { el.scrollTop = el.scrollHeight })
    await page.getByRole('button', { name: '书架', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'CongRead', exact: true })).toBeVisible()

    // 2. EPUB 失配：验证提示、截图、点击“暂不覆盖”后返回书架仍保留原记录
    await page.getByRole('button', { name: '打开《潮声手记》' }).click()
    await expect(banner).toBeVisible()
    await expect(banner).toContainText('第 10 节')
    await expect(banner).toContainText('旧版失配章节摘录')
    await page.screenshot({ path: path.join(shotDir, 'epub-mismatch.png') })
    await banner.getByRole('button', { name: '暂不覆盖' }).click()
    await expect(banner).toHaveCount(0)
    await page.getByRole('button', { name: '书架', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'CongRead', exact: true })).toBeVisible()

    // 3. PDF 失配：验证停在第 1 页、显示原第 9 页信息、截图，直接返回书架仍保留原记录
    await page.getByRole('button', { name: '打开《失配PDF》' }).click()
    await expect(page.getByTestId('pdf-page-indicator')).toHaveText('第 1 / 3 页')
    await expect(page.getByLabel('第 1 页', { exact: true })).toHaveAttribute('data-render-status', 'rendered')
    await expect(banner).toBeVisible()
    await expect(banner).toContainText('第 9 页')
    await expect(banner).toContainText('旧版第 9 页摘录')
    await page.screenshot({ path: path.join(shotDir, 'pdf-mismatch.png') })
    await page.getByRole('button', { name: '书架', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'CongRead', exact: true })).toBeVisible()
  } finally {
    await second.app.close()
  }

  // 第三轮冷重启：确认三本书的原记录完全未被覆盖，并验证恢复入口与确认覆盖闭环
  const third = await launchApp(profile)
  try {
    const { page } = third
    const books = await page.evaluate(() => window.congRead.listBooks())
    expect(books.ok).toBe(true)
    if (!books.ok) throw new Error('listBooks failed')

    expect(books.value.find(b => b.id === txtBookId)?.progress).toMatchObject({
      anchorOffset: 24,
      locator: { format: 'txt', offset: 24, quote: { exact: '已被替换的旧段落句子' } },
    })
    expect(books.value.find(b => b.id === epubBookId)?.progress).toMatchObject({
      percentage: 68,
      locator: { format: 'epub', spineIndex: 9, cfi: 'epubcfi(/6/20!/4/2)', quote: { exact: '旧版失配章节摘录' } },
    })
    expect(books.value.find(b => b.id === pdfBookId)?.progress).toMatchObject({
      percentage: 82,
      locator: { format: 'pdf', pageIndex: 8, y: 0.4, quote: { exact: '旧版第 9 页摘录' } },
    })

    // 在 TXT 中验证“打开目录”“搜索正文”“从当前位置继续”恢复动作
    await page.getByRole('button', { name: '打开《失配TXT》' }).click()
    const banner = page.getByTestId('resume-mismatch-banner')
    await expect(banner).toBeVisible()
    await banner.getByRole('button', { name: '打开目录' }).click()
    await expect(page.getByRole('button', { name: '目录', exact: true })).toHaveAttribute('aria-expanded', 'true')
    await banner.getByRole('button', { name: '搜索正文' }).click()
    await expect(page.getByRole('button', { name: '搜索', exact: true })).toHaveAttribute('aria-expanded', 'true')
    await banner.getByRole('button', { name: '从当前位置继续' }).click()
    await expect(banner).toHaveCount(0)
    await page.getByRole('button', { name: '书架', exact: true }).click()

    await expect.poll(() => page.evaluate(() => window.congRead.listBooks())).toMatchObject({
      ok: true,
      value: expect.arrayContaining([
        expect.objectContaining({
          id: txtBookId,
          progress: expect.objectContaining({ anchorOffset: 0 }),
        }),
      ]),
    })

    // 在 PDF 中验证点击“从当前位置继续”后更新为第 1 页且再次打开不再失配
    await page.getByRole('button', { name: '打开《失配PDF》' }).click()
    await expect(banner).toBeVisible()
    await banner.getByRole('button', { name: '从当前位置继续' }).click()
    await expect(banner).toHaveCount(0)
    await page.getByRole('button', { name: '书架', exact: true }).click()
    await expect.poll(() => page.evaluate(() => window.congRead.listBooks())).toMatchObject({
      ok: true,
      value: expect.arrayContaining([
        expect.objectContaining({
          id: pdfBookId,
          progress: expect.objectContaining({
            locator: expect.objectContaining({ format: 'pdf', pageIndex: 0 }),
          }),
        }),
      ]),
    })
  } finally {
    await third.app.close()
  }
})
