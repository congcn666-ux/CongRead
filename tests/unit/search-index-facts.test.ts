// @vitest-environment node
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createIndexFactSnapshot, MAX_LEGACY_INDEX_FACT_BYTES, MAX_INDEX_BOOK_PAGE } from '../../src/main/services/search/index-facts'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { DatabaseConnection } from '../../src/main/db/connection'
import { LibraryRepository } from '../../src/main/services/library-repository'
import { BookImportService } from '../../src/main/services/book-import-service'
import { MAX_CANONICAL_TEXT_UNITS } from '../../src/shared/models'

const facts = { id: '11111111-1111-4111-8111-111111111111', format: 'txt', title: '书名', contentHash: 'a'.repeat(64), contentLength: 10, deletedAt: null }
describe('索引事实 revision', () => {
  it('固定字段顺序，冻结当前事实，任一相关字段变化均改变 revision', () => {
    const original = createIndexFactSnapshot(facts)
    expect(Object.isFrozen(original)).toBe(true)
    expect(createIndexFactSnapshot({ deletedAt: null, contentLength: 10, contentHash: 'a'.repeat(64), title: '书名', format: 'txt', id: facts.id })).toEqual(original)
    for (const changes of [{ id: 'other' }, { format: 'pdf' }, { title: '新书名' }, { contentHash: 'b'.repeat(64) },
      { contentLength: 11 }, { deletedAt: '2026-10-11T00:00:00.000Z' }]) {
      expect(createIndexFactSnapshot({ ...facts, ...changes }).revision).not.toBe(original.revision)
    }
  })
  it.each([{ id: '../escape' }, { format: 'mobi' }, { title: '' }, { title: 'x'.repeat(1001) }, { title: '\ud800' },
    { contentHash: 'bad' }, { contentLength: -1 }, { contentLength: NaN }, { contentLength: 0.5 }, { contentLength: MAX_CANONICAL_TEXT_UNITS + 1 },
    { deletedAt: 'bad' }, { deletedAt: '2026-10-11' }])('拒绝无效事实 %#', (changes) => {
    expect(() => createIndexFactSnapshot({ ...facts, ...changes })).toThrow('书籍索引事实暂不可用')
  })
})

