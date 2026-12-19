// @vitest-environment node
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import type { SchemaMigration } from '../../src/main/db/migrations'
import { prepareReadableUpdateSnapshot } from '../../src/main/services/updates/install-snapshot'
import { settleUpdateStartup, UpdateHealthError, writeUpdatePending } from '../../src/main/services/updates/startup'

const fixtures: ReturnType<typeof createTestDatabase>[] = []
const migration: SchemaMigration = { version: 1, name: 'base', sql: 'CREATE TABLE kept (note TEXT)' }
const broken: SchemaMigration = {
  version: 1, name: 'broken', sql: 'CREATE TABLE extra (id TEXT)',
  data: { id: 'broken', run: () => { throw new Error('migration failed') } },
}

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.dispose()
})

async function pending(fixture: ReturnType<typeof createTestDatabase>): Promise<string> {
  fixture.connection.database.exec('CREATE TABLE progress (note TEXT)')
  const snapshot = await prepareReadableUpdateSnapshot(fixture.connection, `${fixture.directory}/update-snapshots`)
  await writeUpdatePending(fixture.directory, snapshot)
  return snapshot
}

describe('更新启动', () => {
  it('健康检查通过后保留快照，并移除待启动标记', async () => {
    const fixture = createTestDatabase()
    fixtures.push(fixture)
    const snapshot = await pending(fixture)
    await expect(settleUpdateStartup(fixture.connection, fixture.directory, [migration])).resolves.toBe('migrated')
    const row = fixture.connection.database.prepare("SELECT name FROM sqlite_master WHERE name = 'kept'").get()
    expect(row).toEqual({ name: 'kept' })
    const saved = new DatabaseSync(snapshot, { readOnly: true, allowExtension: false, defensive: true })
    try {
      expect((saved.prepare('PRAGMA quick_check').get() as { quick_check: string }).quick_check).toBe('ok')
    } finally { saved.close() }
    await expect(readFile(`${fixture.directory}/update-pending.json`)).rejects.toThrow()
  })

  it('迁移或健康检查失败时回滚书库，并留下快照恢复入口', async () => {
    const fixture = createTestDatabase()
    fixtures.push(fixture)
    const snapshot = await pending(fixture)
    await expect(settleUpdateStartup(fixture.connection, fixture.directory, [broken])).resolves.toBe('unchanged')
    expect(fixture.connection.database.prepare("SELECT name FROM sqlite_master WHERE name = 'extra'").get()).toBeUndefined()
    expect(JSON.parse(await readFile(`${fixture.directory}/update-recovery.json`, 'utf8'))).toEqual({
      error: 'MIGRATION_FAILED', snapshot: path.basename(snapshot),
    })

    const healthy = createTestDatabase()
    fixtures.push(healthy)
    const saved = await pending(healthy)
    await expect(settleUpdateStartup(healthy.connection, healthy.directory, [migration], () => {
      throw new UpdateHealthError()
    })).resolves.toBe('unchanged')
    expect(healthy.connection.database.prepare("SELECT name FROM sqlite_master WHERE name = 'kept'").get()).toBeUndefined()
    expect(JSON.parse(await readFile(`${healthy.directory}/update-recovery.json`, 'utf8')).error).toBe('HEALTH_CHECK_FAILED')
    expect(await readFile(saved)).toBeTruthy()
  })

  it('快照不可读时不迁移当前书库', async () => {
    const fixture = createTestDatabase()
    fixtures.push(fixture)
    const snapshot = 'congread-update-11111111-1111-4111-8111-111111111111.sqlite'
    await writeUpdatePending(fixture.directory, `${fixture.directory}/update-snapshots/${snapshot}`)
    await expect(settleUpdateStartup(fixture.connection, fixture.directory, [migration])).resolves.toBe('unchanged')
    expect(fixture.connection.database.prepare("SELECT name FROM sqlite_master WHERE name = 'kept'").get()).toBeUndefined()
    expect(JSON.parse(await readFile(`${fixture.directory}/update-recovery.json`, 'utf8'))).toEqual({
      error: 'HEALTH_CHECK_FAILED', snapshot,
    })
  })
})
