// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'

const fixtures: ReturnType<typeof createTestDatabase>[] = []

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.dispose()
})

describe('更新检查开关', () => {
  it('默认开启，保存后不影响阅读设置，并在重开后保留', async () => {
    const fixture = createTestDatabase()
    fixtures.push(fixture)
    const context = createSqliteRepositoryContext(fixture.connection, () => '2026-12-19T00:00:00.000Z')
    const before = await context.settings.get()
    expect(await context.readUpdateSettings()).toEqual({ checkOnStartup: true })
    await expect(context.saveUpdateSettings({ checkOnStartup: false })).resolves.toEqual({ checkOnStartup: false })
    expect(await context.settings.get()).toEqual(before)
    expect(fixture.connection.database.prepare('SELECT update_check_on_startup AS enabled FROM reader_settings WHERE id = 1').get())
      .toEqual({ enabled: 0 })
    context.close()
    const reopened = createSqliteRepositoryContext(fixture.connection.open(), () => '2026-12-19T00:00:01.000Z')
    expect(await reopened.readUpdateSettings()).toEqual({ checkOnStartup: false })
  })
})
