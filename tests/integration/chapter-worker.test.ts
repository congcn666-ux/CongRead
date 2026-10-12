// @vitest-environment node
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runChapterWorker } from '../../src/main/services/chapters/worker-client'
import { MAX_CHAPTER_CANONICAL_BYTES, type ChapterWorkerInput } from '../../src/main/services/chapters/worker-protocol'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import { CHAPTER_CORPUS } from '../fixtures/chapters/corpus'

const workerFile = path.resolve('.vite/test-chapter-worker/worker.cjs')
beforeAll(async () => {
  await build({ configFile: false, logLevel: 'silent', build: { ssr: path.resolve('src/main/services/chapters/worker-entry.ts'),
    outDir: path.dirname(workerFile), emptyOutDir: true, rollupOptions: { output: { format: 'cjs', entryFileNames: 'worker.cjs' } } } })
}, 30_000)
let root: string, userData: string
const bookId = '11111111-1111-4111-8111-111111111111'
beforeEach(async () => { root = await files.mkdtemp(path.join(tmpdir(), 'congread-chapter-worker-')); userData = path.join(root, 'data') })
afterEach(async () => { await files.rm(root, { recursive: true, force: true }) })
async function fixture(text = '第一卷 起点\n\n第一章 初见\n正文😀\n\n第二章 后续\n尾声') {
  const directory = path.join(userData, 'books', bookId), filename = path.join(directory, 'content.txt')
  await files.mkdir(directory, { recursive: true }); await files.writeFile(filename, text)
  const input: Omit<ChapterWorkerInput, 'cancellation'> = { schemaVersion: 1, userData, bookId,
    contentHash: createHash('sha256').update(text).digest('hex'), contentLength: text.length }
  return { directory, filename, input }
}
async function run(input: Omit<ChapterWorkerInput, 'cancellation'>, report: (completed: number, total: number) => void = () => undefined,
  signal = new AbortController().signal, file = workerFile, timeoutMs?: number) {
  return runChapterWorker(file, input, signal, report, { timeoutMs })
}
const failure = { code: 'STORAGE_FAILED', message: '章节分析失败，可稍后重试。' }

