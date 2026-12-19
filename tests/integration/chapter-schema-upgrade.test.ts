// @vitest-environment node
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DATABASE_MIGRATIONS } from '../../src/main/db/schema'
import { migrationSetHash, type SchemaMigration } from '../../src/main/db/migrations'
import type { PreparedApplicationStorage } from '../../src/main/db/storage-startup'
import type { Book } from '../../src/shared/models'
import { DEFAULT_READER_SETTINGS } from '../../src/shared/models'
import { createTxtChapterId } from '../../src/main/db/chapters-repository'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'

const now = '2026-10-12T00:00:00.000Z'
const runId = 'c'.repeat(32)
const options = { migration: { createRunId: () => runId, now: () => now }, now: () => now }
const stores: PreparedApplicationStorage[] = []
let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'congread-chapter-upgrade-'))
})
afterEach(async () => {
  for (const store of stores.splice(0)) store.close()
  vi.doUnmock('../../src/main/db/schema')
  vi.resetModules()
  await rm(root, { recursive: true, force: true })
})

async function startupWith(migrations: readonly SchemaMigration[] = DATABASE_MIGRATIONS) {
  vi.doUnmock('../../src/main/db/schema')
  vi.resetModules()
  if (migrations !== DATABASE_MIGRATIONS) {
    vi.doMock('../../src/main/db/schema', () => ({ DATABASE_MIGRATIONS: migrations }))
  }
  const { prepareApplicationStorage } = await import('../../src/main/db/storage-startup')
  const store = await prepareApplicationStorage(root, options)
  stores.push(store)
  return store
}

function inspect<T>(operation: (database: DatabaseSync) => T, readOnly = true): T {
  const db = new DatabaseSync(path.join(root, 'congread.sqlite'), { readOnly })
  try {
    db.exec('PRAGMA foreign_keys = ON')
    return operation(db)
  } finally { db.close() }
}

function facts() {
  return inspect((db) => Object.fromEntries([
    'books', 'reading_progress', 'reader_settings', 'legacy_migration_completion',
    'chapters', 'annotations', 'tags', 'book_tags', 'reading_sessions', 'assets', 'import_jobs', 'import_items',
  ].map((table) => [table, db.prepare(table === 'reader_settings'
    ? `SELECT id, schema_version, theme, font_family, font_size, line_height, paragraph_spacing,
      content_width, text_align, reading_mode, updated_at FROM reader_settings`
    : `SELECT * FROM ${table}`).all()])))
}

function storedUpdateCheck() {
  const columns = inspect((db) => db.prepare("SELECT name FROM pragma_table_info('reader_settings')").all()) as { name: string }[]
  if (!columns.some((column) => column.name === 'update_check_on_startup')) return null
  return inspect((db) => db.prepare('SELECT update_check_on_startup AS enabled FROM reader_settings WHERE id = 1').get())
}

async function files(names: readonly string[]) {
  return new Map(await Promise.all(names.map(async (name) => [name, await readFile(path.join(root, name))] as const)))
}
async function expectFiles(before: ReadonlyMap<string, Buffer>) {
  for (const [name, bytes] of before) expect((await readFile(path.join(root, name))).equals(bytes), name).toBe(true)
}

async function writeLegacy() {
  const content = '第一卷 起点\n\n第一章 新程\n正文😀\n'.repeat(20)
  const book: Book = {
    id: '11111111-1111-4111-8111-111111111111', title: '升级样本', originalFileName: '升级.txt',
    originalPath: 'Z:\\private-test\\升级.txt', sourceEncoding: 'utf-8',
    contentHash: createHash('sha256').update(content).digest('hex'), contentLength: content.length,
    importedAt: now, lastReadAt: null, progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
  }
  const body = `books/${book.id}/content.txt`
  await mkdir(path.join(root, 'books', book.id), { recursive: true })
  await writeFile(path.join(root, body), content)
  await writeFile(path.join(root, 'library.json'), JSON.stringify({ schemaVersion: 1, books: [book] }))
  await writeFile(path.join(root, 'settings.json'), JSON.stringify({ schemaVersion: 1, reader: { fontSize: 20 } }))
  return { book, body }
}

