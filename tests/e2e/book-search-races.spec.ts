import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page, type TestInfo } from '@playwright/test'
import type { IpcMainInvokeEvent } from 'electron'
import * as files from 'node:fs/promises'
import path from 'node:path'
import { V1_IPC_CHANNELS, type SearchCancellableRequest, type SearchCancellableResponse } from '../../src/shared/ipc'
import { IPC_CHANNELS, type UpdateProgressInput } from '../../src/shared/ipc-contract'
import type { Book } from '../../src/shared/models'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const gap = '这段正文隔开匹配位置并留出滚动空间。\n'.repeat(42)
const seed = '初始蓝图', late = '过期月光', latest = '最终🚀星图', shared = '共同🚀航标'
const sameBook = {
  title: '连续检索样书',
  text: ['开头🧭', seed, late, late, late, `第一处 ${latest}`, `第二处 ${latest}`, '末尾'].join('\n' + gap),
}
const firstBook = {
  title: '导航竞态甲书',
  text: ['甲书开头🧭', ...[1, 2, 3, 4].map((n) => `甲书迹象${n} ${shared}`), '甲书末尾'].join('\n' + gap),
}
const secondBook = {
  title: '导航竞态乙书',
  text: ['乙书开头🧭', ...[1, 2].map((n) => `乙书记录${n} ${shared}`), '乙书末尾'].join('\n' + gap),
}

type Fixture = { title: string; text: string }
type QueryCall = {
  request: SearchCancellableRequest
  response?: SearchCancellableResponse
  arrivedWhileHeld: boolean
  returning: boolean
}

async function launch(info: TestInfo, ...fixtures: Fixture[]) {
  const sources = fixtures.map(({ title }) => info.outputPath(`${title}.txt`))
  await files.mkdir(info.outputDir, { recursive: true })
  await Promise.all(fixtures.map(({ text }, index) => files.writeFile(sources[index], text)))
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: info.outputPath('data'), CONGREAD_E2E_IMPORT_PATH: sources[0] } })
  try {
    expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
      .toEqual({ packaged, asar: packaged })
    return app
  } catch (error) {
    await app.close()
    throw error
  }
}

