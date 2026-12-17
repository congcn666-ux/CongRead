// @vitest-environment node
import type { IpcMainInvokeEvent } from 'electron'
import { expect, it, vi } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { metadataHandler } from '../../src/main/ipc/metadata-handler'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'

it('只接受受信主窗口提交的三个字段，事务失败保留旧数据且不泄露路径', async () => {
  const fixture = createTestDatabase()
  const frame = { url: 'http://localhost:1234/' }
  const event = { sender: { mainFrame: frame }, senderFrame: frame } as unknown as IpcMainInvokeEvent
  const untrust = trustIpcWebContents(event.sender, {
    mainBundleDirectory: fixture.directory, rendererName: 'main', devServerUrl: frame.url,
  })
  try {
    const { books, library } = createSqliteRepositoryContext(fixture.connection)
    const bookId = '11111111-1111-4111-8111-111111111111'
    await library.add({
      id: bookId, title: '原名', originalFileName: '原名.txt', originalPath: '/private/原名.txt',
      sourceEncoding: 'utf-8', contentHash: 'a'.repeat(64), contentLength: 10,
      importedAt: '2026-09-01T00:00:00.000Z', lastReadAt: null,
      progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
    })
    const committed = vi.fn()
    const run = metadataHandler(books, () => false, committed)
    const imported = { title: '原名', author: null, description: null }
    const current = { title: '新名', author: null, description: '摘要\n二' }
    expect(await run(event, { bookId, action: 'read' })).toEqual({ ok: true, value: { imported, current: imported } })
    const request = { bookId, action: 'save', metadata: { title: ' 新名 ', author: '  ', description: ' 摘要\r\n二 ' } }
    expect(await run(event, { ...request, originalPath: '/forged' })).toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(await run(event, request)).toEqual({ ok: true, value: { imported, current } })
    expect(committed).toHaveBeenCalledExactlyOnceWith(bookId)
    fixture.connection.database.exec(`CREATE TRIGGER fail_metadata AFTER UPDATE OF title ON books
      BEGIN SELECT RAISE(ABORT, '/private/path'); END`)
    const failure = await run(event, { bookId, action: 'restore' })
    expect(failure).toMatchObject({ error: { code: 'STORAGE_FAILED' } })
    expect(JSON.stringify(failure)).not.toContain('private')
    expect(books.metadata(bookId)).toEqual({ current, imported })
    expect(committed).toHaveBeenCalledOnce()
    fixture.connection.database.exec('DROP TRIGGER fail_metadata')
    expect(await run(event, { bookId, action: 'restore' })).toEqual({ ok: true, value: { current: imported, imported } })
    untrust()
    expect(await run(event, request)).toMatchObject({ error: { code: 'PERMISSION_DENIED' } })
  } finally { untrust(); fixture.dispose() }
})
