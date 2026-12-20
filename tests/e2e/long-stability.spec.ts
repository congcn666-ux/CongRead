import { expect, test } from '@playwright/test'
import path from 'node:path'
import {
  captureMainSample,
  launchStabilityApp,
  median,
  prepareStabilityFixtures,
  STABILITY_CONFIG,
  waitForBackgroundIdle,
} from './stability-helpers'

test('Q08-01 固定采样频率与三格式夹具，记录空闲初始资源基线', async ({}, info) => {
  test.setTimeout(90_000)
  const profile = info.outputPath('profile')
  const booksDir = info.outputPath('books')
  const { txtPath, epubPath, pdfPath } = await prepareStabilityFixtures(booksDir)

  const { app, page } = await launchStabilityApp(profile)
  try {
    await app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog
    }, [txtPath, epubPath, pdfPath])

    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByText('已导入 3 本，重复 0 本，失败 0 本，取消 0 本。')).toBeVisible({ timeout: 30_000 })
    await page.getByRole('button', { name: '关闭结果' }).click()

    const rendererIdle = await waitForBackgroundIdle(page, STABILITY_CONFIG.settleDurationMs)
    const samples = []
    for (let i = 0; i < STABILITY_CONFIG.baselineSampleCount; i++) {
      samples.push(await captureMainSample(app))
      if (i + 1 < STABILITY_CONFIG.baselineSampleCount) {
        await new Promise(done => setTimeout(done, STABILITY_CONFIG.sampleIntervalMs))
      }
    }

    const baseline = {
      config: STABILITY_CONFIG,
      workingSetMedianKiB: median(samples.map(s => s.workingSetKiB)),
      workingSetMaxKiB: Math.max(...samples.map(s => s.workingSetKiB)),
      mainRssMedianKiB: median(samples.map(s => s.mainRssKiB)),
      mainHeapMedianKiB: median(samples.map(s => s.mainHeapUsedKiB)),
      processCount: samples.at(-1)!.processCount,
      windowCount: samples.at(-1)!.windowCount,
      powerMonitorListeners: {
        suspend: samples.at(-1)!.powerMonitorSuspendListeners,
        resume: samples.at(-1)!.powerMonitorResumeListeners,
        lock: samples.at(-1)!.powerMonitorLockListeners,
        unlock: samples.at(-1)!.powerMonitorUnlockListeners,
      },
      rendererIdle,
    }
    console.log('Q08-01_BASELINE=' + JSON.stringify(baseline))

    expect(baseline.workingSetMedianKiB).toBeGreaterThan(0)
    expect(baseline.windowCount).toBe(1)
    expect(baseline.rendererIdle.activeTaskCount).toBe(0)
    expect(baseline.powerMonitorListeners).toEqual({ suspend: 0, resume: 0, lock: 0, unlock: 0 })
    expect(path.basename(txtPath)).toBe('stability-txt.txt')
  } finally {
    await app.close()
  }
})
