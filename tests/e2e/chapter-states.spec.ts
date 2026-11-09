import { _electron as electron, expect, test, type Page } from '@playwright/test'
import * as files from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const root = path.resolve(__dirname, '../..'), packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const title = '状态样书'
async function launch(data: string, source: string) {
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: source } })
  try {
    const page = await app.firstWindow()
    expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
      .toEqual({ packaged, asar: packaged })
    return { app, page }
  } catch (error) { await app.close(); throw error }
}
async function importedBook(page: Page) {
  await page.getByRole('button', { name: `打开《${title}》` }).waitFor()
  const response = await page.evaluate(() => window.congRead.listBooks())
  if (!response.ok || response.value.length !== 1) throw new Error('Expected one fixture book')
  return response.value[0]
}
const status = (page: Page, bookId: string) => page.evaluate((id) => window.congRead.chapters.status({ schemaVersion: 1, bookId: id }), bookId)
async function openDirectory(page: Page) {
  await page.getByRole('button', { name: `打开《${title}》` }).click()
  await expect(page.getByRole('heading', { name: title })).toBeVisible()
  await page.getByRole('button', { name: '目录', exact: true }).click()
  return page.getByRole('navigation', { name: '书籍目录' })
}

test('真实后台分析被公开任务接口取消后，目录显示取消且正文仍可阅读', async ({}, info) => {
  test.setTimeout(60_000)
  const data = info.outputPath('data'), source = info.outputPath(`${title}.txt`)
  const line = 'a quiet corridor under a moonlit sky.\n'
  const text = line.repeat(Math.floor(20 * 1024 * 1024 / line.length))
  await files.mkdir(path.dirname(source), { recursive: true }); await files.writeFile(source, text)
  const { app, page } = await launch(data, source)
  try {
    // The fresh library has one analysis task. Use the same public cancel API as
    // the UI, without changing Main state or adding a production test backdoor.
    const watcher = await page.evaluateHandle(() => {
      let taskId: string | null = null, dispose = (): void => undefined
      let complete!: (value: { accepted: boolean; state: string }) => void
      const finished = new Promise<{ accepted: boolean; state: string }>((resolve) => { complete = resolve })
      const deadline = setTimeout(() => complete({ accepted: false, state: 'timeout' }), 20_000)
      let accepted = false, responseReceived = false, terminalState: string | null = null
      const finish = () => {
        if (!responseReceived || terminalState === null) return
        clearTimeout(deadline); complete({ accepted, state: terminalState })
      }
      dispose = window.congRead.tasks.subscribe((snapshots) => {
        const task = taskId ? snapshots.find((snapshot) => snapshot.id === taskId) : snapshots.find((snapshot) => snapshot.type === 'analyze' && snapshot.canCancel)
        if (!task) return
        if (taskId === null) {
          taskId = task.id
          void window.congRead.tasks.cancel({ taskId }).then((result) => {
            responseReceived = true; accepted = result.ok
            if (!result.ok) terminalState = result.error.code
            finish()
          }).catch(() => {
            responseReceived = true; terminalState = 'rpc-rejected'; finish()
          })
        }
        if (task.finishedAt !== null) { terminalState = task.state; finish() }
      })
      return { finished, close: () => { clearTimeout(deadline); dispose() } }
    })
    try {
      await page.getByRole('button', { name: '选择 TXT 文件' }).click()
      expect(await watcher.evaluate((state) => state.finished)).toEqual({ accepted: true, state: 'cancelled' })
      const book = await importedBook(page)
      await expect.poll(() => status(page, book.id)).toMatchObject({ ok: true, value: { task: { state: 'cancelled' } } })
      const panel = await openDirectory(page)
      await expect(panel.getByText(/分析已取消/)).toBeVisible()
      await expect(panel.getByRole('button', { name: '取消章节分析' })).toHaveCount(0)
      await panel.getByRole('button', { name: '关闭目录' }).click()
      const reader = page.getByTestId('reader-scroll')
      await reader.evaluate((element) => { element.scrollTop = 100_000; element.dispatchEvent(new Event('scroll')) })
      await expect.poll(async () => Number(await page.getByRole('progressbar', { name: '阅读进度' }).getAttribute('aria-valuenow'))).toBeGreaterThan(0)
      await page.getByRole('button', { name: '增大字号' }).click()
      await expect(page.getByText('22', { exact: true })).toBeVisible()
      expect(await files.readFile(source, 'utf8')).toBe(text)
    } finally { await watcher.evaluate((state) => state.close()); await watcher.dispose() }
  } finally { await app.close() }
})

