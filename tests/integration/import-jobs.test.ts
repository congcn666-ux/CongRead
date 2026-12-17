// @vitest-environment node
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { importSelection } from '../../src/main/services/import/selection'
import { recoverImports } from '../../src/main/services/import/recovery'

let fixture: ReturnType<typeof createTestDatabase>
beforeEach(() => { fixture = createTestDatabase() })
afterEach(() => fixture.dispose())

function setup() {
  const { connection, directory } = fixture
  const { library, importJobs: jobs } = createSqliteRepositoryContext(connection)
  const service = new BookImportService(directory, library)
  const first = path.join(directory, '第一卷.txt')
  const second = path.join(directory, '第二卷.TXT')
  const items = () => connection.database.prepare('SELECT * FROM import_items ORDER BY item_index').all()
  const job = () => connection.database.prepare('SELECT * FROM import_jobs').get()
  return { connection, directory, jobs, service, library, first, second, items, job }
}

it('多选保留逐项结果与原顺序，不把完整路径和正文写入任务表', async () => {
  const { jobs, service, first, second, items, job, directory } = setup()
  await writeFile(first, '测试私有正文')
  await writeFile(second, '第二册正文')
  await importSelection(service, [first, first, path.join(directory, '不存在.txt'), second], jobs)
  expect(job()).toMatchObject({ state: 'completed', total_items: 4, completed_items: 4 })
  expect(items()).toMatchObject([
    { state: 'success', source_name: '第一卷.txt', format: 'txt' },
    { state: 'duplicate', error_code: 'DUPLICATE_BOOK' },
    { state: 'failed', error_code: 'FILE_NOT_FOUND' },
    { state: 'success', source_name: '第二卷.TXT', format: 'txt' },
  ])
  for (const item of items()) {
    expect(item.source_path).toBeNull()
    if (item.state === 'success') expect(item.id).toBe(item.book_id)
  }
  expect(JSON.stringify(items())).not.toContain('测试私有正文')
})

it('启动恢复区分已发布、未提交和未开始项，重复执行不改变结果', async () => {
  const { jobs, connection, directory, service, first, items, job, library } = setup()
  await writeFile(first, '山海')
  const batch = jobs.create([first, first, first].map(filePath => ({ filePath })))
  expect(job()).toMatchObject({ state: 'queued', completed_items: 0 })
  expect(items().map(item => item.state)).toEqual(['queued', 'queued', 'queued'])
  const [published, running] = batch.items
  expect(jobs.start(batch.id, published)).toBe(true)
  expect(jobs.start(batch.id, published)).toBe(false)
  const book = await service.import(first, { itemId: published })
  jobs.start(batch.id, running)
  connection.close()
  connection.open()
  await recoverImports(directory, library)
  jobs.recover()
  expect(job()).toMatchObject({ state: 'cancelled', completed_items: 3 })
  const snapshot = items()
  expect(snapshot).toMatchObject([
    { state: 'success', book_id: book.id, content_hash: book.contentHash },
    { state: 'cancelled', error_code: 'CANCELLED' },
    { state: 'cancelled', error_code: 'CANCELLED' },
  ])
  jobs.recover()
  expect(items()).toEqual(snapshot)
  expect((await service.read(book.id)).text).toBe('山海')
})

it('结果与计数同一事务，失败回滚，重复结束不会二次计数', () => {
  const { jobs, connection, first, items, job } = setup()
  const { id, items: [item] } = jobs.create([{ filePath: first }])
  jobs.start(id, item)
  const result = { ok: false, error: { code: 'CANCELLED', message: '取消' } } as const
  connection.database.exec("CREATE TRIGGER fail BEFORE UPDATE ON import_jobs BEGIN SELECT RAISE(ABORT,'test'); END")
  expect(() => jobs.finish(id, item, result)).toThrow()
  expect(items()[0].state).toBe('running')
  expect(job()?.completed_items).toBe(0)
  connection.database.exec('DROP TRIGGER fail')
  expect(jobs.finish(id, item, result)).toBe(true)
  expect(jobs.finish(id, item, result)).toBe(false)
  expect(job()).toMatchObject({ state: 'cancelled', completed_items: 1 })
})
