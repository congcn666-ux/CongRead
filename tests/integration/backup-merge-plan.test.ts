// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { buildMergePlan, confirmMergePlan } from '../../src/main/services/backup/merge-plan'

function library() {
  const storage = createTestDatabase()
  const context = createSqliteRepositoryContext(storage.connection)
  const db = storage.connection.database
  function add(hash: string, id = randomUUID()) {
    db.prepare(`INSERT INTO books(id,format,title,imported_title,content_hash,original_file_name,
      content_length,imported_at,original_path) VALUES (?,'txt','同名','同名',?,'原书.txt',10,?,'private-path')`)
      .run(id, hash.repeat(64), new Date().toISOString())
    return id
  }
  function cover(book: string, hash: string) {
    context.covers.replace(book, { id: randomUUID(), mediaType: 'image/png',
      original: { bytes: 100, hash: hash.repeat(64) }, thumbnail: { bytes: 20, hash: 'e'.repeat(64) } })
  }
  return { ...storage, context, db, add, cover }
}

it('摘要优先于书名和 ID，封面按摘要比较，回收站与元数据冲突必须逐项确认', async () => {
  const local = library()
  const incoming = library()
  try {
    const occupied = local.add('1')
    incoming.add('2', occupied)
    const old = local.add('3')
    local.cover(old, 'a')
    incoming.cover(incoming.add('3'), 'a')
    const changed = local.add('4')
    local.cover(changed, 'b')
    incoming.cover(incoming.add('4'), 'c')
    local.context.books.setMetadata(changed, { title: '本机', author: '作者', description: '简介' })
    const deleted = local.add('5')
    await local.context.books.softDelete(deleted)
    incoming.add('5')
    const plan = buildMergePlan(local.db, incoming.connection.filename)
    expect(plan.counts).toEqual({ new: 1, duplicate: 1, conflict: 2 })
    expect(plan.items[0]).toMatchObject({ kind: 'new', incoming: { id: occupied } })
    expect(plan.items[0]!.targetId).not.toBe(occupied)
    expect(plan.items[1]).toMatchObject({ kind: 'duplicate', targetId: old })
    expect(plan.items[2]).toMatchObject({ kind: 'conflict', targetId: changed,
      differences: ['title', 'author', 'description', 'coverHash'] })
    expect(plan.items[3]).toMatchObject({ kind: 'conflict', local: { trashed: true },
      incoming: { trashed: false }, differences: ['trashed'] })
    expect(JSON.stringify(plan)).not.toContain('private-path')
    const first = { contentHash: '4'.repeat(64), prefer: 'local' } as const
    const second = { contentHash: '5'.repeat(64), prefer: 'incoming' } as const
    expect(() => confirmMergePlan(plan, [first])).toThrow()
    expect(() => confirmMergePlan(plan, [first, first])).toThrow()
    expect(() => confirmMergePlan(plan, [first, { ...second, contentHash: '3'.repeat(64) }])).toThrow()
    expect(confirmMergePlan(plan, [second, first]).map(row => row.prefer))
      .toEqual(['incoming', 'local', 'local', 'incoming'])
    expect(local.db.prepare('SELECT count(*) AS n FROM books').get()).toMatchObject({ n: 4 })
    expect(local.db.prepare('SELECT deleted_at FROM books WHERE id=?').get(deleted)?.deleted_at).toBeTruthy()
  } finally { incoming.dispose(); local.dispose() }
})
