import { mkdir, writeFile } from 'node:fs/promises'
import { _electron as electron, expect, test } from '@playwright/test'
import { assertPackagedLaunch, resolveE2eLaunch } from './executable'
import { first, text } from './performance-sample'

test('长文连续滚动和分页都有正文，记录 Electron 进程工作集', async ({}, info) => {
  const profile = info.outputPath('profile')
  const source = info.outputPath('海湾样本.txt')
  await mkdir(profile, { recursive: true })
  await writeFile(source, text)
  const target = resolveE2eLaunch()
  const app = await electron.launch({
    executablePath: target.executablePath, args: [...target.args],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source },
  })
  try {
    await assertPackagedLaunch(app, target)
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '选择电子书' }).waitFor()
    const sampler = await app.evaluateHandle(({ app }) => {
      const samples: number[] = []
      const sample = () => {
        const processes = app.getAppMetrics()
        samples.push(processes.reduce((sum, entry) => sum + entry.memory.workingSetSize, 0))
      }
      sample()
      const timer = setInterval(sample, 50)
      return () => { clearInterval(timer); return samples }
    })
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    await page.getByRole('button', { name: '打开《海湾样本》' }).press('Enter')
    const reader = page.getByTestId('reader-scroll')
    await expect(reader.getByText(first, { exact: true })).toBeInViewport()
    await page.screenshot({ path: info.outputPath('before-scroll.png') })
    const next = page.getByRole('button', { name: '下一页', exact: true })
    const measure = async (paged: boolean) => {
      const times = []
      for (let i = 0; i < 10; i++) {
        const before = await reader.evaluate(el => el.scrollTop)
        const start = performance.now()
        if (paged) await next.press('Enter')
        else await reader.press('PageDown')
        await page.waitForFunction(top => {
          const el = document.querySelector('[data-testid="reader-scroll"]')
          if (!el || el.scrollTop <= top) return false
          const box = el.getBoundingClientRect()
          return Array.from(el.querySelectorAll('.text-block')).some(row => {
            const rect = row.getBoundingClientRect()
            return rect.top >= box.top && rect.bottom <= box.bottom && row.textContent?.includes('海风翻动书页')
          })
        }, before)
        await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
        times.push(Math.round(performance.now() - start))
      }
      return times
    }
    const scrollMs = await measure(false)
    await page.getByRole('button', { name: '排版', exact: true }).press('Enter')
    await page.getByRole('radio', { name: '左右分页' }).press('Enter')
    await page.keyboard.press('Escape')
    await expect(next).toBeEnabled()
    const turnMs = await measure(true)
    await page.screenshot({ path: info.outputPath('after-turn.png') })
    await page.evaluate(async () => {
      let idleSince = 0
      const dispose = window.congRead.tasks.subscribe(tasks => {
        if (tasks.some(task => task.finishedAt === null)) idleSince = 0
        else if (!idleSince) idleSince = performance.now()
      })
      try {
        while (!idleSince || performance.now() - idleSince < 3000) {
          await new Promise(done => setTimeout(done, 100))
        }
      } finally { dispose() }
    })
    const samples = await sampler.evaluate(finish => finish())
    expect(samples.length).toBeGreaterThan(20)
    expect(samples.every(n => n > 0)).toBe(true)
    const idle = samples.slice(-20).sort((a, b) => a - b)
    console.log(JSON.stringify({ scrollMs, turnMs, count: samples.length, peakKiB: Math.max(...samples), idleKiB: idle[9] }))
  } finally { await app.close() }
})
