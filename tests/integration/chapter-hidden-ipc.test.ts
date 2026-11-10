// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import { V1_IPC_CHANNELS } from '../../src/shared/ipc'
import type { ChapterHiddenPage, ChapterHiddenStatus, ChapterMutation } from '../../src/shared/chapters/contracts'
import type { Book } from '../../src/shared/models'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { registerChapterIpc } from '../../src/main/ipc/register-chapter-ipc'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import { ChapterNavigation } from '../../src/main/services/chapters/navigation'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'

const transport = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, input: unknown) => Promise<unknown>>(),
  event: null as unknown, expose: vi.fn(), invoke: vi.fn(), failChannel: '',
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle(channel: string, handler: (event: unknown, input: unknown) => Promise<unknown>) {
      if (transport.failChannel === channel || transport.handlers.has(channel)) throw new Error('private registration failure')
      transport.handlers.set(channel, handler)
    },
    removeHandler(channel: string) { transport.handlers.delete(channel) },
  },
  contextBridge: { exposeInMainWorld: transport.expose },
  ipcRenderer: { invoke: transport.invoke, on: vi.fn(), send: vi.fn(), removeListener: vi.fn() },
}))
await import('../../src/preload/index')
const api = (transport.expose.mock.calls[0]![1] as CongReadApi).chapters
const channels = V1_IPC_CHANNELS.chapters
const bookId = 'hidden-book', revision = 'a'.repeat(64), contentHash = 'b'.repeat(64), hiddenRevision = 'd'.repeat(64)
const statusRequest = { schemaVersion: 1 as const, bookId }
const hideRequest = { ...statusRequest, contentHash, revision, hiddenRevision, chapterId: 'chapter:' + 'c'.repeat(64) }
const pageRequest = { ...statusRequest, revision: hiddenRevision, cursor: null, pageSize: 1 }
const restoreRequest = { ...statusRequest, revision: hiddenRevision, startOffset: 2 }
const hiddenStatus: ChapterHiddenStatus = { ...statusRequest, contentHash, contentLength: 10, revision: hiddenRevision, count: 1 }
const choice = { startOffset: 2, title: '第一章 开始', recognized: true }
const hiddenPage: ChapterHiddenPage = { ...statusRequest, revision: hiddenRevision, items: [choice], nextCursor: null }
const mutation: ChapterMutation = { ...statusRequest, accepted: true }
const requests = { hide: hideRequest, hiddenStatus: statusRequest, hiddenPage: pageRequest, restore: restoreRequest }
const methods = ['hide', 'hiddenStatus', 'hiddenPage', 'restore'] as const
const cleanups: Array<() => void> = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  expect(transport.handlers.size).toBe(0)
  transport.failChannel = ''; transport.invoke.mockReset()
})

function serviceMocks() {
  return {
    hide: vi.fn<ChapterNavigation['hide']>(async () => structuredClone(mutation)),
    hiddenStatus: vi.fn<ChapterNavigation['hiddenStatus']>(async () => structuredClone(hiddenStatus)),
    hiddenPage: vi.fn<ChapterNavigation['hiddenPage']>(async () => structuredClone(hiddenPage)),
    restore: vi.fn<ChapterNavigation['restore']>(async () => structuredClone(mutation)),
    status: vi.fn<ChapterNavigation['status']>(), page: vi.fn<ChapterNavigation['page']>(), locate: vi.fn<ChapterNavigation['locate']>(),
  }
}
function register(service: Parameters<typeof registerChapterIpc>[0]) {
  const mainBundleDirectory = path.resolve('C:/congread/.vite/build')
  const frame = { url: pathToFileURL(path.join(mainBundleDirectory, '../renderer/main_window/index.html')).href }
  const contents = { mainFrame: frame }, event = { sender: contents, senderFrame: frame }
  const revoke = trustIpcWebContents(contents as never, { mainBundleDirectory, rendererName: 'main_window' })
  cleanups.push(revoke)
  const dispose = registerChapterIpc(service); cleanups.push(dispose)
  transport.event = event
  transport.invoke.mockImplementation(async (channel: string, input: unknown) => {
    const handler = transport.handlers.get(channel)
    if (!handler) throw new Error('missing handler')
    return structuredClone(await handler(transport.event, structuredClone(input)))
  })
  return { event, frame, contents, revoke, dispose }
}
function setup() { const service = serviceMocks(); return { service, ...register(service) } }