async function readBooks(page: Page) {
  const result = await page.evaluate(() => window.congRead.listBooks())
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

const openButton = (page: Page, title: string) => page.getByRole('button', { name: `打开《${title}》` })
const reader = (page: Page) => page.getByTestId('reader-scroll')

async function waitForBook(page: Page, title: string) {
  await openButton(page, title).waitFor()
  const book = (await readBooks(page)).find((item) => item.title === title)
  if (!book) throw new Error(`未能读取样书 ${title}`)
  await expect.poll(() => page.evaluate((bookId) => window.congRead.search.status({ schemaVersion: 1, bookId }), book.id),
    { timeout: 20_000 }).toMatchObject({ ok: true, value: { state: 'ready' } })
  return book
}

async function openSearch(page: Page, book: Book, paged = false) {
  await openButton(page, book.title).click()
  await expect(reader(page).getByRole('article', { name: book.title })).toBeVisible()
  if (paged) {
    await page.getByRole('button', { name: '排版', exact: true }).press('Enter')
    const mode = page.getByRole('radio', { name: '左右分页' })
    await mode.press('Enter')
    await expect(mode).toBeEnabled()
    await mode.press('Escape')
  }
  await page.getByRole('button', { name: '搜索', exact: true }).press('Enter')
  const panel = page.getByRole('region', { name: '书内搜索' })
  const input = panel.getByLabel('搜索正文', { exact: true })
  const status = panel.getByRole('status', { name: '搜索状态' })
  return { panel, status, async submit(keyword: string) {
    await input.fill(keyword)
    await input.press('Enter')
  } }
}

async function installGate(app: ElectronApplication, target: { bookId: string; keyword: string; occurrence: number }) {
  return app.evaluateHandle(({ BrowserWindow, ipcMain }, { queryChannel, progressChannel, target }) => {
    if (process.env.CONGREAD_E2E_MODE !== '1') throw new Error('搜索响应门闩需要 E2E 模式')
    const windows = BrowserWindow.getAllWindows()
    if (windows.length !== 1) throw new Error('预期只有一个测试窗口')
    const windowIpc = windows[0].webContents.ipc
    // Electron 没有公开读取已注册 invoke handler 的 API。基于当前 Electron 的内部映射，缺失时直接让测试失败。
    type Handler = (event: IpcMainInvokeEvent, request: unknown) => unknown
    const handlers = (ipcMain as typeof ipcMain & { _invokeHandlers?: Map<string, Handler> })._invokeHandlers
    const originalQuery = handlers?.get(queryChannel)
    const originalProgress = handlers?.get(progressChannel)
    if (typeof originalQuery !== 'function' || typeof originalProgress !== 'function' || !windowIpc) {
      throw new Error('无法取得原始 IPC handler 或测试窗口的 IPC')
    }

    const queries: QueryCall[] = []
    const progress: UpdateProgressInput[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let matches = 0
    let holding = false
    windowIpc.handle(queryChannel, async (event, request: SearchCancellableRequest) => {
      const { scope, keyword } = request.query
      const hold = scope.kind === 'book' && scope.bookId === target.bookId && keyword === target.keyword && ++matches === target.occurrence
      const call: QueryCall = { request, arrivedWhileHeld: holding, returning: false }
      queries.push(call)
      const response = await originalQuery(event, request) as SearchCancellableResponse
      call.response = response
      // The real handler has finished and released its Main-side query session.
      // Keep only this successful IPC reply in transit until the test releases it.
      if (hold && response.ok) {
        holding = true
        await gate
        holding = false
      }
      call.returning = true
      return response
    })
    try {
      windowIpc.handle(progressChannel, (event, request: UpdateProgressInput) => {
        progress.push(request)
        return originalProgress(event, request)
      })
    } catch (error) {
      release()
      windowIpc.removeHandler(queryChannel)
      throw error
    }
    return { queries, progress, release, dispose() {
      release()
      windowIpc.removeHandler(queryChannel)
      windowIpc.removeHandler(progressChannel)
    } }
  }, { target, queryChannel: V1_IPC_CHANNELS.search.queryCancellable, progressChannel: IPC_CHANNELS.updateProgress })
}

async function watchResultText(panel: Locator, markers: string[]) {
  return panel.evaluateHandle((node, markers) => {
    const seen = new Set<string>()
    const inspect = (text: string | null) => {
      for (const marker of markers) if (text?.includes(marker)) seen.add(marker)
    }
    const record = (changes: MutationRecord[]) => {
      inspect(node.textContent)
      // Also inspect detached results and replaced text so a transient commit cannot escape the assertion.
      for (const change of changes) {
        inspect(change.oldValue)
        change.addedNodes.forEach((added) => inspect(added.textContent))
        change.removedNodes.forEach((removed) => inspect(removed.textContent))
      }
    }
    const observer = new MutationObserver(record)
    observer.observe(node, { childList: true, subtree: true, characterData: true, characterDataOldValue: true })
    return { read() { record(observer.takeRecords()); return [...seen] }, stop() { observer.disconnect() } }
  }, markers)
}

const resultButton = (panel: Locator, ordinal: number) => panel.getByRole('button', { name: new RegExp(`^第${ordinal}处匹配：`) })
const signatures = (calls: QueryCall[]) => calls.map(({ request }) => [request.query.scope, request.query.keyword])
const signature = (book: Book, keyword: string) => [{ kind: 'book', bookId: book.id }, keyword]

function matchFrom(call: QueryCall, book: Book, fixture: Fixture, paragraph: string, keyword: string, ordinal: number) {
  const expectedOffset = fixture.text.indexOf(paragraph) + paragraph.indexOf(keyword)
  expect(fixture.text.slice(expectedOffset, expectedOffset + keyword.length)).toBe(keyword)
  const response = call.response
  if (!response?.ok) throw new Error('预期真实搜索 IPC 成功返回')
  const hit = response.value.page.items[ordinal - 1]
  expect(hit).toMatchObject({ bookId: book.id, field: 'body', matchLength: keyword.length,
    locator: { schemaVersion: 1, format: 'txt', offset: expectedOffset } })
  expect(hit.snippet.text.slice(hit.snippet.highlight.start, hit.snippet.highlight.end)).toBe(keyword)
  return hit.locator
}

async function confirmPosition(page: Page, panel: Locator, book: Book, paragraph: string, keyword: string, hit: ReturnType<typeof matchFrom>) {
  if (hit.format !== 'txt') throw new Error('预期 TXT Locator')
  await expect(panel.locator('[aria-current="location"]')).toHaveCount(1)
  await expect(resultButton(panel, 2)).toHaveAttribute('aria-current', 'location')
  await expect(resultButton(panel, 2)).toContainText(paragraph)
  await expect.poll(async () => (await readBooks(page)).find(({ id }) => id === book.id)?.progress.anchorOffset).toBe(hit.offset)
  await expect.poll(() => reader(page).evaluate((node, { paragraph, keyword }) => {
    const text = Array.from(node.querySelectorAll('.text-block')).find((block) => block.textContent?.startsWith(paragraph))?.firstChild
    if (!text) return null
    const start = paragraph.indexOf(keyword)
    const range = document.createRange()
    range.setStart(text, start)
    range.setEnd(text, start + keyword.length)
    const match = range.getBoundingClientRect(), viewport = node.getBoundingClientRect()
    return { text: range.toString(), inViewport: match.width > 0 && match.height > 0 &&
      match.top >= viewport.top - 1 && match.bottom <= viewport.bottom + 1 &&
      match.left >= viewport.left && match.right <= viewport.right }
  }, { paragraph, keyword })).toEqual({ text: keyword, inViewport: true })
}

test('分页自动重排不取消正在复核的搜索跳转', async ({}, info) => {
  const app = await launch(info, sameBook)
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    const book = await waitForBook(page, sameBook.title)
    const gate = await installGate(app, { bookId: book.id, keyword: latest, occurrence: 2 })
    try {
      const { panel, status, submit } = await openSearch(page, book, true)
      await submit(latest)
      await expect(status).toContainText('共 2 处匹配')
      const height = () => reader(page).evaluate(el => el.style.getPropertyValue('--paged-viewport-height'))
      const before = await height()
      await resultButton(panel, 2).click()
      await expect.poll(() => gate.evaluate(({ queries }) => queries[1]?.returning)).toBe(false)
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(910, 580))
      await expect.poll(height).not.toBe(before)
      await expect(page.getByRole('button', { name: '下一页', exact: true })).toBeEnabled()
      await gate.evaluate(({ release }) => release())
      await expect(status).toContainText('当前第 2 处')
      await expect.poll(() => reader(page).evaluate(el => el.scrollTop)).toBeGreaterThan(0)
    } finally { await gate.evaluate(({ dispose }) => dispose()) }
  } finally { await app.close() }
})

