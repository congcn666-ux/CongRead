import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { _electron as electron, expect } from '@playwright/test'
import iconv from 'iconv-lite'
import { buildLab } from './encoding-lab.mjs'

const { file } = await buildLab()
await mkdir('out', { recursive: true })
const root = await mkdtemp(path.resolve('out/encoding-lab-'))
const profile = path.join(root, 'profile')
const source = path.join(root, '编码样书.txt')
await cp('package.json', path.join(root, 'package.json'))
for (const part of ['build', 'renderer']) {
  await cp('.vite/' + part, path.join(root, '.vite', part), { recursive: true })
}
const head = '繁體中文\n閱讀測試\n'
const filler = ('shore wind stars and water '.repeat(100) + '\n').repeat(59)
const blocks = Array.from({ length: 128 }, (_, i) => filler + String(i).padStart(4, '0') + ' lighthouse at sea.\n')
const raw = iconv.encode(head + blocks.join(''), 'big5')
assert.ok(raw.length > 19 * 1024 ** 2 && raw.length < 20 * 1024 ** 2)
await writeFile(source, raw)
const env = { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source }
delete env.ELECTRON_RUN_AS_NODE
const app = await electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: [root], env })
try {
  const page = await app.firstWindow()
  page.setDefaultTimeout(30000)
  await page.getByRole('button', { name: '选择电子书' }).press('Enter')
  const open = page.getByRole('button', { name: '打开《编码样书》' })
  await open.waitFor()
  const [book] = await page.evaluate(async () => (await window.congRead.listBooks()).value)
  assert.equal(book.sourceEncoding, 'gb18030')
  await page.waitForFunction(async bookId => {
    const status = await window.congRead.search.status({ schemaVersion: 1, bookId })
    return status.ok && status.value.state === 'ready'
  }, book.id, { polling: 250, timeout: 120000 })
  await expect.poll(async () => {
    try {
      const marker = await readFile(path.join(profile, 'books', book.id, 'processing.pending.json'), 'utf8')
      return JSON.parse(marker).pending.length
    } catch (error) {
      if (error.code === 'ENOENT') return 0
      throw error
    }
  }, { timeout: 120000 }).toBe(0)
  const durations = await page.evaluate(async () => {
    const tasks = await new Promise(resolve => {
      const dispose = window.congRead.tasks.subscribe(snapshot => {
        if (['analyze', 'index'].every(type => snapshot.some(t => t.type === type && t.state === 'succeeded'))) {
          resolve(snapshot)
        }
      })
      setTimeout(() => { dispose(); resolve([]) }, 3000)
    })
    return tasks.filter(t => ['analyze', 'index'].includes(t.type) && t.startedAt && t.finishedAt)
      .map(t => ({ type: t.type, ms: Date.parse(t.finishedAt) - Date.parse(t.startedAt) }))
  })
  assert.ok(durations.length >= 2)
  console.log(JSON.stringify({ durations }))
  const db = new DatabaseSync(path.join(profile, 'congread.sqlite'))
  try {
    const add = db.prepare("INSERT INTO annotations(id,book_id,kind,locator_schema_version,locator_format,start_locator_json,quote,created_at,updated_at) VALUES(?,?,'bookmark',1,'txt',?,?,?,?)")
    const now = new Date().toISOString()
    const original = iconv.decode(raw, 'gb18030')
    db.exec('BEGIN')
    for (const offset of [1, ...blocks.map((block, i) => head.length + block.length * i + filler.length)]) {
      add.run(randomUUID(), book.id, JSON.stringify({ schemaVersion: 1, format: 'txt', offset }),
        original.slice(offset, offset + 16), now, now)
    }
    db.exec('COMMIT')
  } finally { db.close() }
  await open.press('Enter')
  await page.getByRole('button', { name: '排版', exact: true }).press('Enter')
  const dialog = page.getByRole('dialog', { name: '文本编码' })
  let expected
  const engines = ['scalar', 'batch']
  for (let round = 0; round <= 5; round++) {
    for (let i = 0; i < engines.length; i++) {
      const engine = engines[(i + round) % engines.length]
      // Only the freshly copied test bundle gets the lab worker.
      const options = JSON.stringify({ engine, desktop: true })
      await writeFile(path.join(root, '.vite/build/encoding-worker.js'),
        "Object.assign(require('node:worker_threads').workerData," + options + ");require(" + JSON.stringify(file) + ")")
      await page.getByRole('button', { name: '编码 · GB18030' }).press('Enter')
      await dialog.getByLabel('候选编码').selectOption('big5')
      const apply = dialog.getByRole('button', { name: '切换到 BIG5' })
      await apply.waitFor()
      const start = performance.now()
      await apply.press('Enter')
      const result = dialog.getByRole('alert')
      await result.waitFor()
      const elapsedMs = Math.round(performance.now() - start)
      const summary = await result.textContent()
      assert.match(summary, /未找到 1 处/)
      assert.match(summary, /已匹配 12[89] 处/)
      expected ??= summary
      assert.equal(summary, expected)
      console.log(JSON.stringify({ engine, round, elapsedMs, bytes: raw.length }))
      await dialog.getByRole('button', { name: '取消', exact: true }).press('Enter')
    }
  }
  assert.deepEqual(await readFile(source), raw)
  assert.equal((await page.evaluate(async () => (await window.congRead.listBooks()).value[0])).contentHash, book.contentHash)
} finally {
  await app.close()
  if (path.dirname(root) === path.resolve('out') && path.basename(root).startsWith('encoding-lab-')) {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}
