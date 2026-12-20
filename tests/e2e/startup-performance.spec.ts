import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { _electron as electron, expect, test } from '@playwright/test'
import { assertPackagedLaunch, resolveE2eLaunch } from './executable'

const target = resolveE2eLaunch()
const first = '天光落在安静的海湾，渔船沿堤岸缓缓驶入港口。'
const text = first + '\n' + Array.from({ length: 16000 }, (_, i) =>
  `第${i + 1}段。海风翻动书页，远处的灯塔在暮色中亮起。`).join('\n')

test('空白配置启动、已有书库重启与首次和重复开书均能显示样书正文', async ({}, info) => {
  const profile = info.outputPath('profile')
  const source = info.outputPath('海湾样本.txt')
  await mkdir(profile, { recursive: true })
  await writeFile(source, text)
  const env = { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source }
  const rounds = []
  for (const fresh of [true, false]) {
    const start = performance.now()
    const app = await electron.launch({ executablePath: target.executablePath, args: [...target.args], env })
    try {
      const page = await app.firstWindow()
      const open = page.getByRole('button', { name: '打开《海湾样本》' })
      const choose = page.getByRole('button', { name: '选择电子书' })
      await (fresh ? choose : open).waitFor({ state: 'visible' })
      const startupMs = Math.round(performance.now() - start)
      await assertPackagedLaunch(app, target)
      if (fresh) await choose.press('Enter')
      await expect(open).toBeVisible()
      if (!fresh) await page.screenshot({ path: info.outputPath('shelf.png') })
      const openMs = []
      for (let i = 0; i < 2; i++) {
        const begin = performance.now()
        await open.press('Enter')
        const line = page.getByTestId('reader-scroll').getByText(first, { exact: true })
        await line.waitFor({ state: 'visible' })
        await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
        openMs.push(Math.round(performance.now() - begin))
        await expect(line).toBeInViewport()
        if (!fresh && i === 1) await page.screenshot({ path: info.outputPath('reader.png') })
        await page.getByRole('button', { name: '书架', exact: true }).press('Enter')
        await expect(open).toBeVisible()
      }
      rounds.push({ fresh, startupMs, openMs })
    } finally { await app.close() }
  }
  console.log(JSON.stringify({ packaged: target.packaged, bytes: Buffer.byteLength(text),
    sha256: createHash('sha256').update(text).digest('hex'), rounds }))
})