async function sqliteFixture(operation: 'hide' | 'restore') {
  const fixture = createTestDatabase(); cleanups.push(() => fixture.dispose())
  const now = '2026-11-10T00:00:00.000Z', text = '第一章 开始\n正文\n\n第二章 继续\n正文'
  const context = createSqliteRepositoryContext(fixture.connection, () => now)
  const book: Book = { id: randomUUID(), title: 'IPC隐藏样本', originalFileName: '样本.txt',
    originalPath: 'Z:\\never-created\\样本.txt', sourceEncoding: 'utf-8',
    contentHash: createHash('sha256').update(text).digest('hex'), contentLength: text.length, importedAt: now,
    lastReadAt: null, progress: { anchorOffset: 0, percentage: 0, updatedAt: null } }
  await context.library.add(book)
  context.chapters.replace({ bookId: book.id, contentHash: book.contentHash, expectedGeneration: null,
    generation: randomUUID(), outline: analyzeTxtChapters(text) })
  const committed = vi.fn<(id: string) => void>()
  const navigation = new ChapterNavigation({ getSearchSnapshot: vi.fn(async () => { throw new Error('不应读取正文') }) },
    new TaskCoordinator({ now: () => now }), context.chapters, committed)
  const status = await navigation.status({ schemaVersion: 1, bookId: book.id })
  if (status.facts.state !== 'ready') throw new Error('Expected ready')
  const page = await navigation.page({ schemaVersion: 1, bookId: book.id, revision: status.facts.revision, cursor: null, pageSize: 128 })
  const target = page.items[0]
  const hide = { schemaVersion: 1 as const, bookId: book.id, contentHash: book.contentHash, chapterId: target.id,
    revision: status.facts.revision, hiddenRevision: (await navigation.hiddenStatus({ schemaVersion: 1, bookId: book.id })).revision }
  if (operation === 'restore') await navigation.hide(hide)
  const restore = { schemaVersion: 1 as const, bookId: book.id, startOffset: target.start.offset,
    revision: (await navigation.hiddenStatus({ schemaVersion: 1, bookId: book.id })).revision }
  committed.mockClear()
  const db = fixture.connection.database
  const data = () => Object.fromEntries(['books', 'reading_progress', 'chapters', 'chapter_hidden_choices', 'chapter_hidden_state']
    .map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]))
  return { context, navigation, db, committed, book, target, hide, restore, data }
}

