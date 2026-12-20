import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged
  ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe')
  : (require('electron') as string)

async function launchApp(profile: string, importPath = ''): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    executablePath,
    args: packaged ? [] : [root],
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

test('Q25-02 保存全局主题、六项排版与翻页模式，冷重启后跨书继承恢复', async ({}, info) => {
  const profile = info.outputPath('profile')
  const fileA = info.outputPath('全局样书甲.txt')
  const fileB = info.outputPath('全局样书乙.txt')
  const shotDir = path.join(root, 'out', 'q25-02')
  await mkdir(info.outputDir, { recursive: true })
  await mkdir(shotDir, { recursive: true })
  await writeFile(fileA, `第一章 甲书启航\n\n${'海风吹拂着石堤与木栈桥，远处渔灯在夜色里微明。\n\n'.repeat(60)}`, 'utf8')
  await writeFile(fileB, `第一章 乙书晨岸\n\n${'清晨雾气渐散，渡口铜钟在静水间轻轻回响。\n\n'.repeat(60)}`, 'utf8')

  for (const [file, openLabel] of [[fileA, '打开《全局样书甲》'], [fileB, '打开《全局样书乙》']] as const) {
    const { app, page } = await launchApp(profile, file)
    try {
      await page.getByRole('button', { name: /选择电子书|导入电子书/ }).first().click()
      await page.getByRole('button', { name: openLabel }).waitFor()
    } finally {
      await app.close()
    }
  }

  // 第一轮：在甲书中保存全局主题（护眼）+ 全 6 项全局排版 + 全局左右分页
  const first = await launchApp(profile)
  try {
    const { page } = first
    await page.getByRole('button', { name: '打开《全局样书甲》' }).click()
    await page.getByRole('button', { name: '主题' }).click()
    await page.getByRole('radio', { name: '护眼' }).click()
    await page.getByRole('button', { name: '关闭' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'sepia')

    await page.getByRole('button', { name: '排版', exact: true }).click()
    const panel = page.getByRole('region', { name: '正文排版' })
    await panel.getByLabel('字体').fill('Georgia')
    await panel.getByLabel('字号').fill('24')
    await panel.getByLabel('行高').fill('2.1')
    await panel.getByLabel('段距').fill('1.4')
    await panel.getByLabel('正文宽度').fill('640')
    await panel.getByLabel('对齐方式').selectOption('justify')
    await panel.getByRole('button', { name: '保存', exact: true }).click()
    await expect(panel).toBeHidden()

    await page.getByRole('button', { name: '排版', exact: true }).click()
    await panel.getByRole('radio', { name: '左右分页' }).click()
    await expect(panel.getByRole('radio', { name: '左右分页' })).toHaveAttribute('aria-checked', 'true')
    await page.screenshot({ path: path.join(shotDir, 'before-restart.png') })
  } finally {
    await first.app.close()
  }

  // 第二轮冷重启：核对全局设置持久化并在甲、乙两本书中一致生效
  const second = await launchApp(profile)
  try {
    const { page } = second
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'sepia')
    const saved = await page.evaluate(() => window.congRead.getSettings())
    expect(saved).toMatchObject({
      ok: true,
      value: {
        themeMode: 'sepia',
        fontFamily: 'Georgia',
        fontSize: 24,
        lineHeight: 2.1,
        paragraphSpacing: 1.4,
        contentWidth: 640,
        textAlign: 'justify',
        readingMode: 'paged',
      },
    })

    for (const [openLabel, shotName] of [
      ['打开《全局样书甲》', 'after-restart-book-a.png'],
      ['打开《全局样书乙》', 'after-restart-book-b.png'],
    ] as const) {
      await page.getByRole('button', { name: openLabel }).click()
      const article = page.locator('article.reader-content')
      await expect(article).toBeVisible()
      const vars = await article.evaluate(el => ({
        fontFamily: el.style.getPropertyValue('--reader-font-family'),
        fontSize: el.style.getPropertyValue('--reader-font-size'),
        lineHeight: el.style.getPropertyValue('--reader-line-height'),
        paragraphSpacing: el.style.getPropertyValue('--reader-paragraph-spacing'),
        contentWidth: el.style.getPropertyValue('--reader-content-width'),
        textAlign: el.style.getPropertyValue('--reader-text-align'),
      }))
      expect(vars.fontFamily).toContain('"Georgia"')
      expect(vars.fontSize).toBe('24px')
      expect(vars.lineHeight).toBe('2.1')
      expect(vars.paragraphSpacing).toBe('1.4em')
      expect(vars.contentWidth).toBe('640px')
      expect(vars.textAlign).toBe('justify')
      await expect(page.getByTestId('reader-page-footer')).toBeVisible()
      await page.screenshot({ path: path.join(shotDir, shotName) })
      await page.getByRole('button', { name: '书架', exact: true }).click()
    }
  } finally {
    await second.app.close()
  }
})

