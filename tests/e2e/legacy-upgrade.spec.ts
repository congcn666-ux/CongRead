import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { DatabaseSync } from 'node:sqlite'
import { cp, lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DEFAULT_READER_SETTINGS } from '../../src/shared/models'
import { assertPackagedLaunch, resolveE2eLaunch } from './executable'

const projectRoot = path.resolve(__dirname, '../..')
const launchTarget = resolveE2eLaunch()
const packaged = launchTarget.packaged
const fixtureRoot = path.join(projectRoot, 'tests', 'fixtures', 'legacy-0.1.0')
const bookId = '11111111-1111-4111-8111-111111111111'

async function launchApp(userDataPath: string): Promise<{ electronApp: ElectronApplication; page: Page }> {
  const electronApp = await electron.launch({
    executablePath: launchTarget.executablePath,
    args: [...launchTarget.args],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: userDataPath },
  })
  await assertPackagedLaunch(electronApp, launchTarget)
  const page = await electronApp.firstWindow()
  const version = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8')).version
  expect(await electronApp.evaluate(({ app }) => ({
    packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar'), version: app.getVersion(),
  }))).toEqual({ packaged, asar: packaged, version })
  await page.waitForLoadState('domcontentloaded')
  return { electronApp, page }
}

async function seedLegacy010(userDataPath: string): Promise<Map<string, Buffer>> {
  await mkdir(userDataPath, { recursive: true })
  await cp(fixtureRoot, userDataPath, { recursive: true, errorOnExist: true })
  const relativePaths = [
    'library.json',
    'settings.json',
    `books/${bookId}/content.txt`,
  ]
  return new Map(await Promise.all(relativePaths.map(async (relative) => [
    relative,
    await readFile(path.join(userDataPath, relative)),
  ] as const)))
}

async function exists(filename: string): Promise<boolean> {
  try { return (await lstat(filename)).isFile() } catch { return false }
}