async function createV2(stable = true) {
  const { book, body } = await writeLegacy()
  // Construct the real historical v2 chain with the original, unchanged migrations.
  // No production bypass, hand-written marker, or real user fixture is involved.
  const old = await startupWith(DATABASE_MIGRATIONS.slice(0, 2))
  expect(old.backend).toBe('sqlite')
  if (stable) expect(await old.markStable()).toBe('created')
  const updated = await old.repositories!.library.updateProgress(book.id, 82)
  await old.repositories!.settings.update({ fontSize: 31 })
  const added = await old.repositories!.library.add({
    ...book, id: '22222222-2222-4222-8222-222222222222', title: '迁移后导入',
    contentHash: createHash('sha256').update('new self-authored body').digest('hex'),
  })
  old.close()
  inspect((db) => {
    const locator = JSON.stringify({ schemaVersion: 1, format: 'txt', offset: 0 })
    db.prepare(`INSERT INTO chapters (id, book_id, title, level, sort_order, locator_schema_version,
      locator_format, start_locator_json, rule_version) VALUES ('existing-chapter', ?, '第一卷 起点', 0, 0, 1, 'txt', ?, 1)`)
      .run(book.id, locator)
    db.prepare(`INSERT INTO annotations (id, book_id, kind, chapter_id, locator_schema_version,
      locator_format, start_locator_json, created_at, updated_at)
      VALUES ('existing-mark', ?, 'bookmark', 'existing-chapter', 1, 'txt', ?, ?, ?)`)
      .run(book.id, locator, now, now)
  }, false)
  const proofNames = [`congread-migration-${runId}.marker.complete.json`, `congread-migration-${runId}.snapshot.json`]
  if (stable) proofNames.push('congread-migration.stable.json')
  const retained = await files(['library.json', 'settings.json', body, ...proofNames])
  const marker = JSON.parse(retained.get(proofNames[0])!.toString('utf8')) as { database: { schemaVersion: number; migrationSetHash: string } }
  expect(marker.database).toMatchObject({ schemaVersion: 2, migrationSetHash: migrationSetHash(DATABASE_MIGRATIONS.slice(0, 2)) })
  return { book, updated, added, retained, facts: facts(), migrations: inspect((db) => db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()) }
}