test('Q25-03 单书翻页模式与字体覆盖仅作用于当前书，不影响其他书且冷重启后保持隔离', async ({}, info) => {
  const profile = info.outputPath('profile')
  const fileA = info.outputPath('独立样书甲.txt')
  const fileB = info.outputPath('独立样书乙.txt')
  const shotDir = path.join(root, 'out', 'q25-03')
  await mkdir(info.outputDir, { recursive: true })
  await mkdir(shotDir, { recursive: true })
  await writeFile(fileA, `第一章 甲书独立排版\n\n${'海面雾气散去，灯塔在礁石尽头静静伫立。\n\n'.repeat(60)}`, 'utf8')
  await writeFile(fileB, `第一章 乙书继承全局\n\n${'山谷间松风阵阵，溪水沿着石阶缓步流淌。\n\n'.repeat(60)}`, 'utf8')

  for (const [file, openLabel] of [[fileA, '打开《独立样书甲》'], [fileB, '打开《独立样书乙》']] as const) {
    const { app, page } = await launchApp(profile, file)
    try {
      await page.getByRole('button', { name: /选择电子书|导入电子书/ }).first().click()
      await page.getByRole('button', { name: openLabel }).waitFor()
    } finally {
      await app.close()
    }
  }

  // 第一轮：先保存全局默认（字体 Georgia、字号 18、纵向滚动），再为甲书单独覆盖（字体 KaiTi、字号 26、左右分页）
  const first = await launchApp(profile)
  try {
    const { page } = first
    await page.getByRole('button', { name: '打开《独立样书甲》' }).click()
    await page.getByRole('button', { name: '排版', exact: true }).click()
    const panel = page.getByRole('region', { name: '正文排版' })
    await panel.getByLabel('字体').fill('Georgia')
    await panel.getByLabel('字号').fill('18')
    await panel.getByRole('button', { name: '保存', exact: true }).click()
    await expect(panel).toBeHidden()

    await page.getByRole('button', { name: '排版', exact: true }).click()
    await panel.getByRole('radio', { name: '仅本书' }).click()
    await panel.getByLabel('字体').fill('KaiTi')
    await panel.getByLabel('字号').fill('26')
    await panel.getByRole('button', { name: '保存', exact: true }).click()
    await expect(panel).toBeHidden()

    await page.getByRole('button', { name: '排版', exact: true }).click()
    await panel.getByRole('radio', { name: '仅本书' }).click()
    await panel.getByRole('radio', { name: '左右分页' }).click()
    await expect(panel.getByText('本书已使用独立偏好，优先于全局默认。')).toBeVisible()
    await expect(page.getByTestId('reader-page-footer')).toBeVisible()
    await page.screenshot({ path: path.join(shotDir, 'book-a-override.png') })
    await page.getByRole('button', { name: '书架', exact: true }).click()

    // 打开乙书核对完全不受甲书单书覆盖影响
    await page.getByRole('button', { name: '打开《独立样书乙》' }).click()
    const articleB = page.locator('article.reader-content')
    await expect(articleB).toBeVisible()
    expect(await articleB.evaluate(el => el.style.getPropertyValue('--reader-font-family'))).toContain('"Georgia"')
    expect(await articleB.evaluate(el => el.style.getPropertyValue('--reader-font-size'))).toBe('18px')
    await expect(page.getByTestId('reader-page-footer')).toHaveCount(0)
    await page.screenshot({ path: path.join(shotDir, 'book-b-global.png') })
  } finally {
    await first.app.close()
  }

  // 第二轮冷重启：核对甲书保留单书覆盖、乙书保留全局默认
  const second = await launchApp(profile)
  try {
    const { page } = second
    await page.getByRole('button', { name: '打开《独立样书甲》' }).click()
    const articleA = page.locator('article.reader-content')
    await expect(articleA).toBeVisible()
    expect(await articleA.evaluate(el => el.style.getPropertyValue('--reader-font-family'))).toContain('"KaiTi"')
    expect(await articleA.evaluate(el => el.style.getPropertyValue('--reader-font-size'))).toBe('26px')
    await expect(page.getByTestId('reader-page-footer')).toBeVisible()
    await page.getByRole('button', { name: '书架', exact: true }).click()

    await page.getByRole('button', { name: '打开《独立样书乙》' }).click()
    const articleB = page.locator('article.reader-content')
    await expect(articleB).toBeVisible()
    expect(await articleB.evaluate(el => el.style.getPropertyValue('--reader-font-family'))).toContain('"Georgia"')
    expect(await articleB.evaluate(el => el.style.getPropertyValue('--reader-font-size'))).toBe('18px')
    await expect(page.getByTestId('reader-page-footer')).toHaveCount(0)
  } finally {
    await second.app.close()
  }
})

