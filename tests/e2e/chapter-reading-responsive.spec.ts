import { _electron as electron, expect, test } from '@playwright/test'
import * as files from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { TaskSnapshot } from '../../src/shared/domain/task'

const root = path.resolve(__dirname, '../..'), packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const readerTitle = '并行阅读样书'
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
async function launch(data: string, source: string) {
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: source } })
  try {
    const page = await app.firstWindow()
    await page.getByRole('heading', { name: 'CongRead', exact: true }).waitFor()
    expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
      .toEqual({ packaged, asar: packaged })
    return { app, page }
  } catch (error) { await app.close(); throw error }
}

test('真实章节计算期间仍能调字号、滚动和绘制，再通过公开接口取消且不提交半份目录', async ({}, info) => {
  test.setTimeout(60_000)
  const data = info.outputPath('data'), readerSource = info.outputPath(`${readerTitle}.txt`)
  const analysisSource = info.outputPath('后台计算样书.txt')
  const readerText = `第一章 海风\n\n${'船穿过安静的港口，海风吹向远方。\n\n'.repeat(10_000)}`
  // Four million short lines exercise the real scanner. No worker delay, fake
  // progress or changed task policy is used to manufacture an overlap window.
  const analysisText = 'body\n'.repeat(Math.floor(20 * 1024 * 1024 / 5))
  await files.mkdir(path.dirname(readerSource), { recursive: true })
  await files.writeFile(readerSource, readerText); await files.writeFile(analysisSource, analysisText)
  const sourceHash = digest(await files.readFile(analysisSource))
  let { app, page } = await launch(data, readerSource)
  let targetId: string | null = null
  try {
    await page.getByRole('button', { name: '选择电子书' }).click()
    await page.getByRole('button', { name: `打开《${readerTitle}》` }).waitFor()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok || books.value.length !== 1) throw new Error('Expected one prepared reader book')
    const reader = books.value[0]
    await expect.poll(() => page.evaluate((bookId) => window.congRead.chapters.status({ schemaVersion: 1, bookId }), reader.id),
      { timeout: 20_000 }).toMatchObject({ ok: true, value: { facts: { state: 'ready', visibleCount: 1 } } })
    await app.close()
    ;({ app, page } = await launch(data, analysisSource))
    await page.getByRole('button', { name: `打开《${readerTitle}》` }).click()
    await expect(page.getByTestId('reader-scroll')).toBeVisible()

    const watcher = await page.evaluateHandle(({ contentLength, readerTitle }) => {
      interface Observation {
        taskId: string | null; bookId: string | null; frames: number; fontSize: string | null
        progress: number; scrollTop: number; begin: TaskSnapshot | null; after: TaskSnapshot | null
        beganAt: number | null; renderedAt: number | null; terminalAt: number | null
        cancelAccepted: boolean; terminal: string | null; error: string | null
      }
      const observation: Observation = { taskId: null, bookId: null, frames: 0, fontSize: null,
        progress: 0, scrollTop: 0, begin: null, after: null, beganAt: null, renderedAt: null,
        terminalAt: null, cancelAccepted: false, terminal: null, error: null }
      let resolve!: (value: Observation) => void, started = false, closed = false
      let bind!: (id: string) => void
      const bookReady = new Promise<string>((done) => { bind = done })
      const finished = new Promise<Observation>((done) => { resolve = done })
      const finish = () => resolve({ ...observation })
      const deadline = setTimeout(() => { observation.error = 'No verified computing/reading overlap before deadline'; finish() }, 20_000)
      const computing = (task: TaskSnapshot) => task.state === 'running' && task.phase === 'computing' &&
        task.canCancel && task.completedUnits > contentLength && task.totalUnits === contentLength * 2 && task.completedUnits < task.totalUnits
      const frame = () => new Promise<void>((done) => requestAnimationFrame(() => { observation.frames++; done() }))
      const performReading = async () => {
        try {
          const bookId = await bookReady
          if (closed) return
          const grow = document.querySelector<HTMLButtonElement>('button[aria-label="增大字号"]')
          const scroll = document.querySelector<HTMLElement>('[data-testid="reader-scroll"]')
          if (!grow || !scroll) throw new Error('Reader controls disappeared')
          grow.click()
          // Wait for the real settings round trip and React paint, then release
          // its anchor lock through the same manual-input handler as the reader.
          for (let attempts = 0; attempts < 30; attempts++) {
            await frame()
            const content = document.querySelector('article.reader-content')
            if (content && getComputedStyle(content).fontSize === '22px') break
          }
          scroll.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 300 }))
          scroll.scrollTop = 100_000; scroll.dispatchEvent(new Event('scroll', { bubbles: true }))
          await frame(); await frame()
          const content = document.querySelector('article.reader-content')
          observation.fontSize = content ? getComputedStyle(content).fontSize : null
          observation.progress = Number(document.querySelector('[aria-label="阅读进度"][role="progressbar"]')?.getAttribute('aria-valuenow'))
          observation.scrollTop = scroll.scrollTop
          observation.renderedAt = performance.now()
          if (document.querySelector('.reader-page h1')?.textContent !== readerTitle) throw new Error('Import switched the active reader')
          const current = await window.congRead.chapters.status({ schemaVersion: 1, bookId })
          if (!current.ok || current.value.task?.id !== observation.taskId || !computing(current.value.task)) {
            throw new Error('Analysis was no longer computing after the reading frames')
          }
          observation.after = current.value.task
          const result = await window.congRead.tasks.cancel({ taskId: observation.taskId! })
          observation.cancelAccepted = result.ok
          if (!result.ok) throw new Error('Computing task could not be cancelled')
          if (observation.terminal !== null) finish()
        } catch (error) { observation.error = error instanceof Error ? error.message : 'Reading overlap failed'; finish() }
      }
      const dispose = window.congRead.tasks.subscribe((snapshots) => {
        if (closed) return
        const task = observation.taskId ? snapshots.find((item) => item.id === observation.taskId)
          : snapshots.find((item) => item.type === 'analyze' && computing(item))
        if (!task) return
        if (!started) {
          started = true; observation.taskId = task.id; observation.begin = task; observation.beganAt = performance.now()
          void performReading()
        }
        if (task.finishedAt !== null) {
          observation.terminal = task.state; observation.terminalAt = performance.now()
          if (observation.cancelAccepted) finish()
        }
      })
      return { finished, start: async () => {
        const result = await window.congRead.chooseAndImportBook()
        if (!result.ok || !result.value || Array.isArray(result.value)) throw new Error('Could not import the second book')
        observation.bookId = result.value.id; bind(result.value.id)
        return result.value.id
      }, close: () => { closed = true; clearTimeout(deadline); dispose() } }
    }, { contentLength: analysisText.length, readerTitle })
    try {
      targetId = await watcher.evaluate((state) => state.start())
      const result = await watcher.evaluate((state) => state.finished)
      const evidence = info.outputPath('computing-reading-overlap.json')
      await files.writeFile(evidence, JSON.stringify(result, null, 2))
      await info.attach('computing-reading-overlap', { path: evidence, contentType: 'application/json' })
      expect(result.error).toBeNull()
      expect(result.bookId).toBe(targetId)
      expect(result.begin).toMatchObject({ state: 'running', phase: 'computing', canCancel: true })
      expect(result.after).toMatchObject({ id: result.taskId, state: 'running', phase: 'computing', canCancel: true })
      expect(result.frames).toBeGreaterThanOrEqual(2)
      expect(result.fontSize).toBe('22px'); expect(result.progress).toBeGreaterThan(0); expect(result.scrollTop).toBeGreaterThan(0)
      expect(result.cancelAccepted).toBe(true); expect(result.terminal).toBe('cancelled')
      expect(result.renderedAt!).toBeGreaterThan(result.beganAt!); expect(result.terminalAt!).toBeGreaterThan(result.renderedAt!)
      await expect(page.getByRole('heading', { name: readerTitle, exact: true })).toBeVisible()
      await expect.poll(() => page.evaluate((bookId) => window.congRead.chapters.status({ schemaVersion: 1, bookId }), targetId!))
        .toMatchObject({ ok: true, value: { facts: { state: 'unanalysed' }, task: { state: 'cancelled' } } })
    } finally { await watcher.evaluate((state) => state.close()); await watcher.dispose() }
    await app.close()
    const database = new DatabaseSync(path.join(data, 'congread.sqlite'), { readOnly: true })
    try {
      expect(database.prepare('SELECT count(*) AS n FROM chapters WHERE book_id=?').get(targetId!)?.n).toBe(0)
      expect(database.prepare('SELECT count(*) AS n FROM chapter_analyses WHERE book_id=?').get(targetId!)?.n).toBe(0)
    } finally { database.close() }
    expect(digest(await files.readFile(analysisSource))).toBe(sourceHash)
    expect(digest(await files.readFile(path.join(data, 'books', targetId!, 'content.txt')))).toBe(sourceHash)
    expect(await files.readFile(readerSource, 'utf8')).toBe(readerText)
  } finally { await app.close() }
})
