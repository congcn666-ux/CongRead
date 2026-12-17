// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'

const now = '2026-09-05T08:00:00.000Z'
const fixtures: ReturnType<typeof createTestDatabase>[] = []

afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose() })

function setup() {
  const fixture = createTestDatabase()
  fixtures.push(fixture)
  const context = createSqliteRepositoryContext(fixture.connection, () => now)
  return { fixture, context, tags: context.tags }
}

describe('SQLite 标签仓储', () => {
  it('保存规范化名称和重命名后的原 ID，重启后可读取并删除', () => {
    const { fixture, context, tags } = setup()
    expect(tags.list()).toEqual([])
    const tag = tags.create('  Cafe\u0301  ')
    expect(tag).toEqual({ id: expect.any(String), name: 'Café' })
    expect(tag.id).not.toBe('')
    const renamed = tags.rename(tag.id, '　待阅读　')
    expect(renamed).toEqual({ id: tag.id, name: '待阅读' })
    context.close()

    const reopened = createSqliteRepositoryContext(fixture.connection.open(), () => now)
    expect(reopened.tags.list()).toEqual([renamed])
    expect(reopened.tags.delete(tag.id)).toBe(true)
    expect(reopened.tags.delete(tag.id)).toBe(false)
    reopened.close()

    const afterDelete = createSqliteRepositoryContext(fixture.connection.open(), () => now)
    expect(afterDelete.tags.list()).toEqual([])
    expect(afterDelete.tags.create('待阅读').id).not.toBe(tag.id)
  })

  it('同一标签可重命名为自身或修改大小写，其他标签受 SQLite NOCASE 与 NFC 唯一规则约束', () => {
    const { tags } = setup()
    const first = tags.create('Memo')
    const second = tags.create('Café')
    expect(tags.rename(first.id, ' Memo ')).toEqual(first)
    const renamed = tags.rename(first.id, 'MEMO')
    expect(renamed).toEqual({ id: first.id, name: 'MEMO' })
    const conflict = expect.objectContaining({ code: 'INVALID_REQUEST' })
    expect(() => tags.create('memo')).toThrow(conflict)
    expect(() => tags.create('Cafe\u0301')).toThrow(conflict)
    expect(() => tags.rename(second.id, ' memo ')).toThrow(conflict)
    expect(() => tags.rename(first.id, ' Cafe\u0301 ')).toThrow(conflict)
    expect(new Set(tags.list())).toEqual(new Set([renamed, second]))
    expect(tags.create('CAFÉ').name).toBe('CAFÉ')
  })

  it('去空白并做 NFC 后按 Unicode 码点计算 1 到 100 字的限制', () => {
    const { tags } = setup()
    const maxName = '🚀'.repeat(99) + 'é'
    const tag = tags.create(` ${'🚀'.repeat(99)}e\u0301 `)
    expect(tag.name).toBe(maxName)
    expect(tags.rename(tag.id, '  字  ')).toEqual({ id: tag.id, name: '字' })
  })

  it.each([
    ['空白名称', '　 '],
    ['101 个码点', '🚀'.repeat(101)],
    ['内嵌空字符', '前\0后'],
    ['内嵌换行', '前\n后'],
    ['内嵌 C1 控制符', '前\u0085后'],
    ['孤立高代理项', '前\uD800后'],
    ['孤立低代理项', '前\uDC00后'],
  ])('拒绝%s，且不新增或修改原标签', (_case, name) => {
    const { tags } = setup()
    const original = tags.create('保留')
    expect(() => tags.create(name)).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }))
    expect(() => tags.rename(original.id, name)).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }))
    expect(tags.list()).toEqual([original])
  })

  it('对不存在的标签重命名失败，删除返回 false', () => {
    const { tags } = setup()
    const original = tags.create('保留')
    const missingId = '11111111-1111-4111-8111-111111111111'
    expect(() => tags.rename(missingId, '其他')).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }))
    expect(tags.delete(missingId)).toBe(false)
    expect(tags.list()).toEqual([original])
  })

  it('SQLite 写入失败时保留原标签，故障解除后可重试', () => {
    const { fixture, tags } = setup()
    const original = tags.create('保留')
    const database = fixture.connection.database
    database.exec(`
      CREATE TRIGGER fail_tag_insert BEFORE INSERT ON tags
        BEGIN SELECT RAISE(ABORT, 'injected tag insert failure'); END;
      CREATE TRIGGER fail_tag_update BEFORE UPDATE ON tags
        BEGIN SELECT RAISE(ABORT, 'injected tag update failure'); END;
      CREATE TRIGGER fail_tag_delete BEFORE DELETE ON tags
        BEGIN SELECT RAISE(ABORT, 'injected tag delete failure'); END;
    `)
    const error = expect.objectContaining({ code: 'STORAGE_FAILED' })
    expect(() => tags.create('新增')).toThrow(error)
    expect(() => tags.rename(original.id, '改名')).toThrow(error)
    expect(() => tags.delete(original.id)).toThrow(error)
    expect(tags.list()).toEqual([original])
    database.exec('DROP TRIGGER fail_tag_insert; DROP TRIGGER fail_tag_update; DROP TRIGGER fail_tag_delete;')
    const created = tags.create('新增')
    expect(tags.rename(created.id, '改名')).toEqual({ id: created.id, name: '改名' })
    expect(tags.delete(original.id)).toBe(true)
    expect(tags.list()).toEqual([{ id: created.id, name: '改名' }])
  })
})