describe('F01-05C2 真实只读章节线程', () => {
  it.each(CHAPTER_CORPUS)('$id 返回与真实算法一致的目录、身份和完成进度，不写入原文或旁文件', async (sample) => {
    const text = sample.lines.join('\n'), f = await fixture(text), before = await files.readFile(f.filename)
    const progress: Array<[number, number]> = []
    const result = await run(f.input, (completed, total) => progress.push([completed, total]))
    expect(result.outline).toEqual(analyzeTxtChapters(text))
    expect(result.bookId).toBe(bookId); expect(result.contentHash).toBe(f.input.contentHash)
    const identity = await files.lstat(f.filename, { bigint: true })
    expect(result.source).toMatchObject({ dev: String(identity.dev), ino: String(identity.ino), size: before.length,
      mtimeNs: String(identity.mtimeNs), ctimeNs: String(identity.ctimeNs) })
    const total = Math.max(1, text.length * 2)
    expect(progress[0]).toEqual([0, total]); expect(progress.at(-1)).toEqual([total, total])
    expect(progress.slice(1).every(([completed, count], i) => completed >= progress[i][0] && count === total)).toBe(true)
    expect((await files.readFile(f.filename)).equals(before)).toBe(true)
    expect(await files.readdir(f.directory)).toEqual(['content.txt'])
  })

  it('长正文实际扫描时 Main 仍响应，计算期可取消并等待退出，不返回半份目录', async () => {
    const f = await fixture('body\n'.repeat(1_000_000)), before = await files.readFile(f.filename)
    let ticks = 0
    const timer = setInterval(() => ticks++, 5)
    try { expect((await run(f.input)).outline.chapters).toEqual([]) } finally { clearInterval(timer) }
    expect(ticks).toBeGreaterThan(0)
    const controller = new AbortController(); let computing = false
    await expect(run(f.input, (completed, total) => {
      if (completed > f.input.contentLength && completed < total) { computing = true; controller.abort() }
    }, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED', message: '章节分析已取消。' })
    expect(computing).toBe(true)
    await expect(run(f.input, undefined, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' })
    expect((await files.readFile(f.filename)).equals(before)).toBe(true)
    expect(await files.readdir(f.directory)).toEqual(['content.txt'])
  }, 30_000)

  it('规范 UTF-8 副本可大于原文件 20 MiB 上限，不将合法解码扩张误判为超量', async () => {
    const f = await fixture('中'.repeat(7 * 1024 * 1024))
    expect((await files.lstat(f.filename)).size).toBeGreaterThan(20 * 1024 * 1024)
    expect((await run(f.input)).outline).toMatchObject({ contentLength: f.input.contentLength, chapters: [] })
  }, 30_000)

  it.each(['hash', 'length', 'utf8', 'oversize', 'owner', 'intent', 'hardlink', 'junction'])('拒绝 %s 不可信规范副本，不更改或删除未知产物', async (kind) => {
    const f = await fixture()
    if (kind === 'hash') f.input = { ...f.input, contentHash: 'f'.repeat(64) }
    if (kind === 'length') f.input = { ...f.input, contentLength: f.input.contentLength - 1 }
    if (kind === 'utf8') await files.writeFile(f.filename, Buffer.from([0xc3, 0x28]))
    if (kind === 'oversize') await files.truncate(f.filename, MAX_CHAPTER_CANONICAL_BYTES + 1)
    if (kind === 'owner' || kind === 'intent') await files.writeFile(path.join(f.directory, kind === 'owner' ? 'import.owner.json' : 'import.pending.json'), 'unknown control')
    if (kind === 'hardlink') await files.link(f.filename, path.join(f.directory, 'keep-link.txt'))
    if (kind === 'junction') {
      const original = f.directory + '-retained'; await files.rename(f.directory, original)
      await files.symlink(original, f.directory, process.platform === 'win32' ? 'junction' : 'dir')
    }
    const before = await files.lstat(f.filename), names = await files.readdir(f.directory)
    const bytes = kind === 'oversize' ? null : await files.readFile(f.filename)
    const controls = await Promise.all(names.filter((name) => name.endsWith('.json')).map(async (name) =>
      [name, await files.readFile(path.join(f.directory, name))] as const))
    await expect(run(f.input)).rejects.toMatchObject(failure)
    const after = await files.lstat(f.filename)
    expect([after.size, after.mtimeMs, after.ctimeMs]).toEqual([before.size, before.mtimeMs, before.ctimeMs])
    if (bytes) expect((await files.readFile(f.filename)).equals(bytes)).toBe(true)
    for (const [name, control] of controls) expect((await files.readFile(path.join(f.directory, name))).equals(control)).toBe(true)
    expect(await files.readdir(f.directory)).toEqual(names)
  })

  it('计算期原文被外部改动时拒绝结果，线程不偷偷修复正文', async () => {
    const f = await fixture('body\n'.repeat(1_000_000)); let changed = false
    await expect(run(f.input, (completed, total) => {
      if (!changed && completed > f.input.contentLength && completed < total) {
        changed = true; writeFileSync(f.filename, 'external change')
      }
    })).rejects.toMatchObject(failure)
    expect(changed).toBe(true)
    expect(await files.readFile(f.filename, 'utf8')).toBe('external change')
  }, 30_000)

  it('启动失败、线程异常及报告器失败只返回固定错误并实际退出', async () => {
    const f = await fixture(), before = await files.readFile(f.filename)
    for (const filename of ['not-absolute.cjs', path.join(root, 'private-missing.cjs')]) {
      await expect(run(f.input, undefined, undefined, filename)).rejects.toMatchObject(failure)
    }
    await expect(run(f.input, () => { throw new Error('private reporter error') })).rejects.toMatchObject(failure)
    const bad = path.join(root, 'bad-worker.cjs'); await files.writeFile(bad, "throw new Error('private source path and body');")
    await expect(run(f.input, undefined, undefined, bad)).rejects.toMatchObject(failure)
    expect((await files.readFile(f.filename)).equals(before)).toBe(true)
  })

  it.each(['no-result', 'failed-hang', 'progress-regression', 'wrong-total', 'early-complete', 'extra-message', 'complete-hang'])('真实异常脚本 %s 不会伪装成功或遗留活动线程', async (mode) => {
    const f = await fixture(''), script = path.join(root, 'protocol-worker.cjs'), progress: number[] = []
    const complete = { type: 'complete', result: { bookId, contentHash: f.input.contentHash,
      outline: analyzeTxtChapters(''), source: { dev: '1', ino: '2', size: 0, mtimeNs: '1', ctimeNs: '1', folderDev: '1', folderIno: '3' } } }
    const zero = "p.postMessage({type:'progress',completedUnits:0,totalUnits:1});"
    const finish = "p.postMessage({type:'progress',completedUnits:1,totalUnits:1});p.postMessage(" + JSON.stringify(complete) + ');'
    const code: Record<string, string> = {
      'no-result': '', 'failed-hang': "p.postMessage({type:'failed'});setInterval(()=>{},10);",
      'progress-regression': zero + "p.postMessage({type:'progress',completedUnits:1,totalUnits:1});p.postMessage({type:'progress',completedUnits:0,totalUnits:1});",
      'wrong-total': "p.postMessage({type:'progress',completedUnits:0,totalUnits:2});", 'early-complete': 'p.postMessage(' + JSON.stringify(complete) + ');',
      'extra-message': zero + finish + "p.postMessage({type:'failed',message:'private'});",
      'complete-hang': zero + finish + 'setInterval(()=>{},10);',
    }
    await files.writeFile(script, "const{parentPort:p}=require('node:worker_threads');" + code[mode])
    await expect(run(f.input, (completed) => progress.push(completed), undefined, script, 500)).rejects.toMatchObject(failure)
    if (mode === 'complete-hang') expect(progress).toEqual([0, 1])
  })
})
