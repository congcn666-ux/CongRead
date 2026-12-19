// @vitest-environment node
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { DATABASE_MIGRATIONS } from '../../src/main/db/schema'
import {
  LegacyMigrationError,
  migrateLegacyStorage,
  type LegacyMigrationStage,
} from '../../src/main/db/legacy-migration'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { SettingsRepository } from '../../src/main/services/settings-repository'
import type { Book } from '../../src/shared/models'
import { DEFAULT_READER_SETTINGS, calculatePercentage } from '../../src/shared/models'

const roots: string[] = []
const runId = 'a'.repeat(32)
const now = '2026-09-05T12:00:00.000Z'
let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'congread-legacy-migration-'))
  roots.push(root)
})

afterEach(async () => {
  await Promise.all(roots.splice(0).map((candidate) => rm(candidate, { recursive: true, force: true })))
})

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function legacyBook(content: string, overrides: Partial<Book> = {}): Book {
  const anchorOffset = overrides.progress?.anchorOffset ?? 2
  return {
    id: '11111111-1111-4111-8111-111111111111',
    title: '长夜',
    originalFileName: '长夜.txt',
    originalPath: 'Z:\\私有来源\\长夜.txt',
    sourceEncoding: 'utf-8',
    contentHash: createHash('sha256').update(content, 'utf8').digest('hex'),
    contentLength: content.length,
    importedAt: '2026-09-01T00:00:00.000Z',
    lastReadAt: '2026-09-04T00:00:00.000Z',
    progress: {
      anchorOffset,
      percentage: calculatePercentage(anchorOffset, content.length),
      updatedAt: '2026-09-04T00:00:00.000Z',
    },
    ...overrides,
  }
}

async function writeLegacy(): Promise<{ book: Book; content: string }> {
  const content = '第一章\n长夜将尽'
  const book = legacyBook(content)
  await mkdir(path.join(root, 'books', book.id), { recursive: true })
  await writeFile(path.join(root, 'books', book.id, 'content.txt'), content, 'utf8')
  await writeFile(path.join(root, 'library.json'), JSON.stringify({ schemaVersion: 1, books: [book] }), 'utf8')
  await writeFile(path.join(root, 'settings.json'), JSON.stringify({ schemaVersion: 1, reader: { fontSize: 24 } }), 'utf8')
  return { book, content }
}

function options(onStage?: (stage: LegacyMigrationStage, context: {
  tempDatabasePath: string
  finalDatabasePath: string
  completeMarkerPath: string
}) => void | Promise<void>) {
  return { createRunId: () => runId, now: () => now, onStage }
}

async function expectReason(promise: Promise<unknown>, reason: LegacyMigrationError['reason']): Promise<void> {
  await expect(promise).rejects.toMatchObject({
    code: 'STORAGE_FAILED',
    reason,
    message: '旧版书库迁移未完成，原数据仍可继续使用。',
  })
}

function artifact(suffix: string): string {
  return path.join(root, 'congread-migration-' + runId + '.' + suffix)
}

async function expectAbsent(filename: string): Promise<void> {
  await expect(lstat(filename)).rejects.toMatchObject({ code: 'ENOENT' })
}