test('真实目录提交失败保留正文可读，移除故障重启后自动恢复目录', async ({}, info) => {
  test.setTimeout(60_000)
  const data = info.outputPath('data'), source = info.outputPath(`${title}.txt`)
  const text = '前言。\n\n第一章 起航\n\n正文第一段。\n\n第二章 靠岸\n\n正文第二段。\n'
  await files.mkdir(path.dirname(source), { recursive: true }); await files.writeFile(source, text)
  let { app, page } = await launch(data, source)
  try {
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    const book = await importedBook(page)
    await expect.poll(() => status(page, book.id)).toMatchObject({ ok: true, value: { facts: { state: 'ready', visibleCount: 2 } } })
    await app.close()
    const database = new DatabaseSync(path.join(data, 'congread.sqlite'))
    try {
      database.prepare('UPDATE chapter_analyses SET content_hash=? WHERE book_id=?').run('0'.repeat(64), book.id)
      database.exec("CREATE TRIGGER chapter_test_failure BEFORE UPDATE ON chapter_analyses BEGIN SELECT RAISE(ABORT, 'isolated test failure'); END")
    } finally { database.close() }
    ;({ app, page } = await launch(data, source))
    await expect.poll(() => status(page, book.id), { timeout: 20_000 }).toMatchObject({ ok: true, value: { task: { state: 'failed' } } })
    const panel = await openDirectory(page)
    await expect(panel.getByText(/分析失败/)).toBeVisible()
    await expect(panel).not.toContainText('isolated test failure')
    await expect(page.getByRole('article', { name: title })).toContainText('正文第一段')
    await panel.getByRole('button', { name: '关闭目录' }).click()
    await page.getByRole('button', { name: '增大字号' }).click()
    await expect(page.getByText('22', { exact: true })).toBeVisible()
    await app.close()
    const repair = new DatabaseSync(path.join(data, 'congread.sqlite'))
    try { repair.exec('DROP TRIGGER chapter_test_failure') } finally { repair.close() }
    ;({ app, page } = await launch(data, source))
    await expect.poll(() => status(page, book.id), { timeout: 20_000 }).toMatchObject({ ok: true, value: { facts: { state: 'ready', visibleCount: 2 } } })
    const recovered = await openDirectory(page)
    await expect(recovered.getByRole('button', { name: '第一章 起航', exact: true })).toBeVisible()
    await expect(recovered.getByText(/分析失败/)).toHaveCount(0)
    expect(await files.readFile(source, 'utf8')).toBe(text)
  } finally { await app.close() }
})

test('真实无章节文本显示空目录，继续阅读和调整字号', async ({}, info) => {
  const data = info.outputPath('data'), source = info.outputPath(`${title}.txt`)
  const text = '海风吹过安静的港口。\n\n这是没有章节标题的短篇正文。\n'
  await files.mkdir(path.dirname(source), { recursive: true }); await files.writeFile(source, text)
  const { app, page } = await launch(data, source)
  try {
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    const book = await importedBook(page)
    await expect.poll(() => status(page, book.id)).toMatchObject({ ok: true, value: { facts: { state: 'ready', visibleCount: 0 } } })
    const panel = await openDirectory(page)
    await expect(panel.getByRole('status', { name: '当前章节' })).toContainText('当前书籍没有可用章节')
    await expect(page.getByRole('article', { name: title })).toContainText('海风吹过')
    await page.getByRole('button', { name: '增大字号' }).click()
    await expect(page.getByText('22', { exact: true })).toBeVisible()
    expect(await files.readFile(source, 'utf8')).toBe(text)
  } finally { await app.close() }
})
