import { _electron as electron, expect, test } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assertPackagedLaunch, resolveE2eLaunch } from './executable'

const launchTarget = resolveE2eLaunch()

test('干净用户环境首次启动时使用独立书库目录并初始化健康空书架', async ({}, info) => {
  const appDataRoot = info.outputPath('clean-user-appdata')
  await mkdir(appDataRoot, { recursive: true })
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== 'CONGREAD_E2E_USER_DATA' && key !== 'ELECTRON_RUN_AS_NODE') {
      env[key] = value
    }
  }
  env.CONGREAD_E2E_MODE = '1'
  env.CONGREAD_E2E_APP_DATA_ROOT = appDataRoot

  const app = await electron.launch({
    executablePath: launchTarget.executablePath,
    args: [...launchTarget.args],
    env,
  })
  const expectedDirName = launchTarget.packaged ? 'CongRead' : 'CongRead Dev'
  const expectedUserData = path.join(appDataRoot, expectedDirName)
  try {
    await assertPackagedLaunch(app, launchTarget)
    const page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')

    await expect(page.getByRole('heading', { name: '书架还是空的' })).toBeVisible()
    await expect(page.getByRole('button', { name: '选择电子书' })).toBeVisible()
    expect(await page.evaluate(() => window.congRead.listBooks())).toEqual({ ok: true, value: [] })

    const actual = await app.evaluate(({ app: electronApp, BrowserWindow }) => ({
      appName: electronApp.getName(),
      windowTitle: BrowserWindow.getAllWindows()[0]!.getTitle(),
      userData: electronApp.getPath('userData'),
    }))
    expect(actual.appName).toBe(expectedDirName)
    expect(actual.windowTitle).toBe(expectedDirName)
    expect(path.resolve(actual.userData)).toBe(path.resolve(expectedUserData))
  } finally {
    await app.close()
  }

  const db = new DatabaseSync(path.join(expectedUserData, 'congread.sqlite'), { readOnly: true })
  try {
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
  } finally {
    db.close()
  }
})
