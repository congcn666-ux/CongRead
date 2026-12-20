import { _electron as electron, expect, test } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { resolveE2eLaunch } from './executable'

const launchTarget = resolveE2eLaunch()
const ending = '退出恢复终章。'
const sampleText = '浪花拍打防波堤，灯塔守望黑夜。'.repeat(1000) + '\n' + ending

async function launch(profile: string, importPath = '') {
  const app = await electron.launch({
    executablePath: launchTarget.executablePath,
    args: [...launchTarget.args],
    env: {
      ...process.env,
      CONGREAD_E2E_MODE: '1',
      CONGREAD_E2E_USER_DATA: profile,
      CONGREAD_E2E_IMPORT_PATH: importPath,
    },
  })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  return { app, page }
}

test('正常关窗在防抖窗口内落盘最新进度', async ({}, info) => {
  const source = info.outputPath('正常关窗样书.txt')
  const profile = info.outputPath('profile-window-close')
  await mkdir(path.dirname(source), { recursive: true })
  await writeFile(source, sampleText, 'utf8')

  {
    const { app, page } = await launch(profile, source)
    let closed = false
    app.once('close', () => { closed = true })
    try {
      await page.getByRole('button', { name: '选择电子书' }).press('Enter')
      await page.getByRole('button', { name: '打开《正常关窗样书》' }).press('Enter')
      const reader = page.getByTestId('reader-scroll')
      await reader.press('End')
      await expect(reader.getByText(ending)).toBeInViewport()
      const closing = app.waitForEvent('close')
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
      await closing
    } finally {
      if (!closed) await app.close()
    }
  }
  {
    const { app, page } = await launch(profile)
    try {
      expect(await page.evaluate(() => window.congRead.listBooks())).toMatchObject({
        ok: true,
        value: [{ title: '正常关窗样书', progress: { anchorOffset: sampleText.length, percentage: 100 } }],
      })
    } finally {
      await app.close()
    }
  }
})

test('直接应用退出（app.close / app.quit）在防抖窗口内落盘最新进度', async ({}, info) => {
  const source = info.outputPath('应用退出样书.txt')
  const profile = info.outputPath('profile-app-close')
  await mkdir(path.dirname(source), { recursive: true })
  await writeFile(source, sampleText, 'utf8')

  {
    const { app, page } = await launch(profile, source)
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    await page.getByRole('button', { name: '打开《应用退出样书》' }).press('Enter')
    const reader = page.getByTestId('reader-scroll')
    await reader.press('End')
    await expect(reader.getByText(ending)).toBeInViewport()
    await app.close()
  }
  {
    const { app, page } = await launch(profile)
    try {
      expect(await page.evaluate(() => window.congRead.listBooks())).toMatchObject({
        ok: true,
        value: [{ title: '应用退出样书', progress: { anchorOffset: sampleText.length, percentage: 100 } }],
      })
    } finally {
      await app.close()
    }
  }
})

test('进程强杀后书库无损坏并恢复最近一次已持久化进度', async ({}, info) => {
  const source = info.outputPath('强杀恢复样书.txt')
  const profile = info.outputPath('profile-hard-kill')
  await mkdir(path.dirname(source), { recursive: true })
  await writeFile(source, sampleText, 'utf8')

  let persistedOffset = 0
  {
    const { app, page } = await launch(profile, source)
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    await page.getByRole('button', { name: '打开《强杀恢复样书》' }).press('Enter')
    const reader = page.getByTestId('reader-scroll')
    await reader.press('PageDown')
    await expect.poll(async () => {
      const res = await page.evaluate(() => window.congRead.listBooks())
      return res.ok ? res.value[0]?.progress.anchorOffset ?? 0 : 0
    }, { timeout: 5_000 }).toBeGreaterThan(0)
    const saved = await page.evaluate(() => window.congRead.listBooks())
    persistedOffset = saved.ok ? saved.value[0]!.progress.anchorOffset : 0
    expect(persistedOffset).toBeGreaterThan(0)
    expect(persistedOffset).toBeLessThan(sampleText.length)

    // Scroll to end (inside debounce window) and hard-kill Electron immediately.
    await reader.press('End')
    const proc = app.process()
    const exited = new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.killed) resolve()
      else proc.once('exit', () => resolve())
    })
    proc.kill('SIGKILL')
    await exited
  }

  const db = new DatabaseSync(path.join(profile, 'congread.sqlite'), { readOnly: true })
  try {
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  } finally {
    db.close()
  }

  {
    const { app, page } = await launch(profile)
    try {
      const books = await page.evaluate(() => window.congRead.listBooks())
      expect(books).toMatchObject({ ok: true, value: [{ title: '强杀恢复样书' }] })
      const restoredOffset = books.ok ? books.value[0]!.progress.anchorOffset : -1
      expect(restoredOffset).toBeGreaterThanOrEqual(persistedOffset)
    } finally {
      await app.close()
    }
  }
})
