// @vitest-environment node
import { readdir, stat } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { AppError } from '../../src/main/services/errors'
import { prepareReadableUpdateSnapshot } from '../../src/main/services/updates/install-snapshot'

const fixtures: ReturnType<typeof createTestDatabase>[] = []

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.dispose()
})

describe('安装前书库快照', () => {
  it('刷新已提交进度并写出可独立读取的快照', async () => {
    const fixture = createTestDatabase()
    fixtures.push(fixture)
    fixture.connection.database.exec("CREATE TABLE progress (note TEXT); INSERT INTO progress VALUES ('flushed')")
    const directory = `${fixture.directory}/update-snapshots`
    const snapshotPath = await prepareReadableUpdateSnapshot(fixture.connection, directory)
    const wal = await stat(`${fixture.connection.filename}-wal`)
    expect(wal.size).toBe(0)
    const snapshot = new DatabaseSync(snapshotPath, { readOnly: true, allowExtension: false, defensive: true })
    try {
      const row = snapshot.prepare('SELECT note FROM progress').get() as { note: string }
      const check = snapshot.prepare('PRAGMA quick_check').get() as { quick_check: string }
      expect(row.note).toBe('flushed')
      expect(check.quick_check).toBe('ok')
    } finally {
      snapshot.close()
    }
  })

  it('关键事务未结束或已取消时不留下快照文件', async () => {
    const fixture = createTestDatabase()
    fixtures.push(fixture)
    const directory = `${fixture.directory}/update-snapshots`
    fixture.connection.database.exec('BEGIN IMMEDIATE')
    await expect(prepareReadableUpdateSnapshot(fixture.connection, directory)).rejects.toThrow('关键事务尚未结束，已保留当前版本。')
    fixture.connection.database.exec('ROLLBACK')
    const controller = new AbortController()
    controller.abort()
    await expect(prepareReadableUpdateSnapshot(fixture.connection, directory, controller.signal)).rejects.toThrow(AppError)
    expect(await readdir(fixture.directory)).not.toContain('update-snapshots')
  })
})
