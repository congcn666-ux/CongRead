import { _electron as electron, expect, test } from '@playwright/test'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const devElectron = require('electron') as unknown as string

test('开发版默认关闭自动更新且不产生任何外部更新请求', async ({}, info) => {
  const app = await electron.launch({
    executablePath: devElectron,
    args: [root],
    env: {
      ...process.env,
      CONGREAD_E2E_MODE: '1',
      CONGREAD_E2E_USER_DATA: info.outputPath('dev-updates-data'),
    },
  })
  try {
    // Observe every outbound HTTP(S) request from Chromium/Electron net stack.
    await app.evaluate(({ session }) => {
      const requests: string[] = []
      ;(globalThis as unknown as { __congreadOutbound?: string[] }).__congreadOutbound = requests
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
        requests.push(details.url)
        callback({ cancel: true })
      })
    })
    const page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    await expect(page.getByRole('button', { name: '选择电子书' })).toBeVisible()

    // Dev build defaults auto-update check-on-startup to false.
    const settings = await page.evaluate(() => window.congRead.updates.settings({ action: 'read' }))
    expect(settings).toEqual({ ok: true, value: { checkOnStartup: false } })

    // Both startup and user checks stay disabled without network traffic.
    const startupCheck = await page.evaluate(() => window.congRead.updates.check({ initiatedBy: 'startup' }))
    expect(startupCheck).toMatchObject({ ok: true, value: { state: 'disabled', release: null } })
    const userCheck = await page.evaluate(() => window.congRead.updates.check({ initiatedBy: 'user' }))
    expect(userCheck).toMatchObject({ ok: true, value: { state: 'disabled', release: null } })

    // Clicking the toolbar update button stays disabled/idle and issues zero network requests.
    await page.getByRole('button', { name: '检查更新' }).press('Enter')
    const prompt = await page.evaluate(() => window.congRead.updates.prompt())
    expect(prompt).toMatchObject({ ok: true, value: { release: null, status: { phase: 'idle' } } })

    const outbound = await app.evaluate(() =>
      (globalThis as unknown as { __congreadOutbound?: string[] }).__congreadOutbound ?? [])
    expect(outbound).toEqual([])
  } finally {
    await app.close()
  }
})
