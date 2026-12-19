// @vitest-environment node
import { createHash } from 'node:crypto'
import { cp, lstat, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import type { SchemaMigration } from '../../src/main/db/migrations'
import { DATABASE_MIGRATIONS } from '../../src/main/db/schema'
import { prepareApplicationStorage } from '../../src/main/db/storage-startup'
import { checkForAppUpdate } from '../../src/main/services/updates/check'
import { resolveAppUpdateSource } from '../../src/main/services/updates/source'
import { settleUpdateStartup, UpdateHealthError } from '../../src/main/services/updates/startup'
import { DEFAULT_READER_SETTINGS } from '../../src/shared/models'

const fixtureRoot = path.resolve(__dirname, '../fixtures/legacy-0.1.0')
const bookId = '11111111-1111-4111-8111-111111111111'
const now = '2026-12-19T00:00:00.000Z'
const roots: string[] = []
let root: string

beforeEach(async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
  vi.stubGlobal('CONGREAD_STABLE_RELEASE', null)
  vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined)
  root = await mkdtemp(path.join(os.tmpdir(), 'congread-release-drill-'))
  roots.push(root)
  await cp(fixtureRoot, root, { recursive: true })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(roots.splice(0).map(candidate => rm(candidate, { recursive: true, force: true })))
})

async function legacyBytes(): Promise<Map<string, Buffer>> {
  const files = ['library.json', 'settings.json', path.join('books', bookId, 'content.txt')]
  return new Map(await Promise.all(files.map(async file => [file, await readFile(path.join(root, file))] as const)))
}

async function expectLegacyUntouched(original: Map<string, Buffer>): Promise<void> {
  for (const [file, bytes] of original) expect(await readFile(path.join(root, file))).toEqual(bytes)
}

async function openCurrent() {
  const prepared = await prepareApplicationStorage(root, {
    migration: { createRunId: () => 'f'.repeat(32), now: () => now }, now: () => now,
  })
  if (prepared.backend !== 'sqlite') throw new Error('当前版本没有进入 SQLite 书库。')
  return prepared
}

async function expectLibraryIntact(prepared: Awaited<ReturnType<typeof openCurrent>>): Promise<void> {
  const [book] = await prepared.repositories.library.list()
  expect(book).toMatchObject({ id: bookId, title: '旧版迁移样书', contentLength: 627 })
  expect(book.progress.anchorOffset).toBe(350)
  expect(await prepared.repositories.settings.get()).toEqual({ ...DEFAULT_READER_SETTINGS, fontSize: 26 })
}

/** Upgrade 0.1.0 data, then stage a verified 1.0.0 update from the local mock source. */
async function stageRelease() {
  const original = await legacyBytes()
  const prepared = await openCurrent()
  await expectLibraryIntact(prepared)
  expect(await prepared.markStable()).toBe('created')
  const installer = Uint8Array.of(1, 0, 0)
  const manifest = JSON.stringify({
    version: '1.0.0', summary: '正式版发布。', bytes: installer.byteLength,
    sha256: createHash('sha256').update(installer).digest('hex'), signerSha256: 'A'.repeat(64),
  })
  const checked = await checkForAppUpdate({
    initiatedBy: 'user', currentVersion: '0.2.0', settings: await prepared.readUpdateSettings(),
    resolveSource: () => resolveAppUpdateSource({ isPackaged: false, getVersion: () => '0.2.0' }, { manifest, installer }),
    fetchManifest: async () => { throw new Error('不应请求真实清单') },
  })
  expect(checked).toMatchObject({ state: 'available', release: { version: '1.0.0' } })
  const snapshot = await prepared.prepareUpdateSnapshot()
  prepared.close()
  return { original, snapshot }
}

function nextVersion(run: (database: DatabaseSync) => void): SchemaMigration {
  return {
    version: DATABASE_MIGRATIONS.length + 1, name: 'release_drill', sql: 'CREATE TABLE release_drill (id TEXT) STRICT',
    data: { id: 'f22-11-release-drill', run },
  }
}

async function settleNext(migration: SchemaMigration, healthCheck?: Parameters<typeof settleUpdateStartup>[3]) {
  const connection = new DatabaseConnection(path.join(root, 'congread.sqlite')).open()
  try {
    const settled = await settleUpdateStartup(connection, root, [...DATABASE_MIGRATIONS, migration], healthCheck)
    const versions = connection.database.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get()
    const drill = connection.database.prepare("SELECT name FROM sqlite_master WHERE name = 'release_drill'").get()
    return { settled, versions, drill }
  } finally {
    connection.close()
  }
}

async function exists(filename: string): Promise<boolean> {
  return lstat(filename).then(() => true, () => false)
}

describe('F22-11 0.1.0 至 1.0.0 升级与发布回滚演练', () => {
  it('0.1.0 数据升级后经模拟源暂存 1.0.0，新版迁移和健康检查通过后清除待安装标记', async () => {
    const { original, snapshot } = await stageRelease()
    expect(await exists(snapshot)).toBe(true)
    const result = await settleNext(nextVersion(() => undefined))
    expect(result).toEqual({
      settled: 'migrated', versions: { count: DATABASE_MIGRATIONS.length + 1 }, drill: { name: 'release_drill' },
    })
    expect(await exists(path.join(root, 'update-pending.json'))).toBe(false)
    expect(await exists(path.join(root, 'update-recovery.json'))).toBe(false)
    await expectLegacyUntouched(original)
  })

  it('新版迁移失败时回滚书库、留下恢复入口，当前版本重启后照常续读', async () => {
    const { original, snapshot } = await stageRelease()
    const failed = await settleNext(nextVersion(() => { throw new Error('release drill migration failed') }))
    expect(failed).toEqual({ settled: 'unchanged', versions: { count: DATABASE_MIGRATIONS.length }, drill: undefined })
    expect(JSON.parse(await readFile(path.join(root, 'update-recovery.json'), 'utf8'))).toEqual({
      error: 'MIGRATION_FAILED', snapshot: path.basename(snapshot),
    })

    const prepared = await openCurrent()
    try {
      await expectLibraryIntact(prepared)
    } finally {
      prepared.close()
    }
    expect(await readdir(path.join(root, 'update-snapshots'))).toEqual([path.basename(snapshot)])
    await expectLegacyUntouched(original)
  })

  it('新版健康检查失败同样回滚，不保留半份新表', async () => {
    const { original, snapshot } = await stageRelease()
    const failed = await settleNext(nextVersion(() => undefined), () => { throw new UpdateHealthError() })
    expect(failed).toEqual({ settled: 'unchanged', versions: { count: DATABASE_MIGRATIONS.length }, drill: undefined })
    expect(JSON.parse(await readFile(path.join(root, 'update-recovery.json'), 'utf8'))).toEqual({
      error: 'HEALTH_CHECK_FAILED', snapshot: path.basename(snapshot),
    })
    const prepared = await openCurrent()
    try {
      await expectLibraryIntact(prepared)
    } finally {
      prepared.close()
    }
    await expectLegacyUntouched(original)
  })
})
