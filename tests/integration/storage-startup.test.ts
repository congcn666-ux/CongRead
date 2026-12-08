// @vitest-environment node
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import {
  createStorageLogger,
  prepareApplicationStorage,
  STABLE_MARKER_NAME,
  type StorageLogRecord,
} from '../../src/main/db/storage-startup'
import type { Book } from '../../src/shared/models'
import { DEFAULT_READER_SETTINGS, calculatePercentage } from '../../src/shared/models'

const roots: string[] = []
const runId = 'd'.repeat(32)
const nextRunId = 'e'.repeat(32)
const now = '2026-09-06T01:00:00.000Z'
let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'congread-storage-startup-'))
  roots.push(root)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((candidate) => rm(candidate, { recursive: true, force: true })))
})

async function absent(filename: string): Promise<void> {
  await expect(lstat(filename)).rejects.toMatchObject({ code: 'ENOENT' })
}

async function writeLegacy(): Promise<{ book: Book; files: Map<string, Buffer> }> {
  const content = '第一章\n旧版进度与字号必须原样升级。\n'.repeat(20)
  const anchorOffset = 42
  const book: Book = {
    id: '11111111-1111-4111-8111-111111111111',
    title: '不应进入日志的书名',
    originalFileName: '旧版样书.txt',
    originalPath: 'Z:\\绝密来源\\旧版样书.txt',
    sourceEncoding: 'utf-8',
    contentHash: createHash('sha256').update(content).digest('hex'),
    contentLength: content.length,
    importedAt: '2026-09-01T00:00:00.000Z',
    lastReadAt: '2026-09-05T00:00:00.000Z',
    progress: {
      anchorOffset,
      percentage: calculatePercentage(anchorOffset, content.length),
      updatedAt: '2026-09-05T00:00:00.000Z',
    },
  }
  const library = Buffer.from(JSON.stringify({ schemaVersion: 1, books: [book] }))
  const settings = Buffer.from(JSON.stringify({ schemaVersion: 1, reader: { fontSize: 27 } }))
  const body = Buffer.from(content)
  const bodyPath = path.join(root, 'books', book.id, 'content.txt')
  await mkdir(path.dirname(bodyPath), { recursive: true })
  await writeFile(path.join(root, 'library.json'), library)
  await writeFile(path.join(root, 'settings.json'), settings)
  await writeFile(bodyPath, body)
  return { book, files: new Map([
    [path.join(root, 'library.json'), library],
    [path.join(root, 'settings.json'), settings],
    [bodyPath, body],
  ]) }
}

function options(createRunId = runId, logger?: (record: Readonly<StorageLogRecord>) => void) {
  return { migration: { createRunId: () => createRunId, now: () => now }, now: () => now, logger }
}

