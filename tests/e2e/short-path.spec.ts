import { _electron as electron, expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assertPackagedLaunch, resolveE2eLaunch } from './executable'

test('普通路径导入后从书尾续读', { tag: '@desktop-smoke' }, async ({}, info) => {
  await verifyResume(info.outputPath('profile'), false)
})

test('Windows 短路径导入长文件名，退出后从书尾续读且原文不变', async ({}, info) => {
  await verifyResume(info.outputPath('profile'), true)
})

async function verifyResume(profile: string, useAlias: boolean) {
  test.skip(useAlias && process.platform !== 'win32', 'Windows 8.3 专项')
  const dir = await mkdtemp(path.join(tmpdir(), 'congread-source-'))
  const filename = 'navigation-journal.txt'
  const source = path.join(dir, filename)
  const content = '沿着海岸线向北航行。'.repeat(1200) + '\n航海日志终章。'
  try {
    await writeFile(source, content)
    const alias = useAlias ? execFileSync('cmd.exe', ['/d', '/c', 'for %I in (navigation-journal.txt) do @echo %~snxI'],
      { cwd: dir, encoding: 'utf8', windowsHide: true }).trim() : filename
    test.skip(useAlias && alias.toLowerCase() === filename, '临时目录所在卷未生成 8.3 文件名')
    const short = path.join(dir, alias)
    expect(await realpath(short)).toBe(await realpath(source))
    const target = resolveE2eLaunch()
    const launch = () => electron.launch({
      executablePath: target.executablePath,
      args: [...target.args],
      env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile,
        CONGREAD_E2E_IMPORT_PATH: short },
    })
    for (const restart of [false, true]) {
      const app = await launch()
      let closed = false
      app.once('close', () => { closed = true })
      try {
        await assertPackagedLaunch(app, target)
        const page = await app.firstWindow()
        if (!restart) await page.getByRole('button', { name: '选择电子书' }).press('Enter')
        const open = page.getByRole('button', { name: '打开《navigation-journal》' })
        await expect(open).toBeVisible()
        if (restart) expect(await page.evaluate(() => window.congRead.listBooks())).toMatchObject({
          ok: true, value: [{ progress: { anchorOffset: content.length, percentage: 100 } }],
        })
        await open.press('Enter')
        const reader = page.getByTestId('reader-scroll')
        if (!restart) await reader.press('End')
        await expect(reader.getByText('航海日志终章。')).toBeInViewport()
        if (!restart) {
          const closing = app.waitForEvent('close')
          await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
          await closing
        }
      } finally { if (!closed) await app.close() }
    }
    expect(await readFile(source, 'utf8')).toBe(content)
  } finally { await rm(dir, { recursive: true, force: true }) }
}
