import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { epubFixture } from '../fixtures/epub'
import { pdfFixture } from '../fixtures/pdf'
import { resolveE2eLaunch } from './executable'
import { text as performanceTxt } from './performance-sample'

export const STABILITY_CONFIG = Object.freeze({
  sampleIntervalMs: 500,
  settleDurationMs: 3_000,
  baselineSampleCount: 6,
  longScrollSteps: 120,
  switchCycles: 10,
})

export interface StabilitySample {
  readonly timestampMs: number
  readonly workingSetKiB: number
  readonly workingSetByTypeKiB: Readonly<Record<string, number>>
  readonly processCount: number
  readonly mainRssKiB: number
  readonly mainHeapUsedKiB: number
  readonly windowCount: number
  readonly powerMonitorSuspendListeners: number
  readonly powerMonitorResumeListeners: number
  readonly powerMonitorLockListeners: number
  readonly powerMonitorUnlockListeners: number
  readonly windowFocusListeners: number
  readonly windowBlurListeners: number
  readonly webContentsDestroyedListeners: number
}

export interface RendererResourceSnapshot {
  readonly domNodes: number
  readonly activeTaskCount: number
  readonly totalTaskSnapshots: number
  readonly cssHighlightCount: number
}

export async function prepareStabilityFixtures(booksDir: string) {
  await mkdir(booksDir, { recursive: true })
  const txtPath = path.join(booksDir, 'stability-txt.txt')
  const epubPath = path.join(booksDir, 'stability-epub.epub')
  const pdfPath = path.join(booksDir, 'stability-pdf.pdf')
  await writeFile(txtPath, performanceTxt, 'utf8')
  await writeFile(epubPath, epubFixture('epub3'))
  await writeFile(pdfPath, pdfFixture('large'), 'utf8')
  return { txtPath, epubPath, pdfPath }
}

export async function launchStabilityApp(profile: string): Promise<{ app: ElectronApplication; page: Page }> {
  await mkdir(profile, { recursive: true })
  const target = resolveE2eLaunch()
  const app = await electron.launch({
    executablePath: target.executablePath,
    args: [...target.args],
    env: {
      ...process.env,
      CONGREAD_E2E_MODE: '1',
      CONGREAD_E2E_USER_DATA: profile,
    },
  })
  const page = await app.firstWindow()
  await page.getByRole('heading', { name: 'CongRead', exact: true }).waitFor()
  return { app, page }
}

export async function captureMainSample(app: ElectronApplication): Promise<StabilitySample> {
  return app.evaluate(({ app: electronApp, BrowserWindow, powerMonitor }) => {
    const metrics = electronApp.getAppMetrics()
    const workingSetKiB = metrics.reduce((sum, entry) => sum + entry.memory.workingSetSize, 0)
    const workingSetByTypeKiB: Record<string, number> = {}
    for (const entry of metrics) {
      workingSetByTypeKiB[entry.type] = (workingSetByTypeKiB[entry.type] ?? 0) + entry.memory.workingSetSize
    }
    const mem = process.memoryUsage()
    const windows = BrowserWindow.getAllWindows()
    const primary = windows[0]
    return {
      timestampMs: Date.now(),
      workingSetKiB,
      workingSetByTypeKiB,
      processCount: metrics.length,
      mainRssKiB: Math.round(mem.rss / 1024),
      mainHeapUsedKiB: Math.round(mem.heapUsed / 1024),
      windowCount: windows.length,
      powerMonitorSuspendListeners: powerMonitor.listenerCount('suspend'),
      powerMonitorResumeListeners: powerMonitor.listenerCount('resume'),
      powerMonitorLockListeners: powerMonitor.listenerCount('lock-screen'),
      powerMonitorUnlockListeners: powerMonitor.listenerCount('unlock-screen'),
      windowFocusListeners: primary ? primary.listenerCount('focus') : 0,
      windowBlurListeners: primary ? primary.listenerCount('blur') : 0,
      webContentsDestroyedListeners: primary ? primary.webContents.listenerCount('destroyed') : 0,
    }
  })
}

export async function startMainSampler(app: ElectronApplication, intervalMs: number = STABILITY_CONFIG.sampleIntervalMs) {
  return app.evaluateHandle(({ app: electronApp, BrowserWindow, powerMonitor }, stepMs) => {
    const samples: StabilitySample[] = []
    const collect = () => {
      const metrics = electronApp.getAppMetrics()
      const workingSetKiB = metrics.reduce((sum, entry) => sum + entry.memory.workingSetSize, 0)
      const workingSetByTypeKiB: Record<string, number> = {}
      for (const entry of metrics) {
        workingSetByTypeKiB[entry.type] = (workingSetByTypeKiB[entry.type] ?? 0) + entry.memory.workingSetSize
      }
      const mem = process.memoryUsage()
      const windows = BrowserWindow.getAllWindows()
      const primary = windows[0]
      samples.push({
        timestampMs: Date.now(),
        workingSetKiB,
        workingSetByTypeKiB,
        processCount: metrics.length,
        mainRssKiB: Math.round(mem.rss / 1024),
        mainHeapUsedKiB: Math.round(mem.heapUsed / 1024),
        windowCount: windows.length,
        powerMonitorSuspendListeners: powerMonitor.listenerCount('suspend'),
        powerMonitorResumeListeners: powerMonitor.listenerCount('resume'),
        powerMonitorLockListeners: powerMonitor.listenerCount('lock-screen'),
        powerMonitorUnlockListeners: powerMonitor.listenerCount('unlock-screen'),
        windowFocusListeners: primary ? primary.listenerCount('focus') : 0,
        windowBlurListeners: primary ? primary.listenerCount('blur') : 0,
        webContentsDestroyedListeners: primary ? primary.webContents.listenerCount('destroyed') : 0,
      })
    }
    collect()
    const timer = setInterval(collect, stepMs)
    return () => {
      clearInterval(timer)
      collect()
      return samples
    }
  }, intervalMs)
}

export async function waitForBackgroundIdle(page: Page, settleMs: number = STABILITY_CONFIG.settleDurationMs): Promise<RendererResourceSnapshot> {
  return page.evaluate(async (requiredIdleMs) => {
    let idleSince = 0
    let lastCount = 0
    let activeCount = 0
    const dispose = window.congRead.tasks.subscribe(tasks => {
      lastCount = tasks.length
      activeCount = tasks.filter(task => task.finishedAt === null).length
      if (activeCount > 0) idleSince = 0
      else if (!idleSince) idleSince = performance.now()
    })
    try {
      while (!idleSince || performance.now() - idleSince < requiredIdleMs) {
        await new Promise(done => setTimeout(done, 100))
      }
    } finally {
      dispose()
    }
    return {
      domNodes: document.getElementsByTagName('*').length,
      activeTaskCount: activeCount,
      totalTaskSnapshots: lastCount,
      cssHighlightCount: typeof CSS !== 'undefined' && 'highlights' in CSS ? CSS.highlights.size : 0,
    }
  }, settleMs)
}

export function median(values: readonly number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)
}
