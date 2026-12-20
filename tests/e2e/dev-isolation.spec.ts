import { _electron as electron, expect, test } from '@playwright/test'
import { existsSync } from 'node:fs'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const devElectron = require('electron') as unknown as string

function resolveReleaseLaunch() {
  const packagedExe = process.env.CONGREAD_E2E_RELEASE_BINARY?.trim()
  if (packagedExe && existsSync(packagedExe)) {
    return { executablePath: packagedExe, args: [] as string[], extraEnv: {} as Record<string, string> }
  }
  return { executablePath: devElectron, args: [root], extraEnv: { CONGREAD_E2E_CHANNEL: 'release' } }
}

async function launchChannel(
  channel: 'dev' | 'release',
  appDataRoot: string,
  importPath = '',
) {
  const release = resolveReleaseLaunch()
  const executablePath = channel === 'dev' ? devElectron : release.executablePath
  const args = channel === 'dev' ? [root] : release.args
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== 'CONGREAD_E2E_USER_DATA' && key !== 'ELECTRON_RUN_AS_NODE') {
      env[key] = value
    }
  }
  env.CONGREAD_E2E_MODE = '1'
  env.CONGREAD_E2E_APP_DATA_ROOT = appDataRoot
  env.CONGREAD_E2E_IMPORT_PATH = importPath
  if (channel === 'dev') env.CONGREAD_APP_CHANNEL = 'dev'
  else Object.assign(env, release.extraEnv)
  const app = await electron.launch({ executablePath, args, env })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  return { app, page }
}

test('开发版与正式版隔离数据目录，双向导入后书库互不可见且互不写入', async ({}, info) => {
  const appDataRoot = info.outputPath('isolated-appdata')
  const sourcesDir = info.outputPath('sources')
  await mkdir(appDataRoot, { recursive: true })
  await mkdir(sourcesDir, { recursive: true })

  const devBookPath = path.join(sourcesDir, '开发版独有样书.txt')
  const releaseBookPath = path.join(sourcesDir, '正式版独有样书.txt')
  await writeFile(devBookPath, '第一章 开发分支\n这是仅属于开发版书库的合成正文。', 'utf8')
  await writeFile(releaseBookPath, '第一章 正式发布\n这是仅属于正式版书库的合成正文。', 'utf8')

  const expectedDevDir = path.join(appDataRoot, 'CongRead Dev')
  const expectedReleaseDir = path.join(appDataRoot, 'CongRead')

  // 1) Dev imports its own book; release directory must not be created.
  {
    const { app, page } = await launchChannel('dev', appDataRoot, devBookPath)
    try {
      const userData = await app.evaluate(({ app: electronApp }) => electronApp.getPath('userData'))
      expect(path.resolve(userData)).toBe(path.resolve(expectedDevDir))
      await page.getByRole('button', { name: '选择电子书' }).press('Enter')
      await expect(page.getByRole('button', { name: '打开《开发版独有样书》' })).toBeVisible()
      expect(existsSync(expectedReleaseDir)).toBe(false)
    } finally {
      await app.close()
    }
  }

  // 2) Release starts clean (cannot see dev book) and imports its own book.
  {
    const { app, page } = await launchChannel('release', appDataRoot, releaseBookPath)
    try {
      const userData = await app.evaluate(({ app: electronApp }) => electronApp.getPath('userData'))
      expect(path.resolve(userData)).toBe(path.resolve(expectedReleaseDir))
      const initial = await page.evaluate(() => window.congRead.listBooks())
      expect(initial).toMatchObject({ ok: true, value: [] })
      await page.getByRole('button', { name: '选择电子书' }).press('Enter')
      await expect(page.getByRole('button', { name: '打开《正式版独有样书》' })).toBeVisible()
      await expect(page.getByRole('button', { name: '打开《开发版独有样书》' })).toHaveCount(0)
    } finally {
      await app.close()
    }
  }

  const releaseBooksBeforeDevReopen = (await readdir(path.join(expectedReleaseDir, 'books'))).sort()

  // 3) Reopen dev: still sees only dev book and does not touch release books.
  {
    const { app, page } = await launchChannel('dev', appDataRoot)
    try {
      await expect(page.getByRole('button', { name: '打开《开发版独有样书》' })).toBeVisible()
      await expect(page.getByRole('button', { name: '打开《正式版独有样书》' })).toHaveCount(0)
      const list = await page.evaluate(() => window.congRead.listBooks())
      expect(list).toMatchObject({ ok: true, value: [{ title: '开发版独有样书' }] })
    } finally {
      await app.close()
    }
  }
  expect((await readdir(path.join(expectedReleaseDir, 'books'))).sort()).toEqual(releaseBooksBeforeDevReopen)

  // 4) Reopen release: still sees only release book.
  {
    const { app, page } = await launchChannel('release', appDataRoot)
    try {
      await expect(page.getByRole('button', { name: '打开《正式版独有样书》' })).toBeVisible()
      await expect(page.getByRole('button', { name: '打开《开发版独有样书》' })).toHaveCount(0)
      const list = await page.evaluate(() => window.congRead.listBooks())
      expect(list).toMatchObject({ ok: true, value: [{ title: '正式版独有样书' }] })
    } finally {
      await app.close()
    }
  }
})
