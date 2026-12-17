// @vitest-environment node
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import { prepareRebuiltChapters } from '../../src/main/services/chapters/rebuild'
import type { Book } from '../../src/shared/models'

const workerFile = path.resolve('.vite/test-chapter-rebuild/worker.cjs')
const bookId = '11111111-1111-4111-8111-111111111111'
const text = '第一卷 開端\n\n第一章 初見\n正文😀\n\n第二章 旅程\n尾聲'
let root: string

beforeAll(async () => {
  await build({ configFile: false, logLevel: 'silent', build: { ssr: path.resolve('src/main/services/chapters/worker-entry.ts'),
    outDir: path.dirname(workerFile), emptyOutDir: true, rollupOptions: { output: { format: 'cjs', entryFileNames: 'worker.cjs' } } } })
}, 30_000)
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'congread-chapter-rebuild-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

async function fixture() {
  const directory = path.join(root, 'books', bookId)
  await mkdir(directory, { recursive: true })
  const published = path.join(directory, 'content.txt'), stage = await mkdtemp(path.join(directory, '.encoding-'))
  const file = path.join(stage, 'content.txt')
  await writeFile(published, '现有正文'); await writeFile(file, text)
  const book: Book = {
    id: bookId, title: '测试书籍', originalFileName: 'source.txt', originalPath: path.join(root, 'source.txt'),
    sourceEncoding: 'big5', contentHash: createHash('sha256').update(text).digest('hex'), contentLength: text.length,
    importedAt: '2026-12-17T00:00:00.000Z', lastReadAt: null,
    progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
  }
  return { directory, published, stage, file, book }
}

describe('F08-05 编码候选章节预构建', () => {
  it('用暂存 UTF-8 正文生成可提交目录、独立代次和 UTF-16 定位，并保留现有正文与暂存文件', async () => {
    const { file, book, published, stage, directory } = await fixture()
    const result = await prepareRebuiltChapters(workerFile, file, book, new AbortController().signal)
    expect(result).toEqual({ bookId, contentHash: book.contentHash,
      generation: expect.stringMatching(/^[0-9a-f-]{36}$/), outline: analyzeTxtChapters(text) })
    expect(result.outline.chapters.at(-1)?.end.offset).toBe(text.length)
    expect(await readFile(published, 'utf8')).toBe('现有正文')
    expect(await readFile(file, 'utf8')).toBe(text)
    expect(await readdir(stage)).toEqual(['content.txt'])
    expect((await readdir(directory)).sort()).toEqual([path.basename(stage), 'content.txt'])
  })

  it('拒绝等长正文替换和候选长度错误', async () => {
    const { file, book } = await fixture()
    const signal = new AbortController().signal
    await expect(prepareRebuiltChapters(workerFile, file, { ...book, contentLength: book.contentLength + 1 }, signal))
      .rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    const replacement = text.replace('開', '新')
    await writeFile(file, replacement)
    await expect(prepareRebuiltChapters(workerFile, file, book, signal)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await readFile(file, 'utf8')).toBe(replacement)
  })

  it('拒绝现有正文、其他书籍的暂存文件和硬链接', async () => {
    const { file, book, published, stage } = await fixture()
    const signal = new AbortController().signal
    await expect(prepareRebuiltChapters(workerFile, published, book, signal)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await expect(prepareRebuiltChapters(workerFile, file, { ...book, id: '22222222-2222-4222-8222-222222222222' }, signal))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await link(file, path.join(stage, 'linked.txt'))
    await expect(prepareRebuiltChapters(workerFile, file, book, signal)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await readFile(file, 'utf8')).toBe(text)
  })

  it('启动前和启动后的取消均拒绝返回目录', async () => {
    const { file, book, published } = await fixture()
    const controller = new AbortController()
    const pending = prepareRebuiltChapters(workerFile, file, book, controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    await expect(prepareRebuiltChapters(workerFile, file, book, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(await readFile(published, 'utf8')).toBe('现有正文')
  })
})