describe('F01-05A 已发布 v2 的目录元数据升级', () => {
  it('已发布v3的隐藏目录升级到v4并重入，保留完成链、JSON、正文和迁移后阅读事实', async () => {
    const { book, body } = await writeLegacy()
    const v3 = await startupWith(DATABASE_MIGRATIONS.slice(0, 3))
    expect(v3.backend).toBe('sqlite'); expect(await v3.markStable()).toBe('created')
    await v3.repositories!.library.updateProgress(book.id, 82)
    await v3.repositories!.settings.update({ fontSize: 29 }); v3.close()
    const content = await readFile(path.join(root, body), 'utf8'), outline = analyzeTxtChapters(content)
    inspect((db) => {
      const ids = outline.chapters.map((row) => createTxtChapterId(book.id, book.contentHash, row.start.offset))
      for (const row of outline.chapters) db.prepare(`INSERT INTO chapters (id, book_id, parent_id, title, level, sort_order,
        locator_schema_version, locator_format, start_locator_json, end_locator_json, rule_version, hidden)
        VALUES (?, ?, ?, ?, ?, ?, 1, 'txt', ?, ?, 1, ?)`).run(ids[row.order], book.id,
          row.parentOrder === null ? null : ids[row.parentOrder], row.title, row.level, row.order,
          JSON.stringify(row.start), JSON.stringify(row.end), row.order === 1 ? 1 : 0)
      db.prepare("INSERT INTO chapter_analyses VALUES (?, 'txt', ?, ?, 1, ?, ?, ?)")
        .run(book.id, book.contentHash, book.contentLength, '11111111-1111-4111-8111-111111111111', outline.chapters.length, now)
    }, false)
    const before = facts(), migrations = inspect((db) => db.prepare('SELECT * FROM schema_migrations').all())
    const retained = await files(['library.json', 'settings.json', body, 'congread-migration.stable.json',
      `congread-migration-${runId}.marker.complete.json`, `congread-migration-${runId}.snapshot.json`])
    for (let n = 0; n < 2; n++) {
      const current = await startupWith()
      expect(current.backend).toBe('sqlite')
      expect((await current.repositories!.library.get(book.id)).progress.anchorOffset).toBe(82)
      expect(await current.repositories!.settings.get()).toEqual({ ...DEFAULT_READER_SETTINGS, fontSize: 29 })
      expect(current.repositories!.chapters.getHiddenSnapshot(book.id)).toMatchObject({ revision: 1, totalChoices: 1, matchingChoices: 1 })
      expect(await current.markStable()).toBe('ready'); current.close()
      expect(facts()).toEqual(before)
      expect(storedUpdateCheck()).toEqual({ enabled: 1 })
      expect(inspect((db) => db.prepare('SELECT * FROM schema_migrations WHERE version <= 3').all())).toEqual(migrations)
      await expectFiles(retained)
    }
  })

  it('历史 v2 精确准备态 pending 可补完后再升级，未把准备态门禁放宽为活动库逻辑检查', async () => {
    const { body } = await writeLegacy()
    vi.resetModules()
    vi.doMock('../../src/main/db/schema', () => ({ DATABASE_MIGRATIONS: DATABASE_MIGRATIONS.slice(0, 2) }))
    const { migrateLegacyStorage } = await import('../../src/main/db/legacy-migration')
    const migrated = await migrateLegacyStorage(root, options.migration)
    expect(migrated.status).toBe('migrated')
    const complete = path.join(root, `congread-migration-${runId}.marker.complete.json`)
    const pending = path.join(root, `congread-migration-${runId}.marker.pending.json`)
    const retained = await files(['library.json', 'settings.json', body, path.basename(complete), `congread-migration-${runId}.snapshot.json`])
    await link(complete, pending)
    await unlink(complete)
    const current = await startupWith()
    expect(current.backend).toBe('sqlite')
    expect(await current.markStable()).toBe('created')
    current.close()
    await expectFiles(retained)
    expect(inspect((db) => db.prepare('SELECT version FROM schema_migrations ORDER BY version').all())).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }])
    expect(await readdir(root)).not.toContain(path.basename(pending))
  })

  it.each([true, false])('原 stable=%s 的 v2 启动升级到 v3，不回退旧 JSON；原证明与全部事实保留，重开可重入', async (stable) => {
    const previous = await createV2(stable)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = await startupWith()
      expect(current.backend).toBe('sqlite')
      expect(current.runId).toBe(runId)
      expect(await current.repositories!.library.list()).toEqual(expect.arrayContaining([previous.updated, previous.added]))
      expect(await current.repositories!.settings.get()).toEqual({ ...DEFAULT_READER_SETTINGS, fontSize: 31 })
      expect(await current.markStable()).toBe(!stable && attempt === 0 ? 'created' : 'ready')
      current.close()
      expect(facts()).toEqual(previous.facts)
      expect(storedUpdateCheck()).toEqual({ enabled: 1 })
      expect(inspect((db) => db.prepare('SELECT * FROM schema_migrations WHERE version <= 2 ORDER BY version').all())).toEqual(previous.migrations)
      expect(inspect((db) => db.prepare('SELECT version, name FROM schema_migrations WHERE version = 3').get())).toEqual({ version: 3, name: 'chapter_analysis_state' })
      expect(inspect((db) => db.prepare('SELECT * FROM chapter_analyses').all())).toEqual([])
      await expectFiles(previous.retained)
      const stableMarker = JSON.parse(await readFile(path.join(root, 'congread-migration.stable.json'), 'utf8')) as { database: { schemaVersion: number } }
      expect(stableMarker.database.schemaVersion).toBe(2) // origin proof, not the mutable current schema
    }
  })

  it('新增迁移 DDL/事实写入后故障时回滚，原 v2 与完成链仍可恢复，修复后再升级', async () => {
    const previous = await createV2()
    const broken = [...DATABASE_MIGRATIONS.slice(0, 2), {
      ...DATABASE_MIGRATIONS[2], sql: DATABASE_MIGRATIONS[2].sql + '\nDELETE FROM annotations; DELETE FROM books; INVALID SQL;',
    }]
    const failed = await startupWith(broken)
    expect(failed.backend).toBe('legacy')
    expect(await failed.markStable()).toBe('not_applicable')
    failed.close()
    expect(facts()).toEqual(previous.facts)
    expect(storedUpdateCheck()).toBeNull()
    expect(inspect((db) => db.prepare('SELECT * FROM schema_migrations ORDER BY version').all())).toEqual(previous.migrations)
    expect(inspect((db) => db.prepare("SELECT name FROM sqlite_schema WHERE name = 'chapter_analyses'").all())).toEqual([])
    await expectFiles(previous.retained)
    const retried = await startupWith()
    expect(retried.backend).toBe('sqlite')
    expect(await retried.repositories!.library.get(previous.book.id)).toEqual(previous.updated)
    expect(await retried.markStable()).toBe('ready')
    retried.close()
    expect(facts()).toEqual(previous.facts)
    expect(storedUpdateCheck()).toEqual({ enabled: 1 })
  })

  it.each(['checksum', 'gap', 'future', 'proof-version', 'proof-hash', 'completion-hash'] as const)(
    '%s 不被历史前缀兼容放过，拒绝后不修改正式库、旧文件或控制产物', async (kind) => {
      const previous = await createV2()
      if (kind === 'checksum' || kind === 'gap' || kind === 'future' || kind === 'completion-hash') {
        inspect((db) => {
          if (kind === 'checksum') db.exec("UPDATE schema_migrations SET checksum = 'tampered' WHERE version = 1")
          if (kind === 'gap') db.exec('DELETE FROM schema_migrations WHERE version = 1')
          if (kind === 'future') db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?, ?)').run(DATABASE_MIGRATIONS.length + 1, 'unknown', 'f'.repeat(64), now)
          if (kind === 'completion-hash') db.prepare('UPDATE legacy_migration_completion SET migration_set_hash = ?').run('f'.repeat(64))
        }, false)
      } else {
        const markerPath = path.join(root, `congread-migration-${runId}.marker.complete.json`)
        const marker = JSON.parse(await readFile(markerPath, 'utf8')) as { database: { schemaVersion: number; migrationSetHash: string } }
        if (kind === 'proof-version') marker.database.schemaVersion = 3
        else marker.database.migrationSetHash = 'f'.repeat(64)
        await writeFile(markerPath, JSON.stringify(marker))
      }
      const entries = await readdir(root, { withFileTypes: true })
      const before = await files(entries.filter((entry) => entry.isFile()).map((entry) => entry.name))
      const rejected = await startupWith()
      expect(rejected.backend).toBe('legacy')
      expect(await rejected.markStable()).toBe('not_applicable')
      rejected.close()
      await expectFiles(before)
      // Original user files (even when a control artifact was deliberately tampered) remain intact.
      await expectFiles(new Map([...previous.retained].filter(([name]) => !name.endsWith('marker.complete.json'))))
    },
  )

  it('历史 pending 没有已发布证明时仍须匹配准备态的精确字节，不接受升级后的活动数据库', async () => {
    await createV2(false)
    const current = await startupWith()
    expect(current.backend).toBe('sqlite')
    current.close()
    const complete = path.join(root, `congread-migration-${runId}.marker.complete.json`)
    const pending = path.join(root, `congread-migration-${runId}.marker.pending.json`)
    await link(complete, pending)
    await unlink(complete)
    const before = await files(['congread.sqlite', path.basename(pending)])
    const rejected = await startupWith()
    expect(rejected.backend).toBe('legacy')
    rejected.close()
    await expectFiles(before)
  })

  it.each(['checksum', 'future'])('旧完成链升级后也拒绝后继迁移 %s 篡改', async (kind) => {
    const previous = await createV2()
    const current = await startupWith()
    expect(current.backend).toBe('sqlite')
    current.close()
    inspect((db) => {
      if (kind === 'checksum') db.prepare('UPDATE schema_migrations SET checksum = ? WHERE version = 3').run('f'.repeat(64))
      else db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?, ?)').run(DATABASE_MIGRATIONS.length + 1, 'unknown', 'f'.repeat(64), now)
    }, false)
    const before = await files(['congread.sqlite'])
    const rejected = await startupWith()
    expect(rejected.backend).toBe('legacy')
    rejected.close()
    await expectFiles(before)
    await expectFiles(previous.retained)
  })

  it.each([3, 4])('新的 v%i 完成证明不能绑定被完整降一级的数据库', async (version) => {
    await writeLegacy()
    const current = await startupWith(DATABASE_MIGRATIONS.slice(0, version))
    expect(current.backend).toBe('sqlite')
    expect(await current.markStable()).toBe('created')
    current.close()
    inspect((db) => {
      if (version === 4) db.exec('DROP TABLE chapter_hidden_choices; DROP TABLE chapter_hidden_state')
      else db.exec('DROP TABLE chapter_analyses')
      db.prepare('DELETE FROM schema_migrations WHERE version = ?').run(version)
      expect(db.prepare('SELECT version FROM schema_migrations ORDER BY version').all())
        .toEqual(DATABASE_MIGRATIONS.slice(0, version - 1).map((migration) => ({ version: migration.version })))
    }, false)
    const before = await files(['congread.sqlite', 'congread-migration.stable.json', `congread-migration-${runId}.marker.complete.json`])
    const rejected = await startupWith()
    expect(rejected.backend).toBe('legacy')
    rejected.close()
    await expectFiles(before)
  })
})