describe('DB-09 生产启动协调与稳定标记', () => {
  it('仓储 smoke 后选择共享 SQLite，窗口门禁前不标 stable，标记后可重开且旧文件字节保留', async () => {
    const { book, files } = await writeLegacy()
    const prepared = await prepareApplicationStorage(root, options())
    expect(prepared.backend).toBe('sqlite')
    expect(await prepared.repositories?.library.list()).toEqual([book])
    expect(await prepared.repositories?.settings.get()).toEqual({ ...DEFAULT_READER_SETTINGS, fontSize: 27 })
    await absent(path.join(root, STABLE_MARKER_NAME))

    expect(await prepared.markStable()).toBe('created')
    const stableBytes = await readFile(path.join(root, STABLE_MARKER_NAME))
    const snapshotPath = path.join(root, `congread-migration-${runId}.snapshot.json`)
    const snapshotBytes = await readFile(snapshotPath)
    const initialDatabaseSize = (await lstat(path.join(root, 'congread.sqlite'))).size
    const stableText = stableBytes.toString('utf8')
    expect(stableText).not.toContain(book.title)
    expect(stableText).not.toContain(book.originalPath)
    for (const [filename, bytes] of files) expect(await readFile(filename)).toEqual(bytes)
    for (let index = 0; index < 300; index += 1) {
      const suffix = index.toString(16).padStart(12, '0')
      await prepared.repositories?.library.add({
        ...book,
        id: `22222222-2222-4222-8222-${suffix}`,
        title: `增长测试 ${index}`,
        originalFileName: `growth-${index}.txt`,
        originalPath: `Z:\\growth\\${index}.txt`,
        contentHash: createHash('sha256').update(`growth-${index}`).digest('hex'),
        progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
        lastReadAt: null,
      })
    }
    prepared.close()
    prepared.close()
    expect((await lstat(path.join(root, 'congread.sqlite'))).size).toBeGreaterThan(initialDatabaseSize)

    const direct = new DatabaseConnection(path.join(root, 'congread.sqlite')).open()
    direct.close()
    const reopened = await prepareApplicationStorage(root, options(nextRunId))
    expect(reopened.backend).toBe('sqlite')
    expect(reopened.runId).toBe(runId)
    expect(await reopened.markStable()).toBe('ready')
    expect(await readFile(path.join(root, STABLE_MARKER_NAME))).toEqual(stableBytes)
    expect(await readFile(snapshotPath)).toEqual(snapshotBytes)
    reopened.close()
  })

  it('损坏旧数据时不伪装成功、不创建正式库或 stable，修复后下次启动可迁移', async () => {
    const broken = Buffer.from('{broken private body')
    await writeFile(path.join(root, 'library.json'), broken)
    const fallback = await prepareApplicationStorage(root, options())
    expect(fallback.backend).toBe('legacy')
    expect(fallback.repositories).toBeUndefined()
    expect(await fallback.markStable()).toBe('not_applicable')
    expect(await readFile(path.join(root, 'library.json'))).toEqual(broken)
    await absent(path.join(root, 'congread.sqlite'))
    await absent(path.join(root, STABLE_MARKER_NAME))

    await rm(path.join(root, 'library.json'))
    await writeLegacy()
    const retried = await prepareApplicationStorage(root, options(nextRunId))
    expect(retried.backend).toBe('sqlite')
    expect(await retried.markStable()).toBe('created')
    retried.close()
  })

  it('final 存在但完成链不可信时绝不迁移覆盖并回退 legacy', async () => {
    await writeLegacy()
    const final = path.join(root, 'congread.sqlite')
    const sentinel = Buffer.from('untrusted existing final')
    await writeFile(final, sentinel)
    const prepared = await prepareApplicationStorage(root, options())
    expect(prepared.backend).toBe('legacy')
    expect(await readFile(final)).toEqual(sentinel)
    await absent(path.join(root, STABLE_MARKER_NAME))
  })

  it('孤立 stable 不被信任或覆盖，完成链验证后仍要求人工复核 stable', async () => {
    await writeLegacy()
    const stable = path.join(root, STABLE_MARKER_NAME)
    const sentinel = Buffer.from('{"foreign":"stable"}')
    await writeFile(stable, sentinel)
    const prepared = await prepareApplicationStorage(root, options())
    expect(prepared.backend).toBe('sqlite')
    await expect(prepared.markStable()).rejects.toBeInstanceOf(Error)
    expect(await readFile(stable)).toEqual(sentinel)
    prepared.close()
  })

  it('超过 stable 控制文件上限一个字节时有界拒绝且不覆盖', async () => {
    await writeLegacy()
    const stable = path.join(root, STABLE_MARKER_NAME)
    const oversized = Buffer.alloc(1024 * 1024 + 1, 0x20)
    await writeFile(stable, oversized)
    const prepared = await prepareApplicationStorage(root, options())
    expect(prepared.backend).toBe('sqlite')
    await expect(prepared.markStable()).rejects.toBeInstanceOf(Error)
    expect((await readFile(stable)).equals(oversized)).toBe(true)
    prepared.close()
  })

  it('结构化日志只含 allowlist，不泄漏异常正文、书名、路径或堆栈', async () => {
    const records: Readonly<StorageLogRecord>[] = []
    const consoleLines: string[] = []
    vi.spyOn(console, 'info').mockImplementation((line) => consoleLines.push(String(line)))
    const consoleLogger = createStorageLogger()
    const logger = (record: Readonly<StorageLogRecord>) => {
      records.push(record)
      consoleLogger(record)
    }
    await writeFile(path.join(root, 'library.json'), '{正文 secret Z:\\\\private\\\\book.txt')
    const prepared = await prepareApplicationStorage(root, options(runId, logger))
    expect(prepared.backend).toBe('legacy')
    const serialized = JSON.stringify({ records, consoleLines })
    expect(serialized).not.toContain('正文')
    expect(serialized).not.toContain('secret')
    expect(serialized).not.toContain('private')
    expect(serialized).not.toContain('stack')
    expect(consoleLines.every((line) => {
      const parsed = JSON.parse(line) as Record<string, unknown>
      return Object.keys(parsed).every((key) => ['event', 'result', 'reason', 'stage', 'runId'].includes(key))
    })).toBe(true)
    for (const record of records) {
      expect(Object.keys(record).every((key) => ['event', 'result', 'reason', 'stage', 'runId'].includes(key))).toBe(true)
    }
  })
})