test('真实 0.1.0 数据无损迁移、窗口加载后稳定并从 SQLite 重启续读', async ({}, testInfo) => {
  const userDataPath = testInfo.outputPath('legacy-user-data')
  const legacyBytes = await seedLegacy010(userDataPath)
  const stablePath = path.join(userDataPath, 'congread-migration.stable.json')
  let { electronApp, page } = await launchApp(userDataPath)

  await expect(page.getByRole('heading', { name: '旧版迁移样书' })).toBeVisible()
  await expect(page.getByText('已读 55.8%')).toBeVisible()
  await expect.poll(() => exists(stablePath)).toBe(true)
  const firstStable = await readFile(stablePath)
  for (const [relative, bytes] of legacyBytes) expect(await readFile(path.join(userDataPath, relative))).toEqual(bytes)
  expect(await page.evaluate(() => window.congRead.getSettings())).toEqual({
    ok: true, value: { ...DEFAULT_READER_SETTINGS, fontSize: 26 },
  })
  expect(await page.evaluate(() => window.congRead.updateSettings({ themeMode: 'sepia' }))).toEqual({
    ok: true, value: { ...DEFAULT_READER_SETTINGS, fontSize: 26, themeMode: 'sepia' },
  })

  await page.getByRole('button', { name: '打开《旧版迁移样书》' }).click()
  await expect(page.getByText('26', { exact: true })).toBeVisible()
  await page.waitForTimeout(500)
  const reader = page.getByTestId('reader-scroll')
  expect(await reader.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  await reader.evaluate((element) => {
    element.scrollTop = element.scrollHeight
    element.dispatchEvent(new Event('scroll'))
  })
  await expect(page.getByRole('progressbar', { name: '阅读进度' })).toHaveAttribute('aria-valuenow', '100')
  await page.waitForTimeout(1_700)
  await page.getByRole('button', { name: /书架/ }).click()
  await electronApp.close()

  const database = new DatabaseSync(path.join(userDataPath, 'congread.sqlite'), { readOnly: true })
  try {
    expect(database.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    expect(database.prepare('SELECT locator_json AS locator FROM reading_progress WHERE book_id = ?').get(bookId))
      .toEqual({ locator: '{"schemaVersion":1,"format":"txt","offset":627}' })
  } finally {
    database.close()
  }

  ;({ electronApp, page } = await launchApp(userDataPath))
  await expect(page.getByText('已读 100.0%')).toBeVisible()
  expect(await page.evaluate(() => window.congRead.getSettings())).toEqual({
    ok: true, value: { ...DEFAULT_READER_SETTINGS, fontSize: 26, themeMode: 'sepia' },
  })
  await page.getByRole('button', { name: '打开《旧版迁移样书》' }).click()
  await expect(page.getByText('26', { exact: true })).toBeVisible()
  await page.waitForTimeout(500)
  expect(await page.getByTestId('reader-scroll').evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  expect(await readFile(stablePath)).toEqual(firstStable)
  for (const [relative, bytes] of legacyBytes) expect(await readFile(path.join(userDataPath, relative))).toEqual(bytes)
  await electronApp.close()
})

test('旧字号非法时保留其余设置，重启后的正文应用保存的完整排版', async ({}, testInfo) => {
  const userDataPath = testInfo.outputPath('invalid-legacy-font')
  await seedLegacy010(userDataPath)
  const settingsPath = path.join(userDataPath, 'settings.json')
  const original = Buffer.from('{"schemaVersion":1,"reader":{"fontSize":99,"themeMode":"sepia","fontFamily":"思源宋体","contentWidth":900}}\n')
  await writeFile(settingsPath, original)

  const imported = {
    ...DEFAULT_READER_SETTINGS, themeMode: 'sepia', fontFamily: '思源宋体', contentWidth: 900,
  } as const
  const saved = {
    ...imported, fontSize: 22, lineHeight: 2.1, paragraphSpacing: 0.75, textAlign: 'justify',
  } as const
  await test.step('首次启动完成迁移并保存局部设置', async () => {
    const { electronApp, page } = await launchApp(userDataPath)
    try {
      await expect(page.getByRole('heading', { name: '旧版迁移样书' })).toBeVisible()
      await expect.poll(() => exists(path.join(userDataPath, 'congread-migration.stable.json'))).toBe(true)
      expect(await page.evaluate(() => window.congRead.getSettings())).toEqual({ ok: true, value: imported })
      expect(await page.evaluate(() => window.congRead.updateSettings({
        fontSize: 22, lineHeight: 2.1, paragraphSpacing: 0.75, textAlign: 'justify',
      }))).toEqual({ ok: true, value: saved })
      expect(await page.evaluate(() => window.congRead.updateSettings({ contentWidth: 319 }))).toMatchObject({
        ok: false, error: { code: 'INVALID_REQUEST' },
      })
      expect(await readFile(settingsPath)).toEqual(original)
    } finally {
      await electronApp.close()
    }
  })

  const { electronApp, page } = await launchApp(userDataPath)
  try {
    await expect(page.getByRole('heading', { name: '旧版迁移样书' })).toBeVisible()
    expect(await page.evaluate(() => window.congRead.getSettings())).toEqual({ ok: true, value: saved })
    expect(await readFile(settingsPath)).toEqual(original)
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 800))
    await page.getByRole('button', { name: '打开《旧版迁移样书》' }).click()
    const content = page.locator('.reader-content')
    const paragraph = content.locator('.text-block[data-paragraph-end]').first()
    await expect(paragraph).toHaveCSS('font-family', /^"?思源宋体"?, Georgia, /)
    await expect(paragraph).toHaveCSS('font-size', '22px')
    await expect(paragraph).toHaveCSS('line-height', '46.2px')
    await expect(paragraph).toHaveCSS('padding-block-end', '16.5px')
    await expect(paragraph).toHaveCSS('text-align', 'justify')
    await expect(paragraph).toHaveCSS('color', 'rgb(49, 40, 29)')
    await expect(content).toHaveCSS('width', '900px')
    await page.screenshot({ path: testInfo.outputPath('reader-typography-wide.png') })

    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
    await expect.poll(() => content.evaluate((article) => {
      return article.parentElement!.clientWidth - article.getBoundingClientRect().width
    })).toBe(48)
    await page.screenshot({ path: testInfo.outputPath('reader-typography-narrow.png') })
  } finally {
    await electronApp.close()
  }
})

test('故障启动不标 stable 或替换旧数据，修复旧 JSON 后下次启动成功重试', async ({}, testInfo) => {
  const userDataPath = testInfo.outputPath('retry-user-data')
  await seedLegacy010(userDataPath)
  const libraryPath = path.join(userDataPath, 'library.json')
  const broken = Buffer.from('{损坏正文与 Z:\\private\\book.txt')
  await writeFile(libraryPath, broken)

  let { electronApp, page } = await launchApp(userDataPath)
  await expect(page.getByText('无法读取书架，请稍后重试。')).toBeVisible()
  expect(await readFile(libraryPath)).toEqual(broken)
  expect(await exists(path.join(userDataPath, 'congread.sqlite'))).toBe(false)
  expect(await exists(path.join(userDataPath, 'congread-migration.stable.json'))).toBe(false)
  await electronApp.close()

  await cp(path.join(fixtureRoot, 'library.json'), libraryPath, { force: true })
  ;({ electronApp, page } = await launchApp(userDataPath))
  await expect(page.getByRole('heading', { name: '旧版迁移样书' })).toBeVisible()
  await expect.poll(() => exists(path.join(userDataPath, 'congread-migration.stable.json'))).toBe(true)
  await electronApp.close()
})
