import { build } from 'vite'
import { _electron as electron } from '@playwright/test'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { cpus, release, tmpdir, totalmem } from 'node:os'
import * as files from 'node:fs/promises'
import path from 'node:path'
import { measureReaderSearch } from './reader-search-benchmark.mjs'
import { buildBenchmarkRecord, writeBenchmarkRecord } from './search-benchmark-record.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), args = process.argv.slice(2)
const packaged = args.includes('--packaged'), reader = args.includes('--reader'), record = args.includes('--record')
if (new Set(args).size !== args.length || args.some((arg) => !['--packaged', '--reader', '--record'].includes(arg))) {
  throw new Error('Usage: npm run test:search-benchmark -- [--packaged] [--reader] [--record]')
}
if (packaged && process.platform !== 'win32') throw new Error('Packaged benchmark currently supports Windows only')
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
async function run() {
  const output = path.join(root, '.vite', 'search-benchmark')
  await build({ root, configFile: false, logLevel: 'silent', build: {
    ssr: path.join(root, 'tests/performance/search-benchmark.ts'), outDir: output, emptyOutDir: true,
    rollupOptions: { output: { format: 'cjs', entryFileNames: 'benchmark.cjs' } },
  } })
  const { createBenchmarkFixture, checkBenchmarkPage, summarizeBenchmark, expectedReaderPage, readerFrameElapsed, SEARCH_BENCHMARK_ROUNDS, SEARCH_BENCHMARK_PAGE_SIZE } =
    createRequire(import.meta.url)(path.join(output, 'benchmark.cjs'))
  const fixture = createBenchmarkFixture(), directory = await files.mkdtemp(path.join(tmpdir(), 'congread-search-benchmark-'))
  // Never accept an arbitrary cleanup or production data path from arguments/environment.
  if (path.dirname(path.resolve(directory)) !== path.resolve(tmpdir()) || !path.basename(directory).startsWith('congread-search-benchmark-')) throw new Error('Invalid benchmark workspace')
  let app
  try {
    const source = path.join(directory, '合成性能样本.txt'), userData = path.join(directory, 'data')
    await files.writeFile(source, fixture.text, { flag: 'wx', encoding: 'utf8' })
    const env = { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: userData, CONGREAD_E2E_IMPORT_PATH: source }
    for (const key of ['ELECTRON_RUN_AS_NODE', 'CONGREAD_SEARCH_SPIKE_TOKEN', 'CONGREAD_SQLITE_SMOKE_TOKEN']) delete env[key]
    app = await electron.launch({ executablePath: packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : createRequire(import.meta.url)('electron'),
      args: [...(reader ? ['--force-color-profile=srgb'] : []), ...(packaged ? [] : [root])], env, timeout: 30_000 })
    const runtime = await app.evaluate(({ app }) => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite'), memory = new DatabaseSync(':memory:')
      try { return { electron: process.versions.electron, node: process.versions.node, chrome: process.versions.chrome,
        sqlite: memory.prepare('SELECT sqlite_version() AS version').get().version, platform: process.platform, arch: process.arch,
        isPackaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') } } finally { memory.close() }
    })
    if (runtime.isPackaged !== packaged || runtime.asar !== packaged) throw new Error('Unexpected benchmark runtime')
    const page = await app.firstWindow(); page.setDefaultTimeout(30_000)
    await page.getByRole('button', { name: '选择电子书' }).click()
    await page.getByRole('button', { name: '打开《合成性能样本》' }).waitFor({ state: 'visible' })
    const book = await page.evaluate(async () => {
      const result = await window.congRead.listBooks()
      if (!result.ok || result.value.length !== 1) throw new Error('Benchmark library unavailable')
      return result.value[0]
    })
    await page.evaluate(async (bookId) => {
      let snapshots = []
      const dispose = window.congRead.tasks.subscribe((tasks) => { snapshots = tasks })
      const idle = () => !snapshots.some((task) => ['index', 'analyze'].includes(task.type) && task.finishedAt === null)
      const deadline = performance.now() + 30_000
      try {
        while (performance.now() < deadline) {
          if (idle()) {
            const status = await window.congRead.search.status({ schemaVersion: 1, bookId })
            if (status.ok && status.value.state === 'ready' && idle()) return
          }
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        throw new Error('Current index benchmark timed out')
      } finally { dispose() }
    }, book.id)
    if (book.contentHash !== fixture.sample.sha256 || book.contentLength !== fixture.sample.utf16Units) throw new Error('Benchmark sample changed')
    const beforeBook = JSON.stringify(book), measurements = [], cacheFile = path.join(userData, 'search-cache', `${book.id}.sqlite`)
    const beforeCache = hash(await files.readFile(cacheFile))
    if (reader) {
      const guard = process.platform !== 'win32' ? null : await app.evaluateHandle(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0]
        const valid = () => !window.isDestroyed() && window.isVisible() && !window.isMinimized() &&
          window.getOpacity() === 1 && !window.isFocusable() && !window.isFocused()
        if (!valid()) throw new Error('Invalid background test window')
        let interrupted = false
        const interrupt = () => { interrupted = true }
        const events = ['hide', 'minimize', 'focus']
        for (const event of events) window.on(event, interrupt)
        return { finish: () => {
          for (const event of events) window.off(event, interrupt)
          return !interrupted && valid()
        } }
      })
      measurements.push(...await measureReaderSearch(page, fixture, SEARCH_BENCHMARK_ROUNDS, expectedReaderPage, readerFrameElapsed))
      if (guard && !await guard.evaluate(({ finish }) => finish())) throw new Error('Background test window was interrupted')
    } else for (const testCase of fixture.cases) {
      const samplesMs = []; let correct = true, total = 0
      for (let round = 0; round < SEARCH_BENCHMARK_ROUNDS; round++) {
        const result = await page.evaluate(async ({ bookId, keyword, pageSize }) => {
          const started = performance.now()
          const response = await window.congRead.search.query({ schemaVersion: 1, scope: { kind: 'book', bookId }, keyword, pageSize })
          const elapsedMs = performance.now() - started
          return { elapsedMs, response }
        }, { bookId: book.id, keyword: testCase.keyword, pageSize: SEARCH_BENCHMARK_PAGE_SIZE })
        samplesMs.push(result.elapsedMs)
        if (!result.response.ok || !checkBenchmarkPage(result.response.value, book.id, testCase.keyword, testCase.expected)) correct = false
        total = result.response.ok ? result.response.value.total ?? 0 : 0
      }
      measurements.push({ id: testCase.id, total, correct, samplesMs })
    }
    const current = await page.evaluate(() => window.congRead.listBooks())
    if (!current.ok || JSON.stringify(current.value[0]) !== beforeBook || hash(await files.readFile(cacheFile)) !== beforeCache ||
      hash(await files.readFile(source)) !== fixture.sample.sha256 ||
      hash(await files.readFile(path.join(userData, 'books', book.id, 'content.txt'))) !== fixture.sample.sha256) throw new Error('Benchmark modified read-only data')
    const summary = summarizeBenchmark(measurements)
    const report = { ...summary, ...(reader ? { metric: 'reader-enter-to-first-observed-result-frame-upper-bound' } : {}), runtime, machine: { osRelease: release(), cpu: cpus()[0]?.model ?? 'unknown', logicalCpus: cpus().length, ramBytes: totalmem() },
      sample: fixture.sample, cacheBytes: (await files.stat(cacheFile)).size }
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    if (record) writeBenchmarkRecord(root, buildBenchmarkRecord(report))
    if (!report.passed) process.exitCode = 1
  } finally {
    // close() waits for Electron exit and the application's task shutdown barrier before cleanup.
    if (app) await app.close()
    await files.rm(directory, { recursive: true, force: true })
  }
}
await run().catch(() => { process.stderr.write('搜索基准未完成；未输出用户数据或原始异常。\n'); process.exitCode = 1 })