test('真实连续搜索丢弃迟到结果，只发送最新词并定位到第二项', async ({}, info) => {
  test.setTimeout(60_000)
  const app = await launch(info, sameBook)
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    const book = await waitForBook(page, sameBook.title)
    const gate = await installGate(app, { bookId: book.id, keyword: late, occurrence: 1 })
    try {
      const { panel, status, submit } = await openSearch(page, book)
      const queries = () => gate.evaluate(({ queries }) => queries)
      await submit(seed)
      await expect(status).toContainText('共 1 处匹配')
      const evidence = await watchResultText(panel, [late, '共 3 处匹配', latest])
      try {
        await submit(late)
        await expect.poll(queries).toMatchObject([
          { returning: true },
          { returning: false, response: { ok: true, value: { page: { state: 'ready', total: 3 } } } },
        ])
        for (const keyword of ['中间春风', '中间夏雨', '中间秋叶', latest]) await submit(keyword)
        await expect(status).toHaveText('正在搜索正文…')
        await expect(panel.getByRole('list')).toHaveCount(0)
        expect(signatures(await queries())).toEqual([signature(book, seed), signature(book, late)])

        await gate.evaluate(({ release }) => release())
        await expect(status).toContainText('共 2 处匹配，尚未定位')
        await expect(panel.locator('mark')).toHaveText([latest, latest])
        const searched = await queries()
        expect(searched[2]).toMatchObject({ arrivedWhileHeld: false, returning: true })
        expect(signatures(searched)).toEqual([signature(book, seed), signature(book, late), signature(book, latest)])
        const target = `第二处 ${latest}`
        const initialHit = matchFrom(searched[2], book, sameBook, target, latest, 2)
        await resultButton(panel, 2).click()
        await expect(status).toContainText('当前第 2 处')
        const navigated = await queries()
        expect(signatures(navigated)).toEqual([...signatures(searched), signature(book, latest)])
        const verifiedHit = matchFrom(navigated[3], book, sameBook, target, latest, 2)
        expect(verifiedHit).toEqual(initialHit)
        await confirmPosition(page, panel, book, target, latest, verifiedHit)
        expect(await evidence.evaluate(({ read }) => read())).toEqual([latest])
      } finally { await evidence.evaluate(({ stop }) => stop()) }
    } finally { await gate.evaluate(({ dispose }) => dispose()) }
  } finally { await app.close() }
})