test('Q25-04 重置单书偏好后立即恢复继承全局，且后续全局变更与冷重启持续同步跟随', async ({}, info) => {
  const profile = info.outputPath('profile')
  const file = info.outputPath('重置继承样书.txt')
  const shotDir = path.join(root, 'out', 'q25-04')
  await mkdir(info.outputDir, { recursive: true })
  await mkdir(shotDir, { recursive: true })
  await writeFile(file, `第一章 归航\n\n${'长堤风静，远处灯塔照亮归港航道。\n\n'.repeat(60)}`, 'utf8')

  const first = await launchApp(profile, file)
  try {
    const { page } = first
    await page.getByRole('button', { name: '选择电子书' }).click()
    await page.getByRole('button', { name: '打开《重置继承样书》' }).click()

    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok || !books.value.length) throw new Error('导入失败')
    const bookId = books.value[0]!.id

    // 1. 设置全局默认 Georgia / 19px / 纵向滚动，再设置单书覆盖 KaiTi / 28px / 左右分页
    await page.getByRole('button', { name: '排版', exact: true }).click()
    const panel = page.getByRole('region', { name: '正文排版' })
    await panel.getByLabel('字体').fill('Georgia')
    await panel.getByLabel('字号').fill('19')
    await panel.getByRole('button', { name: '保存', exact: true }).click()
    await expect(panel).toBeHidden()

    await page.getByRole('button', { name: '排版', exact: true }).click()
    await panel.getByRole('radio', { name: '仅本书' }).click()
    await panel.getByLabel('字体').fill('KaiTi')
    await panel.getByLabel('字号').fill('28')
    await panel.getByRole('button', { name: '保存', exact: true }).click()
    await expect(panel).toBeHidden()

    await page.getByRole('button', { name: '排版', exact: true }).click()
    await panel.getByRole('radio', { name: '仅本书' }).click()
    await panel.getByRole('radio', { name: '左右分页' }).click()
    await expect(page.getByTestId('reader-page-footer')).toBeVisible()

    // 2. 点击“恢复继承全局”：单书覆盖清空，立即恢复 Georgia / 19px / 纵向滚动
    await panel.getByRole('button', { name: '恢复继承全局', exact: true }).click()
    await expect(panel.getByText('本书已使用独立偏好，优先于全局默认。')).toHaveCount(0)
    const article = page.locator('article.reader-content')
    await expect.poll(() => article.evaluate(el => el.style.getPropertyValue('--reader-font-family'))).toContain('"Georgia"')
    await expect.poll(() => article.evaluate(el => el.style.getPropertyValue('--reader-font-size'))).toBe('19px')
    await expect(page.getByTestId('reader-page-footer')).toHaveCount(0)
    expect(await page.evaluate(id => window.congRead.getBookPreferences(id), bookId)).toEqual({ ok: true, value: null })
    await page.screenshot({ path: path.join(shotDir, 'after-reset.png') })

    // 3. 修改全局默认为 22px + 左右分页，验证该书持续同步继承
    await panel.getByRole('radio', { name: '全局默认' }).click()
    await panel.getByLabel('字号').fill('22')
    await panel.getByRole('button', { name: '保存', exact: true }).click()
    await expect(panel).toBeHidden()
    await page.getByRole('button', { name: '排版', exact: true }).click()
    await panel.getByRole('radio', { name: '左右分页' }).click()
    await expect.poll(() => article.evaluate(el => el.style.getPropertyValue('--reader-font-size'))).toBe('22px')
    await expect(page.getByTestId('reader-page-footer')).toBeVisible()
  } finally {
    await first.app.close()
  }

  // 4. 冷重启后依然保持继承新全局（22px + 左右分页，无单书覆盖）
  const second = await launchApp(profile)
  try {
    const { page } = second
    await page.getByRole('button', { name: '打开《重置继承样书》' }).click()
    const article = page.locator('article.reader-content')
    await expect(article).toBeVisible()
    expect(await article.evaluate(el => el.style.getPropertyValue('--reader-font-family'))).toContain('"Georgia"')
    expect(await article.evaluate(el => el.style.getPropertyValue('--reader-font-size'))).toBe('22px')
    await expect(page.getByTestId('reader-page-footer')).toBeVisible()
  } finally {
    await second.app.close()
  }
})

