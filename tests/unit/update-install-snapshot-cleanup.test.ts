// @vitest-environment node
import { readdir, writeFile } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'

vi.mock('../../src/main/services/backup/snapshot-collector', () => ({
  createDatabaseSnapshot: vi.fn(async (_connection: unknown, snapshotPath: string) => {
    await writeFile(snapshotPath, 'not a database')
  }),
}))

const fixtures: ReturnType<typeof createTestDatabase>[] = []

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.dispose()
})

describe('不可读的更新快照', () => {
  it('校验失败时删除临时快照，不保留半份文件', async () => {
    const { prepareReadableUpdateSnapshot } = await import('../../src/main/services/updates/install-snapshot')
    const fixture = createTestDatabase()
    fixtures.push(fixture)
    const directory = `${fixture.directory}/update-snapshots`
    await expect(prepareReadableUpdateSnapshot(fixture.connection, directory)).rejects.toThrow()
    expect(await readdir(directory)).toEqual([])
  })
})