describe('章节隐藏 Main / Preload 双层边界', () => {
  it('四个新 API 只调用固定白名单，hide/restore 接收真实可调用的 assertActive', async () => {
    const { service } = setup()
    expect(Object.isFrozen(api)).toBe(true)
    expect([...transport.handlers.keys()]).toEqual(Object.values(channels))
    const guards: Array<() => void> = []
    for (const method of ['hide', 'restore'] as const) {
      service[method].mockImplementationOnce(async (_input: unknown, guard?: () => void) => {
        if (typeof guard !== 'function') throw new Error('Missing assertActive capability')
        guard(); guards.push(guard)
        return mutation
      })
    }
    await expect(api.hide(hideRequest)).resolves.toEqual({ ok: true, value: mutation })
    await expect(api.restore(restoreRequest)).resolves.toEqual({ ok: true, value: mutation })
    await expect(api.hiddenStatus(statusRequest)).resolves.toEqual({ ok: true, value: hiddenStatus })
    await expect(api.hiddenPage(pageRequest)).resolves.toEqual({ ok: true, value: hiddenPage })
    expect(guards).toHaveLength(2)
    for (const method of methods) expect(transport.invoke).toHaveBeenCalledWith(channels[method], requests[method])
  })

  it.each([
    ['hide', { ...statusRequest, contentHash, revision, chapterId: hideRequest.chapterId }],
    ['hide', { ...hideRequest, hiddenRevision: 'bad' }], ['hide', { ...hideRequest, hiddenRevision: null }],
    ['hide', { ...hideRequest, revision: hiddenRevision, hiddenRevision: undefined }],
    ['hide', { ...hideRequest, chapterId: 'chapter:bad' }], ['hide', { ...hideRequest, contentHash: 'bad' }],
    ['hide', { ...hideRequest, secret: 'private' }], ['hiddenStatus', { ...statusRequest, path: 'private' }],
    ['hiddenPage', { ...pageRequest, pageSize: 129 }], ['hiddenPage', { ...pageRequest, pageSize: 0 }],
    ['hiddenPage', { ...pageRequest, cursor: `${hiddenRevision}:01` }],
    ['hiddenPage', { ...pageRequest, revision: 'bad' }], ['hiddenPage', { ...pageRequest, extra: true }],
    ['restore', { ...restoreRequest, startOffset: -1 }], ['restore', { ...restoreRequest, startOffset: 0.5 }],
    ['restore', { ...restoreRequest, revision: 'bad' }], ['restore', { ...restoreRequest, contentHash }],
  ] as const)('%s 非法请求在 Preload 与 Main 分别拒绝，服务零调用', async (method, invalid) => {
    const { service, event } = setup()
    await expect(api[method](invalid as never)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(transport.invoke).not.toHaveBeenCalled()
    await expect(transport.handlers.get(channels[method])!(event, invalid)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(service[method]).not.toHaveBeenCalled()
  })

  it.each(methods)('%s 拒绝抛错getter、非注册窗口、子frame及外部页面，不泄漏私有错误', async (method) => {
    const { service, event, frame } = setup(), handler = transport.handlers.get(channels[method])!
    const poisoned = Object.defineProperty({}, 'bookId', { get() { throw new Error('private getter failure') } })
    for (const result of [await api[method](poisoned as never), await handler(event, poisoned)]) {
      expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
      expect(JSON.stringify(result)).not.toContain('private')
    }
    for (const invalid of [{ sender: { mainFrame: frame }, senderFrame: frame }, { ...event, senderFrame: { url: frame.url } }]) {
      await expect(handler(invalid, requests[method])).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    }
    frame.url = 'https://example.invalid/'
    await expect(handler(event, requests[method])).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    expect(service[method]).not.toHaveBeenCalled()
  })

  it('四类新响应在 Main 和 Preload 分别拒绝跨书/超页/错修订/未知字段', async () => {
    const { service } = setup()
    const invalid: Array<readonly [typeof methods[number], unknown]> = [
      ['hide', { ...mutation, bookId: 'other' }], ['hide', { ...mutation, accepted: false }], ['hide', { ...mutation, secret: true }],
      ['restore', { ...mutation, bookId: 'other' }], ['restore', { ...mutation, startOffset: 2 }],
      ['hiddenStatus', { ...hiddenStatus, bookId: 'other' }], ['hiddenStatus', { ...hiddenStatus, count: 100001 }],
      ['hiddenStatus', { ...hiddenStatus, contentHash: 'bad' }], ['hiddenStatus', { ...hiddenStatus, secret: true }],
      ['hiddenPage', { ...hiddenPage, bookId: 'other' }], ['hiddenPage', { ...hiddenPage, revision }],
      ['hiddenPage', { ...hiddenPage, items: [choice, { ...choice, startOffset: 3 }] }],
      ['hiddenPage', { ...hiddenPage, items: [{ ...choice, recognized: 'yes' }] }],
      ['hiddenPage', { ...hiddenPage, items: [{ ...choice, path: 'private' }] }],
      ['hiddenPage', { ...hiddenPage, items: [{ ...choice, title: '标题\n正文' }] }],
      ['hiddenPage', { ...hiddenPage, nextCursor: `${hiddenRevision}:3` }], ['hiddenPage', { ...hiddenPage, secret: true }],
    ]
    for (const [method, value] of invalid) {
      service[method].mockResolvedValueOnce(value as never)
      await expect(api[method](requests[method] as never)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
      transport.invoke.mockResolvedValueOnce({ ok: true, value })
      await expect(api[method](requests[method] as never)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    }
  })

  it.each([
    ['hiddenStatus', 'revoke'], ['hiddenStatus', 'dispose'], ['hiddenStatus', 'navigation'],
    ['hiddenPage', 'revoke'], ['hiddenPage', 'dispose'], ['hiddenPage', 'navigation'],
  ] as const)('%s 等待期间 %s 后不交付迟到的隐藏列表事实', async (method, action) => {
    const f = setup()
    let finish!: () => void
    if (method === 'hiddenStatus') f.service.hiddenStatus.mockImplementationOnce(() => new Promise<ChapterHiddenStatus>((resolve) => {
      finish = () => resolve(hiddenStatus)
    }))
    else f.service.hiddenPage.mockImplementationOnce(() => new Promise<ChapterHiddenPage>((resolve) => {
      finish = () => resolve(hiddenPage)
    }))
    const pending = api[method](requests[method] as never)
    if (action === 'revoke') f.revoke()
    else if (action === 'dispose') f.dispose()
    else f.frame.url = 'https://example.invalid/'
    finish()
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: action === 'dispose' ? 'CANCELLED' : 'PERMISSION_DENIED' } })
  })

  it.each(Object.values(channels))('注册至 %s 失败时回滚全部已装handler，可重新注册七个白名单并幂等注销', (channel) => {
    const service = serviceMocks()
    transport.failChannel = channel
    expect(() => registerChapterIpc(service)).toThrow('private registration failure')
    expect(transport.handlers.size).toBe(0)
    transport.failChannel = ''
    const dispose = registerChapterIpc(service); cleanups.push(dispose)
    expect([...transport.handlers.keys()]).toEqual(Object.values(channels))
    expect(() => registerChapterIpc(service)).toThrow('already registered')
    dispose(); dispose()
    expect(transport.handlers.size).toBe(0)
  })
})

describe('真实 SQLite 章节写入的 IPC 生命周期', () => {
  it.each([
    ['hide', 'revoke', 'await'], ['hide', 'dispose', 'await'], ['hide', 'navigation', 'await'],
    ['restore', 'revoke', 'await'], ['restore', 'dispose', 'await'], ['restore', 'navigation', 'await'],
    ['hide', 'revoke', 'guard'], ['hide', 'dispose', 'guard'], ['hide', 'navigation', 'guard'],
    ['restore', 'revoke', 'guard'], ['restore', 'dispose', 'guard'], ['restore', 'navigation', 'guard'],
  ] as const)('%s 在 %s/%s 撤销后不提交事实、不通知搜索', async (operation, action, stage) => {
    const f = await sqliteFixture(operation), ipc = register(f.navigation), before = f.data()
    const revoke = () => {
      if (action === 'revoke') ipc.revoke()
      else if (action === 'dispose') ipc.dispose()
      else ipc.frame.url = 'https://example.invalid/'
    }
    if (stage === 'guard') {
      if (operation === 'hide') {
        const write = f.context.chapters.hideChapter.bind(f.context.chapters)
        vi.spyOn(f.context.chapters, 'hideChapter').mockImplementationOnce((input, guard) => { revoke(); return write(input, guard) })
      } else {
        const write = f.context.chapters.restoreHiddenChapter.bind(f.context.chapters)
        vi.spyOn(f.context.chapters, 'restoreHiddenChapter').mockImplementationOnce((input, guard) => { revoke(); return write(input, guard) })
      }
    }
    const pending = operation === 'hide' ? api.hide(f.hide) : api.restore(f.restore)
    if (stage === 'await') revoke()
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: action === 'dispose' ? 'CANCELLED' : 'PERMISSION_DENIED' } })
    expect(f.data()).toEqual(before); expect(f.committed).not.toHaveBeenCalled()
  })

  it.each([
    ['hide', 'dispose'], ['hide', 'revoke'], ['hide', 'navigation'],
    ['restore', 'dispose'], ['restore', 'revoke'], ['restore', 'navigation'],
  ] as const)('%s 提交后通知异常及 %s 保留最小成功ack，事实已持久提交', async (operation, action) => {
    const f = await sqliteFixture(operation), ipc = register(f.navigation)
    let notifiedAfterCommit = false
    f.committed.mockImplementation((id) => {
      notifiedAfterCommit = !f.db.isTransaction && id === f.book.id
      if (action === 'dispose') ipc.dispose()
      else if (action === 'revoke') ipc.revoke()
      else ipc.frame.url = 'https://example.invalid/'
      throw new Error('private notification failure')
    })
    const pending = operation === 'hide' ? api.hide(f.hide) : api.restore(f.restore)
    const result = await pending
    expect(notifiedAfterCommit).toBe(true); expect(f.committed).toHaveBeenCalledOnce()
    expect(f.db.prepare('SELECT hidden FROM chapters WHERE id = ?').get(f.target.id)?.hidden).toBe(operation === 'hide' ? 1 : 0)
    expect(f.db.prepare('SELECT count(*) AS n FROM chapter_hidden_choices WHERE book_id = ?').get(f.book.id)?.n).toBe(operation === 'hide' ? 1 : 0)
    expect(result).toEqual({ ok: true, value: { schemaVersion: 1, bookId: f.book.id, accepted: true } })
  })
})