describe('DB-07 旧数据到 SQLite 原子迁移', () => {
  it('迁移不碰原文件，首次请求编码能力才补存 BOM 和换行，重开不依赖原路径', async () => {
    const { book, content } = await writeLegacy()
    book.originalPath = path.join(root, book.originalFileName)
    const raw = Buffer.from('\uFEFF' + content.replaceAll('\n', '\r\n'))
    const json = JSON.stringify({ schemaVersion: 1, books: [book] })
    await writeFile(book.originalPath, raw)
    await writeFile(path.join(root, 'library.json'), json)
    const result = await migrateLegacyStorage(root, options())
    if (result.status !== 'migrated') throw new Error('expected migrated')
    const copy = path.join(root, 'books', book.id, 'source.bin')
    await expectAbsent(copy)
    for (const first of [true, false]) {
      const connection = new DatabaseConnection(result.databasePath).open()
      try {
        const { library } = createSqliteRepositoryContext(connection)
        const service = new BookImportService(root, library)
        expect(await service.read(book.id)).toEqual({ book, text: content })
        if (first) await expectAbsent(copy)
        expect(await service.encodingSource(book.id)).toBe('available')
        expect(await readFile(copy)).toEqual(raw)
      } finally { connection.close() }
      if (first) {
        expect(await readFile(book.originalPath)).toEqual(raw)
        await rm(book.originalPath)
      }
    }
    expect(await readFile(path.join(root, 'library.json'), 'utf8')).toBe(json)
  })

  it('迁移原始 JSON、正文清单、书籍、进度和字号，旧数据不变且正式库可用 WAL 重开', async () => {
    const { book, content } = await writeLegacy()
    const legacyPaths = [
      path.join(root, 'library.json'),
      path.join(root, 'settings.json'),
      path.join(root, 'books', book.id, 'content.txt'),
    ]
    const before = await Promise.all(legacyPaths.map(async (filename) => ({
      bytes: await readFile(filename),
      mtimeMs: (await stat(filename)).mtimeMs,
    })))

    let temporaryJournalMode: unknown
    const result = await migrateLegacyStorage(root, options((stage, context) => {
      if (stage !== 'afterTempCreated') return
      const temporary = new DatabaseSync(context.tempDatabasePath)
      try {
        temporaryJournalMode = temporary.prepare('PRAGMA journal_mode').get()
      } finally {
        temporary.close()
      }
    }))
    expect(result.status).toBe('migrated')
    if (result.status !== 'migrated') throw new Error('expected migrated')
    expect(result).toMatchObject({
      runId,
      databasePath: path.join(root, 'congread.sqlite'),
      snapshotPath: artifact('snapshot.json'),
      markerPath: artifact('marker.complete.json'),
    })
    expect(temporaryJournalMode).toEqual({ journal_mode: 'delete' })
    await expectAbsent(artifact('temp.sqlite'))
    await expectAbsent(artifact('marker.pending.json'))
    await expectAbsent(path.join(root, 'congread-migration.lock'))
    for (const suffix of ['-journal', '-wal', '-shm']) await expectAbsent(artifact('temp.sqlite') + suffix)

    const storedSnapshot = await readFile(result.snapshotPath)
    expect(sha256(storedSnapshot)).toBe(result.sourceSnapshotHash)
    const snapshot = JSON.parse(storedSnapshot.toString('utf8')) as {
      sources: {
        libraryJson: { present: boolean; base64: string }
        settingsJson: { present: boolean; base64: string }
      }
      manifest: { books: Array<Record<string, unknown>>; settings: Record<string, unknown>; legacyBooksMustBeRetained: boolean }
    }
    expect(Buffer.from(snapshot.sources.libraryJson.base64, 'base64')).toEqual(before[0].bytes)
    expect(Buffer.from(snapshot.sources.settingsJson.base64, 'base64')).toEqual(before[1].bytes)
    expect(snapshot.manifest.settings).toEqual({ fontSize: 24 })
    expect(snapshot.manifest.books).toEqual([{
      id: book.id,
      contentRelativePath: 'books/' + book.id + '/content.txt',
      contentLength: content.length,
      contentByteLength: Buffer.byteLength(content),
      contentHash: book.contentHash,
    }])
    expect(snapshot.manifest.legacyBooksMustBeRetained).toBe(true)
    expect(storedSnapshot.toString('utf8')).not.toContain(book.originalPath)

    const markerBytes = await readFile(result.markerPath)
    const marker = JSON.parse(markerBytes.toString('utf8')) as {
      sourceSnapshot: { sha256: string; byteLength: number }
      database: { sha256: string; schemaVersion: number; migrationSetHash: string }
      legacyBooksMustBeRetained: boolean
    }
    expect(marker.sourceSnapshot).toMatchObject({ sha256: result.sourceSnapshotHash, byteLength: storedSnapshot.byteLength })
    expect(marker.database.sha256).toBe(sha256(await readFile(result.databasePath)))
    expect(marker.database.schemaVersion).toBe(DATABASE_MIGRATIONS.length)
    expect(marker.database.migrationSetHash).toBe(result.migrationSetHash)
    expect(marker.legacyBooksMustBeRetained).toBe(true)
    expect(markerBytes.toString('utf8')).not.toContain(book.originalPath)

    const connection = new DatabaseConnection(result.databasePath).open()
    try {
      expect(connection.database.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
      const repository = createSqliteRepositoryContext(connection, () => now)
      expect(await repository.library.list()).toEqual([book])
      expect(await repository.settings.get()).toEqual({ ...DEFAULT_READER_SETTINGS, fontSize: 24 })
      expect(connection.database.prepare('SELECT update_check_on_startup AS enabled FROM reader_settings WHERE id = 1').get())
        .toEqual({ enabled: 1 })
      expect(connection.database.prepare('SELECT run_id AS runId FROM legacy_migration_completion').get()).toEqual({ runId })
    } finally {
      connection.close()
    }
    const after = await Promise.all(legacyPaths.map(async (filename) => ({
      bytes: await readFile(filename),
      mtimeMs: (await stat(filename)).mtimeMs,
    })))
    expect(after).toEqual(before)
  })

  it('空书架与缺失 settings 迁移为可重开的空库和默认字号', async () => {
    const result = await migrateLegacyStorage(root, options())
    expect(result.status).toBe('migrated')
    const connection = new DatabaseConnection(path.join(root, 'congread.sqlite')).open()
    try {
      const repository = createSqliteRepositoryContext(connection, () => now)
      expect(await repository.library.list()).toEqual([])
      expect(await repository.settings.get()).toEqual(DEFAULT_READER_SETTINGS)
    } finally {
      connection.close()
    }
    const snapshot = JSON.parse(await readFile(artifact('snapshot.json'), 'utf8')) as {
      sources: { libraryJson: Record<string, unknown>; settingsJson: Record<string, unknown> }
    }
    expect(snapshot.sources).toEqual({
      libraryJson: { present: false, byteLength: 0, sha256: null, base64: null },
      settingsJson: { present: false, byteLength: 0, sha256: null, base64: null },
    })
  })

  it('迁移失败后在 JSON 回退期间保存主题和排版，重试保留所有设置及源文件', async () => {
    await writeLegacy()
    await expectReason(migrateLegacyStorage(root, options((stage) => {
      if (stage === 'afterImport') throw new Error('injected migration failure')
    })), 'FAILED')
    const databasePath = path.join(root, 'congread.sqlite')
    await expectAbsent(databasePath)

    const fallback = new SettingsRepository(root)
    const patch = { themeMode: 'sepia', fontFamily: '思源宋体', lineHeight: 2.5, contentWidth: 880 } as const
    const updated = { ...DEFAULT_READER_SETTINGS, fontSize: 24, ...patch }
    await expect(fallback.update(patch)).resolves.toEqual(updated)
    const filename = path.join(root, 'settings.json')
    const savedBytes = await readFile(filename)
    const result = await migrateLegacyStorage(root, { ...options(), createRunId: () => 'b'.repeat(32) })
    expect(result.status).toBe('migrated')
    expect(await readFile(filename)).toEqual(savedBytes)

    const repository = createSqliteRepositoryContext(new DatabaseConnection(databasePath).open(), () => now)
    try {
      await expect(repository.settings.get()).resolves.toEqual(updated)
      await expect(repository.readerSettings.getRecord()).resolves.toMatchObject({ theme: 'eye-care', lineHeight: 2.5 })
    } finally {
      repository.close()
    }
  })

  it('正式数据库已存在时拒绝迁移且不读取或覆盖其内容', async () => {
    const official = path.join(root, 'congread.sqlite')
    const sentinel = Buffer.from('existing official database')
    await writeFile(official, sentinel)
    await expectReason(migrateLegacyStorage(root, options()), 'ALREADY_MIGRATED')
    expect(await readFile(official)).toEqual(sentinel)
    expect(await readdir(root)).toEqual(['congread.sqlite'])
  })

  it('已有迁移锁时拒绝且绝不删除他人的锁', async () => {
    const lock = path.join(root, 'congread-migration.lock')
    await writeFile(lock, 'another run', 'utf8')
    await expectReason(migrateLegacyStorage(root, options()), 'MIGRATION_LOCKED')
    expect(await readFile(lock, 'utf8')).toBe('another run')
  })

  it.each(['snapshot.json', 'temp.sqlite', 'marker.pending.json', 'marker.complete.json'])(
    '本次命名的 %s 已存在时拒绝且不覆盖',
    async (suffix) => {
      const candidate = artifact(suffix)
      await writeFile(candidate, 'unowned', 'utf8')
      await expectReason(migrateLegacyStorage(root, options()), 'ARTIFACT_EXISTS')
      expect(await readFile(candidate, 'utf8')).toBe('unowned')
      await expectAbsent(path.join(root, 'congread-migration.lock'))
    },
  )

  it.each([
    'afterDiscovery',
    'afterSnapshot',
    'afterTempCreated',
    'afterImport',
    'afterValidation',
    'afterMarker',
    'afterClose',
    'beforeSwitch',
  ] as LegacyMigrationStage[])('在 %s 注入故障时不发布正式库，只保留已创建快照', async (failedStage) => {
    const { book } = await writeLegacy()
    const libraryBefore = await readFile(path.join(root, 'library.json'))
    await expectReason(migrateLegacyStorage(root, options((stage) => {
      if (stage === failedStage) throw new Error('injected')
    })), 'FAILED')
    await expectAbsent(path.join(root, 'congread.sqlite'))
    await expectAbsent(artifact('temp.sqlite'))
    await expectAbsent(artifact('marker.pending.json'))
    await expectAbsent(path.join(root, 'congread-migration.lock'))
    expect(await readFile(path.join(root, 'library.json'))).toEqual(libraryBefore)
    expect(await readFile(path.join(root, 'books', book.id, 'content.txt'), 'utf8')).toBe('第一章\n长夜将尽')
    if (failedStage === 'afterDiscovery') await expectAbsent(artifact('snapshot.json'))
    else expect((await lstat(artifact('snapshot.json'))).isFile()).toBe(true)
  })

  it('临时库在导入后被破坏时验证失败，坏库绝不切换', async () => {
    await writeLegacy()
    await expectReason(migrateLegacyStorage(root, options((stage, context) => {
      if (stage !== 'afterImport') return
      const database = new DatabaseSync(context.tempDatabasePath)
      try {
        database.exec('PRAGMA ignore_check_constraints = ON')
        database.prepare('UPDATE reading_progress SET percentage = 99').run()
      } finally {
        database.close()
      }
    })), 'VALIDATION_FAILED')
    await expectAbsent(path.join(root, 'congread.sqlite'))
    await expectAbsent(artifact('temp.sqlite'))
    expect((await lstat(artifact('snapshot.json'))).isFile()).toBe(true)
  })

  it.each([
    "UPDATE books SET author = '被篡改作者'",
    "INSERT INTO tags VALUES ('extra-tag', '额外数据', '" + now + "', '" + now + "')",
  ])('合法字段篡改或额外业务行也无法绕过完整验证：%s', async (sql) => {
    await writeLegacy()
    await expectReason(migrateLegacyStorage(root, options((stage, context) => {
      if (stage !== 'afterImport') return
      const database = new DatabaseSync(context.tempDatabasePath)
      try {
        database.exec(sql)
      } finally {
        database.close()
      }
    })), 'VALIDATION_FAILED')
    await expectAbsent(path.join(root, 'congread.sqlite'))
    await expectAbsent(artifact('temp.sqlite'))
  })

  it('导入事务内部故障时不发布部分数据库并只清理本次临时产物', async () => {
    await writeLegacy()
    let importedBookIndex: number | null = null
    await expectReason(migrateLegacyStorage(root, {
      ...options(),
      afterImportedBook: (bookIndex) => {
        importedBookIndex = bookIndex
        throw new Error('injected import transaction failure')
      },
    }), 'FAILED')
    expect(importedBookIndex).toBe(0)
    await expectAbsent(path.join(root, 'congread.sqlite'))
    await expectAbsent(artifact('temp.sqlite'))
    await expectAbsent(artifact('marker.pending.json'))
    expect((await lstat(artifact('snapshot.json'))).isFile()).toBe(true)
  })

  it('关闭后、切换前临时库被篡改时摘要复核拒绝发布', async () => {
    await writeLegacy()
    await expectReason(migrateLegacyStorage(root, options(async (stage, context) => {
      if (stage === 'beforeSwitch') await writeFile(context.tempDatabasePath, 'corrupt database', 'utf8')
    })), 'VALIDATION_FAILED')
    await expectAbsent(path.join(root, 'congread.sqlite'))
    await expectAbsent(artifact('temp.sqlite'))
  })

  it.each(['replace', 'rewrite'] as const)(
    'afterMarker 后 pending marker 被 %s 时不发布正式库且保留外来证据',
    async (mutation) => {
      await writeLegacy()
      const pendingPath = artifact('marker.pending.json')
      await expectReason(migrateLegacyStorage(root, options(async (stage) => {
        if (stage !== 'afterMarker') return
        if (mutation === 'replace') await rename(pendingPath, pendingPath + '.owned-original')
        await writeFile(pendingPath, 'foreign pending marker', 'utf8')
      })), 'VALIDATION_FAILED')
      await expectAbsent(path.join(root, 'congread.sqlite'))
      await expectAbsent(artifact('marker.complete.json'))
      expect(await readFile(pendingPath, 'utf8')).toBe('foreign pending marker')
      await expectAbsent(path.join(root, 'congread-migration.lock'))
    },
  )

  it('验证后旧 JSON 改变时拒绝切换并报告稳定来源变化错误', async () => {
    await writeLegacy()
    await expectReason(migrateLegacyStorage(root, options(async (stage) => {
      if (stage === 'afterValidation') {
        const libraryPath = path.join(root, 'library.json')
        await writeFile(libraryPath, (await readFile(libraryPath, 'utf8')) + ' ', 'utf8')
      }
    })), 'SOURCE_CHANGED')
    await expectAbsent(path.join(root, 'congread.sqlite'))
    await expectAbsent(artifact('temp.sqlite'))
  })

  it('最终发布钩子改变正文时再次发现并统一报告 SOURCE_CHANGED', async () => {
    const { book } = await writeLegacy()
    await expectReason(migrateLegacyStorage(root, options(async (stage) => {
      if (stage === 'beforeSwitch') {
        await writeFile(path.join(root, 'books', book.id, 'content.txt'), '发布前改变正文', 'utf8')
      }
    })), 'SOURCE_CHANGED')
    await expectAbsent(path.join(root, 'congread.sqlite'))
    await expectAbsent(artifact('temp.sqlite'))
  })

  it('最终发布钩子令来源无法再捕获时统一报告 SOURCE_CHANGED', async () => {
    const { book } = await writeLegacy()
    await expectReason(migrateLegacyStorage(root, options(async (stage) => {
      if (stage === 'beforeSwitch') {
        await rm(path.join(root, 'books', book.id, 'content.txt'))
      }
    })), 'SOURCE_CHANGED')
    await expectAbsent(path.join(root, 'congread.sqlite'))
    await expectAbsent(artifact('temp.sqlite'))
  })

  it.each(['temp', 'pending', 'sidecar'] as const)(
    '失败清理不删除被替换或无法证明归属的 %s 文件',
    async (target) => {
      await writeLegacy()
      let sentinelPath = ''
      await expectReason(migrateLegacyStorage(root, options(async (stage, context) => {
        if (target === 'temp' && stage === 'afterClose') {
          sentinelPath = context.tempDatabasePath
          await rename(sentinelPath, sentinelPath + '.owned-original')
          await writeFile(sentinelPath, 'foreign temp sentinel', 'utf8')
          throw new Error('injected after replacement')
        }
        if (target === 'pending' && stage === 'afterMarker') {
          sentinelPath = artifact('marker.pending.json')
          await rename(sentinelPath, sentinelPath + '.owned-original')
          await writeFile(sentinelPath, 'foreign marker sentinel', 'utf8')
          throw new Error('injected after replacement')
        }
        if (target === 'sidecar' && stage === 'afterTempCreated') {
          sentinelPath = context.tempDatabasePath + '-journal'
          await writeFile(sentinelPath, 'foreign sidecar sentinel', 'utf8')
          throw new Error('injected with foreign sidecar')
        }
      })), 'FAILED')
      expect(await readFile(sentinelPath, 'utf8')).toContain('foreign')
      await expectAbsent(path.join(root, 'congread.sqlite'))
    },
  )

  it('切换前正式路径被其他进程创建时不覆盖目标', async () => {
    await writeLegacy()
    const sentinel = Buffer.from('racing official database')
    await expectReason(migrateLegacyStorage(root, options(async (stage, context) => {
      if (stage === 'beforeSwitch') await writeFile(context.finalDatabasePath, sentinel)
    })), 'ALREADY_MIGRATED')
    expect(await readFile(path.join(root, 'congread.sqlite'))).toEqual(sentinel)
    await expectAbsent(artifact('temp.sqlite'))
  })

  it('数据库已原子发布但完成 marker 被抢占时返回待复核且绝不删除正式库', async () => {
    await writeLegacy()
    const foreignMarker = Buffer.from('another marker')
    const result = await migrateLegacyStorage(root, options(async (stage, context) => {
      if (stage === 'beforeMarkerPublish') await writeFile(context.completeMarkerPath, foreignMarker)
    }))
    expect(result).toMatchObject({
      status: 'switched_needs_review',
      runId,
      databasePath: path.join(root, 'congread.sqlite'),
      pendingMarkerPath: artifact('marker.pending.json'),
    })
    expect((await lstat(path.join(root, 'congread.sqlite'))).isFile()).toBe(true)
    expect(await readFile(artifact('marker.complete.json'))).toEqual(foreignMarker)
    expect((await lstat(artifact('marker.pending.json'))).isFile()).toBe(true)
  })

  it('正式数据库发布后 temp 路径被替换时返回待复核并保留外来文件', async () => {
    await writeLegacy()
    const result = await migrateLegacyStorage(root, options(async (stage, context) => {
      if (stage !== 'afterDatabasePublish') return
      await rename(context.tempDatabasePath, context.tempDatabasePath + '.owned-original')
      await writeFile(context.tempDatabasePath, 'foreign temp after publish', 'utf8')
    }))
    expect(result.status).toBe('switched_needs_review')
    expect((await lstat(path.join(root, 'congread.sqlite'))).isFile()).toBe(true)
    expect(await readFile(artifact('temp.sqlite'), 'utf8')).toBe('foreign temp after publish')
    await expectAbsent(path.join(root, 'congread-migration.lock'))
  })

  it('complete 发布后 pending 路径被替换时返回待复核并保留外来文件', async () => {
    await writeLegacy()
    const pendingPath = artifact('marker.pending.json')
    const result = await migrateLegacyStorage(root, options(async (stage) => {
      if (stage !== 'afterCompleteMarkerPublish') return
      await rename(pendingPath, pendingPath + '.owned-original')
      await writeFile(pendingPath, 'foreign pending after complete', 'utf8')
    }))
    expect(result.status).toBe('switched_needs_review')
    expect((await lstat(path.join(root, 'congread.sqlite'))).isFile()).toBe(true)
    expect((await lstat(artifact('marker.complete.json'))).isFile()).toBe(true)
    expect(await readFile(pendingPath, 'utf8')).toBe('foreign pending after complete')
    await expectAbsent(path.join(root, 'congread-migration.lock'))
  })

  it('complete 发布后的注入异常只撤掉仍可证明归属的 complete 链接', async () => {
    await writeLegacy()
    const result = await migrateLegacyStorage(root, options((stage) => {
      if (stage === 'afterCompleteMarkerPublish') throw new Error('injected after complete publication')
    }))
    expect(result.status).toBe('switched_needs_review')
    expect((await lstat(path.join(root, 'congread.sqlite'))).isFile()).toBe(true)
    await expectAbsent(artifact('marker.complete.json'))
    expect((await lstat(artifact('marker.pending.json'))).isFile()).toBe(true)
    await expectAbsent(path.join(root, 'congread-migration.lock'))
  })

  it('拒绝格式非法的 runId 和时间且不创建产物', async () => {
    await expectReason(migrateLegacyStorage(root, { createRunId: () => '../escape', now: () => now }), 'INVALID_RUNTIME')
    await expectReason(migrateLegacyStorage(root, { createRunId: () => runId, now: () => 'invalid' }), 'INVALID_RUNTIME')
    expect(await readdir(root)).toEqual([])
  })
})
