import { _electron as electron, expect, test } from '@playwright/test'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { assertPackagedLaunch, resolveE2eLaunch } from './executable'

const launchTarget = resolveE2eLaunch()
const bookTitle = '卸载保留样书'
const bookEnding = '重装验证终章。'
const bookContent = '海风吹过书桌，旧书签仍然夹在原处。'.repeat(1000) + '\n' + bookEnding

function buildEnv(appDataRoot: string, importPath = ''): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== 'CONGREAD_E2E_USER_DATA' && key !== 'ELECTRON_RUN_AS_NODE') {
      env[key] = value
    }
  }
  env.CONGREAD_E2E_MODE = '1'
  env.CONGREAD_E2E_APP_DATA_ROOT = appDataRoot
  env.CONGREAD_E2E_IMPORT_PATH = importPath
  return env
}

async function seedLibrary(appDataRoot: string, sourceFile: string) {
  await mkdir(path.dirname(sourceFile), { recursive: true })
  await writeFile(sourceFile, bookContent, 'utf8')
  const app = await electron.launch({
    executablePath: launchTarget.executablePath,
    args: [...launchTarget.args],
    env: buildEnv(appDataRoot, sourceFile),
  })
  let closed = false
  app.once('close', () => { closed = true })
  try {
    await assertPackagedLaunch(app, launchTarget)
    const page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    const open = page.getByRole('button', { name: `打开《${bookTitle}》` })
    await expect(open).toBeVisible()
    await open.press('Enter')
    const reader = page.getByTestId('reader-scroll')
    await reader.press('End')
    await expect(reader.getByText(bookEnding)).toBeInViewport()
    const closing = app.waitForEvent('close')
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
    await closing
  } finally {
    if (!closed) await app.close()
  }
}

async function verifyRetainedLibrary(appDataRoot: string) {
  const expectedDirName = launchTarget.packaged ? 'CongRead' : 'CongRead Dev'
  const userDataDir = path.join(appDataRoot, expectedDirName)
  expect(existsSync(path.join(userDataDir, 'congread.sqlite'))).toBe(true)

  const app = await electron.launch({
    executablePath: launchTarget.executablePath,
    args: [...launchTarget.args],
    env: buildEnv(appDataRoot),
  })
  try {
    await assertPackagedLaunch(app, launchTarget)
    const page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    const open = page.getByRole('button', { name: `打开《${bookTitle}》` })
    await expect(open).toBeVisible()
    expect(await page.evaluate(() => window.congRead.listBooks())).toMatchObject({
      ok: true,
      value: [{ title: bookTitle, progress: { anchorOffset: bookContent.length, percentage: 100 } }],
    })
    await open.press('Enter')
    const reader = page.getByTestId('reader-scroll')
    await expect(reader.getByText(bookEnding)).toBeInViewport()
  } finally {
    await app.close()
  }
}

test('卸载重装前后保留独立数据目录中的书库与阅读进度', async ({}, info) => {
  const phase = process.env.CONGREAD_REINSTALL_PHASE?.trim()
  const appDataRoot = process.env.CONGREAD_E2E_APP_DATA_ROOT?.trim() || info.outputPath('reinstall-appdata')
  await mkdir(appDataRoot, { recursive: true })
  const sourceFile = info.outputPath(`${bookTitle}.txt`)

  if (phase === 'seed') {
    await seedLibrary(appDataRoot, sourceFile)
    return
  }
  if (phase === 'verify') {
    await verifyRetainedLibrary(appDataRoot)
    return
  }
  await seedLibrary(appDataRoot, sourceFile)
  await verifyRetainedLibrary(appDataRoot)
})