test('Q25-05 连续切换主题、单书字号宽度、左右分页与重置继承，原句位置持续保持可见', async ({}, info) => {
  const profile = info.outputPath('profile')
  const file = info.outputPath('偏好位置保持样书.txt')
  const shotDir = path.join(root, 'out', 'q25-05')
  const marker = '【偏好锚点原句】潮水退去后露出青石阶上的潮汐刻痕。'
  const filler = '海风沿着长堤轻轻吹过，灯塔的微光落在深蓝色海面上。\n\n'.repeat(65)
  const text = `第一章 前段\n\n${filler}${marker}\n\n${filler}`
  await mkdir(info.outputDir, { recursive: true })
  await mkdir(shotDir, { recursive: true })
  await writeFile(file, text, 'utf8')

  const { app, page } = await launchApp(profile, file)
  try {
    await page.getByRole('button', { name: '选择电子书' }).click()
    await page.getByRole('button', { name: '打开《偏好位置保持样书》' }).waitFor()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok || !books.value.length) throw new Error('导入失败')
    const anchorOffset = text.indexOf(marker)
    expect(anchorOffset).toBeGreaterThan(1500)
    expect(await page.evaluate(
      ({ bookId, anchorOffset }) => window.congRead.updateProgress({ bookId, anchorOffset }),
      { bookId: books.value[0]!.id, anchorOffset },
    )).toMatchObject({ ok: true })

    await page.getByRole('button', { name: '打开《偏好位置保持样书》' }).click()
    const scroll = page.getByTestId('reader-scroll')
    const anchorRow = scroll.getByText(marker, { exact: true })
    const topOffset = () => anchorRow.evaluate((el) => {
      const container = el.closest('[data-testid="reader-scroll"]')!
      const textNode = el.firstChild
      if (textNode instanceof Text && textNode.length > 0) {
        const range = document.createRange()
        range.setStart(textNode, 0)
        range.setEnd(textNode, 1)
        return Math.abs(range.getBoundingClientRect().top - container.getBoundingClientRect().top)
      }
      return Math.abs(el.getBoundingClientRect().top - container.getBoundingClientRect().top)
    })

    await expect(anchorRow).toBeInViewport({ timeout: 10_000 })
    await expect.poll(topOffset).toBeLessThan(12)

    // 1. 切换深色主题，原句位置保持不变
    await page.getByRole('button', { name: '主题' }).click()
    await page.getByRole('radio', { name: '深色' }).click()
    await page.getByRole('button', { name: '关闭' }).click()
    await expect(anchorRow).toBeInViewport()
    await expect.poll(topOffset).toBeLessThan(12)

    // 2. 设置单书覆盖（楷体 / 26px / 560px 宽度），重排后原句首字仍在视口顶部附近
    await page.getByRole('button', { name: '排版', exact: true }).click()
    const panel = page.getByRole('region', { name: '正文排版' })
    await panel.getByRole('radio', { name: '仅本书' }).click()
    await panel.getByLabel('字体').fill('KaiTi')
    await panel.getByLabel('字号').fill('26')
    await panel.getByLabel('正文宽度').fill('560')
    await panel.getByRole('button', { name: '保存', exact: true }).click()
    await expect(panel).toBeHidden()
    await expect(anchorRow).toBeInViewport({ timeout: 10_000 })
    await expect.poll(topOffset).toBeLessThan(4)
    await page.screenshot({ path: path.join(shotDir, 'after-book-override.png') })

    // 3. 切换为单书左右分页模式，原句首字位于当前分页视口内完整可见
    await page.getByRole('button', { name: '排版', exact: true }).click()
    await panel.getByRole('radio', { name: '仅本书' }).click()
    await panel.getByRole('radio', { name: '左右分页' }).click()
    await expect(page.getByTestId('reader-page-footer')).toBeVisible()
    await expect(anchorRow).toBeInViewport({ timeout: 10_000 })
    await expect.poll(() => anchorRow.evaluate((el) => {
      const container = el.closest('[data-testid="reader-scroll"]')!
      const cRect = container.getBoundingClientRect()
      const textNode = el.firstChild
      const rRect = textNode instanceof Text && textNode.length > 0
        ? (() => {
            const range = document.createRange()
            range.setStart(textNode, 0)
            range.setEnd(textNode, Math.min(textNode.length, 6))
            return range.getBoundingClientRect()
          })()
        : el.getBoundingClientRect()
      return rRect.top >= cRect.top - 2 && rRect.bottom <= cRect.bottom + 2
    }), { timeout: 10_000 }).toBe(true)
    await page.screenshot({ path: path.join(shotDir, 'after-paged-mode.png') })

    // 4. 点击“恢复继承全局”（回到默认字体 20px / 760px / 纵向滚动），原句首字仍停留在视口顶部
    await panel.getByRole('button', { name: '恢复继承全局', exact: true }).click()
    await expect(page.getByTestId('reader-page-footer')).toHaveCount(0)
    await expect(anchorRow).toBeInViewport({ timeout: 10_000 })
    await expect.poll(topOffset).toBeLessThan(4)
    await page.screenshot({ path: path.join(shotDir, 'after-reset-position.png') })
  } finally {
    await app.close()
  }
})