test('甲书迟到的真实导航复核不会串入乙书同词结果或改变阅读位置', async ({}, info) => {
  test.setTimeout(60_000)
  const app = await launch(info, firstBook, secondBook)
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    const bookA = await waitForBook(page, firstBook.title)
    await app.evaluate((_electron, filename) => { process.env.CONGREAD_E2E_IMPORT_PATH = filename }, info.outputPath(`${secondBook.title}.txt`))
    await page.getByRole('button', { name: '导入 TXT' }).click()
    const bookB = await waitForBook(page, secondBook.title)
    const gate = await installGate(app, { bookId: bookA.id, keyword: shared, occurrence: 2 })
    try {
      const queries = () => gate.evaluate(({ queries }) => queries)
      const a = await openSearch(page, bookA)
      await a.submit(shared)
      await expect(a.status).toContainText('共 4 处匹配，尚未定位')
      const aViewport = await reader(page).evaluateHandle((node) => {
        let maxScroll = node.scrollTop
        node.addEventListener('scroll', () => { maxScroll = Math.max(maxScroll, node.scrollTop) })
        return () => ({ connected: node.isConnected, maxScroll, top: node.scrollTop })
      })
      await resultButton(a.panel, 4).click()
      await expect.poll(queries).toMatchObject([
        { returning: true },
        { returning: false, response: { ok: true, value: { page: { state: 'ready', total: 4 } } } },
      ])
      await expect(a.status).toContainText('正在定位')
      matchFrom((await queries())[1], bookA, firstBook, `甲书迹象4 ${shared}`, shared, 4)

      await page.getByRole('button', { name: '书架', exact: true }).click()
      const b = await openSearch(page, bookB)
      const evidence = await watchResultText(b.panel, ['甲书迹象', '共 4 处匹配', '乙书记录'])
      try {
        await b.submit(shared)
        await expect(b.status).toHaveText('正在搜索正文…')
        await expect(b.panel.getByRole('list')).toHaveCount(0)
        expect(signatures(await queries())).toEqual([signature(bookA, shared), signature(bookA, shared)])
        await gate.evaluate(({ release }) => release())

        await expect(b.status).toContainText('共 2 处匹配，尚未定位')
        await expect(b.panel.getByRole('listitem')).toHaveCount(2)
        await expect(b.panel.locator('[aria-current="location"]')).toHaveCount(0)
        expect(await reader(page).evaluate((node) => node.scrollTop)).toBe(0)
        expect((await readBooks(page)).find(({ id }) => id === bookB.id)?.progress.anchorOffset).toBe(0)
        const searched = await queries()
        expect(searched[2]).toMatchObject({ arrivedWhileHeld: false, returning: true })
        expect(signatures(searched)).toEqual([signature(bookA, shared), signature(bookA, shared), signature(bookB, shared)])

        const target = `乙书记录2 ${shared}`
        const initialHit = matchFrom(searched[2], bookB, secondBook, target, shared, 2)
        await resultButton(b.panel, 2).click()
        await expect(b.status).toContainText('当前第 2 处')
        const navigated = await queries()
        expect(signatures(navigated)).toEqual([...signatures(searched), signature(bookB, shared)])
        const verifiedHit = matchFrom(navigated[3], bookB, secondBook, target, shared, 2)
        expect(verifiedHit).toEqual(initialHit)
        await confirmPosition(page, b.panel, bookB, target, shared, verifiedHit)
        expect(await evidence.evaluate(({ read }) => read())).toEqual(['乙书记录'])
        expect(await aViewport.evaluate((read) => read())).toEqual({ connected: false, maxScroll: 0, top: 0 })
        expect((await readBooks(page)).find(({ id }) => id === bookA.id)?.progress.anchorOffset).toBe(0)
        const writes = await gate.evaluate(({ progress }) => progress)
        const oldOffsets = writes.filter(({ bookId }) => bookId === bookA.id).map(({ anchorOffset }) => anchorOffset)
        expect(oldOffsets.length).toBeGreaterThan(0)
        expect(new Set(oldOffsets)).toEqual(new Set([0]))
      } finally { await evidence.evaluate(({ stop }) => stop()) }
    } finally { await gate.evaluate(({ dispose }) => dispose()) }
  } finally { await app.close() }
})
