import { _electron as electron, expect, test } from '@playwright/test'
import { assertPackagedLaunch, resolveE2eLaunch } from './executable'

const launchTarget = resolveE2eLaunch()

test('开发版与正式版在真实启动时使用独立应用名和窗口标题，不被页面 title 覆盖', async ({}, info) => {
  const app = await electron.launch({
    executablePath: launchTarget.executablePath,
    args: [...launchTarget.args],
    env: {
      ...process.env,
      CONGREAD_E2E_MODE: '1',
      CONGREAD_E2E_USER_DATA: info.outputPath('user-data'),
    },
  })
  try {
    await assertPackagedLaunch(app, launchTarget)
    const page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    await expect(page.getByRole('button', { name: '选择电子书' })).toBeVisible()

    const expectedName = launchTarget.packaged ? 'CongRead' : 'CongRead Dev'
    const actual = await app.evaluate(({ app: electronApp, BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]!
      return {
        appName: electronApp.getName(),
        windowTitle: win.getTitle(),
      }
    })
    expect(actual).toEqual({
      appName: expectedName,
      windowTitle: expectedName,
    })
  } finally {
    await app.close()
  }
})