let root: string, connection: DatabaseConnection | undefined
beforeEach(async () => { root = await files.mkdtemp(path.join(tmpdir(), 'congread-index-facts-')) })
afterEach(async () => { connection?.close(); connection = undefined; await files.rm(root, { recursive: true, force: true }) })
async function fixture(kind: 'json' | 'sqlite') {
  const userData = path.join(root, 'data'); await files.mkdir(userData)
  const filename = path.join(root, 'book.txt'); await files.writeFile(filename, '可读正文')
  let library: LibraryRepository | ReturnType<typeof createSqliteRepositoryContext>['library']
  if (kind === 'json') library = new LibraryRepository(userData)
  else { connection = new DatabaseConnection(path.join(userData, 'facts.sqlite'), 1000, 'DELETE').open(); library = createSqliteRepositoryContext(connection).library }
  const book = await new BookImportService(userData, library).import(filename)
  return { library, book, userData, factFile: path.join(userData, kind === 'json' ? 'library.json' : 'facts.sqlite') }
}
describe.each(['json', 'sqlite'] as const)('%s 只读同步索引事实', (kind) => {
  it('小型领域快照不含路径/正文，调用不写入事实文件，缺失书籍失败', async () => {
    const f = await fixture(kind), before = await files.readFile(f.factFile), value = f.library.getIndexFactSnapshot(f.book.id)
    expect(value).toMatchObject({ id: f.book.id, title: f.book.title, contentHash: f.book.contentHash, contentLength: f.book.contentLength, format: 'txt', deletedAt: null })
    expect(JSON.stringify(value)).not.toMatch(/original|book\.txt|可读正文/)
    expect(await files.readFile(f.factFile)).toEqual(before)
    expect(() => f.library.getIndexFactSnapshot('missing')).toThrow('这本书已不在书架中')
  })
  it('分页枚举只返回稳定排序的 ID，不受阅读排序影响，不写事实文件', async () => {
    const f = await fixture(kind), ids = [f.book.id]
    for (let index = 0; index < 3; index++) {
      const filename = path.join(root, `extra-${index}.txt`); await files.writeFile(filename, `独立正文${index}`)
      ids.push((await new BookImportService(f.userData, f.library).import(filename)).id)
    }
    await f.library.updateProgress(ids[0]!, 2)
    const before = await files.readFile(f.factFile), sorted = ids.sort()
    expect(await f.library.listIndexBookIds(null, 2)).toEqual(sorted.slice(0, 2))
    expect(await f.library.listIndexBookIds(sorted[1]!, 2)).toEqual(sorted.slice(2))
    expect(await f.library.listIndexBookIds(sorted[3]!, 2)).toEqual([])
    expect(Object.isFrozen(await f.library.listIndexBookIds(null, MAX_INDEX_BOOK_PAGE))).toBe(true)
    expect(await files.readFile(f.factFile)).toEqual(before)
  })
  it.each([[null, 0], [null, -1], [null, NaN], [null, 1.5], [null, MAX_INDEX_BOOK_PAGE + 1], ['../escape', 1]] as const)(
    '拒绝分页边界 %s/%s，不写入事实', async (after, limit) => {
      const f = await fixture(kind), before = await files.readFile(f.factFile)
      await expect(f.library.listIndexBookIds(after, limit)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
      expect(await files.readFile(f.factFile)).toEqual(before)
    })
})
describe('索引事实后端边界', () => {
  it('SQLite 同步读取当前已提交标题/删除/格式事实，不把已删除书籍当作缺失', async () => {
    const f = await fixture('sqlite'), before = f.library.getIndexFactSnapshot(f.book.id)
    connection!.transaction((database) => {
      database.prepare('DELETE FROM reading_progress WHERE book_id=?').run(f.book.id)
      database.prepare('UPDATE books SET title=?,deleted_at=?,format=? WHERE id=?')
        .run('新标题', '2026-10-11T00:00:00.000Z', 'pdf', f.book.id)
    })
    const current = f.library.getIndexFactSnapshot(f.book.id)
    expect(current.revision).not.toBe(before.revision)
    expect(current).toMatchObject({ title: '新标题', format: 'pdf', deletedAt: '2026-10-11T00:00:00.000Z' })
    expect(await f.library.listIndexBookIds(null, 1)).toEqual([f.book.id])
  })
  it.each(['damaged', 'oversize', 'hardlink', 'junction'] as const)('旧 JSON %s 只使检查失败，文件不被修复/删除', async (mode) => {
    const f = await fixture('json'), saved = path.join(root, 'saved')
    if (mode === 'damaged') await files.writeFile(f.factFile, 'invalid JSON')
    else if (mode === 'oversize') await files.truncate(f.factFile, MAX_LEGACY_INDEX_FACT_BYTES + 1)
    else if (mode === 'hardlink') await files.link(f.factFile, saved)
    else { await files.rename(f.userData, saved); await files.symlink(saved, f.userData, 'junction') }
    const target = mode === 'junction' ? path.join(saved, 'library.json') : f.factFile
    const stat = await files.lstat(target)
    await expect(async () => f.library.getIndexFactSnapshot(f.book.id)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    await expect(f.library.listIndexBookIds(null, 1)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect((await files.lstat(target)).size).toBe(stat.size)
    if (mode === 'damaged') expect(await files.readFile(target, 'utf8')).toBe('invalid JSON')
  })
  it('空的旧 JSON 书架可枚举，不创建事实文件', async () => {
    const library = new LibraryRepository(root)
    expect(await library.listIndexBookIds(null, 1)).toEqual([])
    expect(await files.readdir(root)).toEqual([])
    expect(() => library.getIndexFactSnapshot('missing')).toThrow('这本书已不在书架中')
  })
})
