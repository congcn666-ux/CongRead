import { describe, expect, it } from 'vitest'
import { LOCATOR_SCHEMA_VERSION } from '../../src/shared/locator'
import { createTaskSnapshot } from '../../src/main/services/tasks/state-machine'
import { MAX_BOOK_TAGS, MAX_TAG_NAME_LENGTH } from '../../src/shared/domain'
import { MAX_CANONICAL_TEXT_UNITS } from '../../src/shared/models'
import { V1_IPC_CHANNELS } from '../../src/shared/ipc'
import {
  MAX_COVER_THUMBNAIL_BYTES,
  MAX_IMAGE_BYTE_LENGTH,
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_METADATA_BYTES,
  MAX_LOCATOR_CFI_LENGTH,
  MAX_PAGE_SIZE,
  MAX_READER_CONTENT_LENGTH,
  MAX_TEXT_SNIPPET_LENGTH,
  isImageMetadata,
  isTxtMarkRecord,
  isTaskSnapshotsEvent,
  isTaskSubscriptionRequest,
  isReadingClearRequest,
  isReadingSummaryRequest,
  MAX_TASK_SNAPSHOT_COUNT,
  validateV1IpcRequest,
  validateV1IpcResponse,
} from '../../src/shared/validation'

const book = {
  id: 'book-1', format: 'txt', title: '长夜', author: null, description: null,
  contentHash: 'hash', sourceEncoding: 'utf-8', coverAssetId: null, status: 'reading',
  importedAt: '2026-09-03T00:00:00.000Z', lastReadAt: null, deletedAt: null,
}
const locator = { schemaVersion: LOCATOR_SCHEMA_VERSION, format: 'txt', offset: 3 }
const markStart = { ...locator, format: 'txt' as const }
const markEnd = { ...markStart, offset: 6 }
const markSelection = { bookId: book.id, start: markStart, end: markEnd, quote: '字😀' }
const markRequest = { ...markSelection, contentHash: 'a'.repeat(64), kind: 'note', note: '我的笔记' }
const mark = { ...markSelection, id: 'mark-1', kind: 'note', note: '我的笔记', createdAt: book.importedAt, updatedAt: book.importedAt }

describe('V1 IPC 运行时校验', () => {
  it('封面请求仅接收书籍与声明的操作，保存限指定模式和可编辑元数据', () => {
    const channel = V1_IPC_CHANNELS.library.cover
    const request = { bookId: book.id, action: 'choose' }
    const metadata = { title: '书名', author: null, description: '首行\r\n次行' }
    const save = { ...request, action: 'save', mode: 'selected', metadata }
    for (const action of ['thumbnail', 'choose', 'discard']) {
      expect(validateV1IpcRequest(channel, { ...request, action })).toBe(true)
    }
    expect(validateV1IpcRequest(channel, save)).toBe(true)
    expect(validateV1IpcRequest(channel, { ...save, mode: 'default' })).toBe(true)
    for (const invalid of [{ ...request, path: '/private/cover.png' }, { ...request, mode: 'selected' },
      { ...request, bookId: '../book' }, { ...request, action: 'read' }, { ...save, mode: 'custom' },
      { ...save, metadata: { ...metadata, title: '  ' } }, { ...save, metadata: { ...metadata, description: '含\0控制字符' } },
      { ...save, metadata: { ...metadata, originalPath: '/private/书.txt' } }, { ...save, coverAssetId: 'asset-1' }]) {
      expect(validateV1IpcRequest(channel, invalid)).toBe(false)
    }
  })

  it('封面预览限定 PNG data URI 和 320 KiB 解码上限，保存和丢弃仅返回空值', () => {
    const channel = V1_IPC_CHANNELS.library.cover
    const request = { bookId: book.id, action: 'thumbnail' }
    const prefix = 'data:image/png;base64,'
    const thumbnail = `${prefix}iVBORw0KGgo=`
    const ok = (value: unknown) => ({ ok: true, value })
    for (const action of ['thumbnail', 'choose']) {
      expect(validateV1IpcResponse(channel, ok(null), { ...request, action })).toBe(true)
      expect(validateV1IpcResponse(channel, ok(thumbnail), { ...request, action })).toBe(true)
    }
    const atLimit = prefix + Buffer.alloc(MAX_COVER_THUMBNAIL_BYTES).toString('base64')
    const overLimit = prefix + Buffer.alloc(MAX_COVER_THUMBNAIL_BYTES + 1).toString('base64')
    expect(atLimit.length).toBe(overLimit.length)
    expect(validateV1IpcResponse(channel, ok(atLimit), request)).toBe(true)
    expect(validateV1IpcResponse(channel, ok(overLimit), request)).toBe(false)
    for (const invalid of [prefix, `${prefix}AA=\n`, `${prefix}AQI`, `${prefix}AQI===`, `${prefix}A=QI`,
      'data:image/jpeg;base64,AAAA', 'file:///private/cover.png', { path: '/private/cover.png' }]) {
      expect(validateV1IpcResponse(channel, ok(invalid), request)).toBe(false)
    }
    for (const mutation of [{ ...request, action: 'discard' }, { ...request, action: 'save', mode: 'default',
      metadata: { title: '书名', author: null, description: null } }]) {
      expect(validateV1IpcResponse(channel, ok(null), mutation)).toBe(true)
      expect(validateV1IpcResponse(channel, ok(thumbnail), mutation)).toBe(false)
    }
  })

  it('元数据编辑只接受可编辑字段，并按 UTF-16 长度与换行规则校验', () => {
    const channel = V1_IPC_CHANNELS.library.metadata
    const binding = { bookId: book.id }
    const metadata = { title: ' 书名 ', author: '', description: '　第一行\r\n第二行\n第三行　' }
    const save = { ...binding, action: 'save', metadata }
    for (const request of [{ ...binding, action: 'read' }, { ...binding, action: 'restore' }, save,
      { ...save, metadata: { ...metadata, author: null, description: null } },
      { ...save, metadata: { title: '📘'.repeat(500), author: '字'.repeat(1_000), description: '字'.repeat(100_000) } }]) {
      expect(validateV1IpcRequest(channel, request)).toBe(true)
    }
    for (const request of [{ ...save, bookId: '../book' }, { ...save, action: 'edit' }, { ...save, metadata: null },
      { ...save, action: 'read' }, { ...save, action: 'restore' }, { ...save, imported: metadata },
      { ...binding, action: 'save' }]) {
      expect(validateV1IpcRequest(channel, request)).toBe(false)
    }
    for (const invalid of [{ title: '　 ' }, { title: '📘'.repeat(501) }, { title: '书\n名' }, { title: '书\uD800名' },
      { author: '甲\t乙' }, { author: '甲\u0085乙' }, { author: '字'.repeat(1_001) },
      { description: '第一行\r第二行' }, { description: '甲\0乙' }, { description: '字'.repeat(100_001) },
      { originalPath: '/private/书.txt' }, { contentHash: 'a'.repeat(64) }]) {
      expect(validateV1IpcRequest(channel, { ...save, metadata: { ...metadata, ...invalid } })).toBe(false)
    }
  })

  it('元数据响应限制快照字段，并核对保存规范化与恢复结果', () => {
    const channel = V1_IPC_CHANNELS.library.metadata
    const imported = { title: '历史\t书名', author: null, description: null }
    const current = { title: '书名', author: null, description: '首行\n次行' }
    const snapshot = { current, imported }
    const ok = (value: unknown) => ({ ok: true, value })
    const read = { bookId: book.id, action: 'read' }
    const restore = { ...read, action: 'restore' }
    const save = { ...read, action: 'save', metadata: { title: ' 书名 ', author: ' ', description: '首行\r\n次行' } }
    expect(validateV1IpcResponse(channel, ok(snapshot), read)).toBe(true)
    expect(validateV1IpcResponse(channel, ok(snapshot), save)).toBe(true)
    expect(validateV1IpcResponse(channel, ok({ ...snapshot, current: imported }), restore)).toBe(true)
    expect(validateV1IpcResponse(channel, ok(snapshot), restore)).toBe(false)
    expect(validateV1IpcResponse(channel, ok({ ...snapshot, current: imported }), save)).toBe(false)
    for (const invalid of [{ ...snapshot, bookId: book.id }, { ...snapshot, current: { ...current, path: '/private' } },
      { ...snapshot, imported: { ...imported, description: '字'.repeat(100_001) } }]) {
      expect(validateV1IpcResponse(channel, ok(invalid), read)).toBe(false)
    }
  })

  it('清除阅读统计仅接受明确确认并返回布尔结果', () => {
    const { clear } = V1_IPC_CHANNELS.stats
    const request = { confirmed: true }
    expect(isReadingClearRequest(request)).toBe(true)
    expect(validateV1IpcRequest(clear, request)).toBe(true)
    const accessor = { get confirmed() { throw new Error('unexpected access') } }
    for (const invalid of [null, true, {}, { confirmed: false }, { confirmed: 1 }, { confirmed: 'true' },
      { ...request, range: 'all' }, { ...request, bookId: book.id }, Object.create(request), accessor]) {
      expect(isReadingClearRequest(invalid)).toBe(false)
      expect(validateV1IpcRequest(clear, invalid)).toBe(false)
    }
    for (const value of [true, false]) expect(validateV1IpcResponse(clear, { ok: true, value })).toBe(true)
    expect(validateV1IpcResponse(clear, { ok: true, value: { cleared: true } })).toBe(false)
    expect(validateV1IpcResponse(clear, { ok: false, error: { code: 'STORAGE_FAILED', message: '清除失败' } })).toBe(true)
  })

  it('阅读统计仅接受声明范围，允许历史连续天数超过查询窗口', () => {
    const { summary } = V1_IPC_CHANNELS.stats
    const ok = (value: unknown) => ({ ok: true, value })
    const empty = { seconds: 0, characters: 0, streak: 0, days: [], books: [] }
    expect(validateV1IpcResponse(summary, ok(empty), { range: 'all' })).toBe(true)
    for (const range of [7, 30] as const) {
      const request = { range }
      expect(isReadingSummaryRequest(request)).toBe(true)
      expect(validateV1IpcRequest(summary, request)).toBe(true)
      expect(validateV1IpcResponse(summary, ok(empty), request)).toBe(false)
      const days = Array.from({ length: range }, (_, index) => ({
        date: new Date(Date.UTC(2026, 11, 25 + index)).toISOString().slice(0, 10), seconds: 0, characters: 0,
      }))
      expect(validateV1IpcResponse(summary, ok({ ...empty, days }), request)).toBe(true)
      const seconds = 30 * range, characters = 150 * range
      const books = [{ bookId: book.id, title: book.title, percentage: 25.5, seconds, characters }]
      expect(validateV1IpcResponse(summary, ok({ seconds, characters, streak: 31, books,
        days: days.map((day) => ({ ...day, seconds: 30, characters: 150 })) }), request)).toBe(true)
      expect(validateV1IpcResponse(summary, ok({ ...empty, days: [...days.slice(0, -1),
        { date: '2028-01-01', seconds: 0, characters: 0 }] }), request)).toBe(false)
      expect(validateV1IpcResponse(summary, ok({ ...empty, days: days.slice(1) }), request)).toBe(false)
    }
    for (const request of [null, {}, { range: '7' }, { range: 0 }, { range: 31 }, { range: 'ALL' }, { range: 'all', now: 42 }]) {
      expect(isReadingSummaryRequest(request)).toBe(false)
      expect(validateV1IpcRequest(summary, request)).toBe(false)
    }
    expect(isReadingSummaryRequest({ range: 'all' })).toBe(true)
    expect(validateV1IpcResponse(summary, { ok: false, error: { code: 'STORAGE_FAILED', message: '读取失败' } }, { range: 30 })).toBe(true)
  })

  it('阅读统计拒绝日期、书籍进度与计数错误及额外字段', () => {
    const { summary } = V1_IPC_CHANNELS.stats
    const readingDay = { date: '2028-02-29', seconds: 30, characters: 150 }
    const readingBook = { bookId: book.id, title: book.title, percentage: 25.5, seconds: 60, characters: 300 }
    const aggregate = { seconds: 60, characters: 300, streak: 1, books: [readingBook],
      days: [readingDay, { ...readingDay, date: '2028-03-04' }] }
    const validResponse = (value: unknown) => validateV1IpcResponse(summary, { ok: true, value }, { range: 'all' })
    expect(validResponse(aggregate)).toBe(true)
    for (const invalid of [{ date: '2026-02-29' }, { date: '2028-2-29' }, { date: '2028-02-29T00:00:00.000Z' },
      { seconds: 5.5 }, { characters: -1 }, { bookId: book.id }]) {
      expect(validResponse({ ...aggregate, days: [{ ...readingDay, ...invalid }] })).toBe(false)
    }
    for (const invalid of [{ bookId: ' ' }, { title: '' }, { percentage: -1 }, { percentage: 101 },
      { percentage: NaN }, { percentage: Infinity }, { seconds: '30' }, { characters: 1e20 }, { path: 'secret' }]) {
      expect(validResponse({ ...aggregate, books: [{ ...readingBook, ...invalid }] })).toBe(false)
    }
    for (const invalid of [{ seconds: -1 }, { characters: 0.5 }, { streak: Infinity }, { books: [readingBook, readingBook] },
      { days: [...aggregate.days].reverse() }, { days: [readingDay, readingDay] }, { days: Array(1) }, { internal: true }]) {
      expect(validResponse({ ...aggregate, ...invalid })).toBe(false)
    }
  })

  it('阅读活动仅接受书籍标识、已知信号和有界正文位置，响应只含布尔结果', () => {
    const { activity } = V1_IPC_CHANNELS.stats
    const request = { bookId: book.id, signal: 'start', offset: 0 }
    for (const signal of ['start', 'interact', 'position', 'hide', 'show', 'end']) {
      expect(validateV1IpcRequest(activity, { ...request, signal })).toBe(true)
    }
    expect(validateV1IpcRequest(activity, { ...request, offset: MAX_CANONICAL_TEXT_UNITS })).toBe(true)
    for (const invalid of [
      null, {}, { bookId: book.id, signal: 'start' }, { ...request, bookId: ' ' }, { ...request, bookId: 'bad\0id' },
      { ...request, bookId: 'a'.repeat(257) }, { ...request, signal: 'tick' }, { ...request, signal: 'focus' },
      { ...request, offset: -1 }, { ...request, offset: 0.5 }, { ...request, offset: '0' },
      { ...request, offset: NaN }, { ...request, offset: Infinity }, { ...request, offset: MAX_CANONICAL_TEXT_UNITS + 1 },
      { ...request, startedAt: 42 }, { ...request, text: '正文' }, { ...request, filePath: 'C:\\private.txt' },
    ]) expect(validateV1IpcRequest(activity, invalid)).toBe(false)

    expect(validateV1IpcResponse(activity, { ok: true, value: true })).toBe(true)
    expect(validateV1IpcResponse(activity, { ok: true, value: false })).toBe(true)
    expect(validateV1IpcResponse(activity, { ok: false, error: { code: 'NOT_FOUND', message: '找不到书籍' } })).toBe(true)
    expect(validateV1IpcResponse(activity, { ok: true, value: { accepted: true } })).toBe(false)
    expect(validateV1IpcResponse(activity, { ok: true, value: true, bookId: book.id })).toBe(false)
  })

  it('校验书架和标签分页边界、游标和精确项目结构', () => {
    const { shelfPage, tagPage } = V1_IPC_CHANNELS.library
    const request = { cursor: null, pageSize: 1 }
    const shelfBook = { id: book.id, title: book.title, author: book.author, status: book.status,
      importedAt: book.importedAt, lastReadAt: null, percentage: 0, tagIds: [] }
    const tag = { id: 'tag-1', name: '📚'.repeat(MAX_TAG_NAME_LENGTH) }
    const page = (items: unknown[], nextCursor: string | null = null) => ({ ok: true, value: { items, nextCursor } })
    expect(validateV1IpcResponse(shelfPage, page([{ ...shelfBook, coverAssetId: 'cover-1' }]), request)).toBe(true)
    for (const coverAssetId of [null, undefined, '', 'cover\0id']) {
      expect(validateV1IpcResponse(shelfPage, page([{ ...shelfBook, coverAssetId }]), request)).toBe(false)
    }
    for (const [channel, item] of [[shelfPage, shelfBook], [tagPage, tag]] as const) {
      expect(validateV1IpcRequest(channel, request)).toBe(true)
      for (const invalid of [{ cursor: '' }, { cursor: 'bad\0cursor' }, { cursor: 'x'.repeat(513) },
        { pageSize: 0 }, { pageSize: 1.5 }, { pageSize: MAX_PAGE_SIZE + 1 }, { includeDeleted: false }]) {
        expect(validateV1IpcRequest(channel, { ...request, ...invalid })).toBe(false)
      }
      expect(validateV1IpcResponse(channel, page([], null), request)).toBe(true)
      expect(validateV1IpcResponse(channel, page([item], 'next'), request)).toBe(true)
      expect(validateV1IpcResponse(channel, page([item], 'next'), { ...request, cursor: 'next' })).toBe(false)
      expect(validateV1IpcResponse(channel, page([item, item]), { ...request, pageSize: 2 })).toBe(false)
      for (const invalid of [page([item, { ...item, id: 'other' }]), page(Array(1)),
        page([], 'next'), page([item], ''), page([{ ...item, sourcePath: 'C:\\secret.txt' }]),
        page(Object.assign([item], { sourcePath: 'C:\\secret.txt' }))]) {
        expect(validateV1IpcResponse(channel, invalid, request)).toBe(false)
      }
    }
    for (const invalid of [{ status: 'archived' }, { importedAt: '今天' }, { lastReadAt: '昨天' },
      { percentage: NaN }, { percentage: -1 }, { percentage: 101 }, { tagIds: Array(1) },
      { tagIds: ['tag-1', 'tag-1'] }, { tagIds: Array.from({ length: MAX_BOOK_TAGS + 1 }, (_, index) => `tag-${index}`) }]) {
      expect(validateV1IpcResponse(shelfPage, page([{ ...shelfBook, ...invalid }]), request)).toBe(false)
    }
    for (const name of [' 历史 ', 'Cafe\u0301', '字\n字', '📚'.repeat(MAX_TAG_NAME_LENGTH + 1)]) {
      expect(validateV1IpcResponse(tagPage, page([{ ...tag, name }]), request)).toBe(false)
    }
  })

  it('校验回收站复合游标、页边界与书籍摘要结构', () => {
    const { trashPage } = V1_IPC_CHANNELS.library
    const request = { cursor: null, pageSize: 1 }
    const item = { id: '11111111-1111-4111-8111-111111111111', title: '历史', author: null, deletedAt: '2026-12-17T00:00:00.000Z' }
    const cursor = `${item.deletedAt}|${item.id}`
    const page = (items: unknown[], nextCursor: string | null = null) => ({ ok: true, value: { items, nextCursor } })

    expect(validateV1IpcRequest(trashPage, request)).toBe(true)
    expect(validateV1IpcRequest(trashPage, { ...request, cursor })).toBe(true)
    for (const invalid of [{ cursor: item.id }, { cursor: cursor.replace('.000', '') }, { cursor: cursor.replace('-12-17', '-02-30') },
      { cursor: cursor.replace('Z|', '+00:00|') }, { cursor: `${cursor}|extra` }, { cursor: `${item.deletedAt}|not-a-uuid` },
      { pageSize: 0 }, { pageSize: MAX_PAGE_SIZE + 1 }, { includeDeleted: true }]) {
      expect(validateV1IpcRequest(trashPage, { ...request, ...invalid })).toBe(false)
    }

    expect(validateV1IpcResponse(trashPage, page([]), request)).toBe(true)
    expect(validateV1IpcResponse(trashPage, page([item], cursor), request)).toBe(true)
    expect(validateV1IpcResponse(trashPage, page([item], cursor), { ...request, cursor })).toBe(false)
    expect(validateV1IpcResponse(trashPage, page([item], cursor), { ...request, pageSize: 2 })).toBe(false)
    expect(validateV1IpcResponse(trashPage, page([item, item]), { ...request, pageSize: 2 })).toBe(false)
    for (const invalid of [page([], cursor), page([item], item.id), page([item], cursor.replace('-12-17', '-12-16')),
      page([{ ...item, id: 'book-1' }]), page([{ ...item, deletedAt: null }]), page([{ ...item, author: false }]),
      page([{ ...item, originalPath: '/private' }])]) {
      expect(validateV1IpcResponse(trashPage, invalid, request)).toBe(false)
    }
  })

  it('恢复书籍需要 UUID 和规范删除时间，成功响应须与请求一致', () => {
    const { restoreBook } = V1_IPC_CHANNELS.library
    const request = { bookId: '11111111-1111-4111-8111-111111111111', deletedAt: '2026-12-17T00:00:00.000Z' }
    const success = (value: unknown) => ({ ok: true, value })
    expect(validateV1IpcRequest(restoreBook, request)).toBe(true)
    expect(validateV1IpcResponse(restoreBook, success(request), request)).toBe(true)
    for (const invalid of [{ bookId: 'book-1' }, { deletedAt: null }, { deletedAt: request.deletedAt.replace('.000', '') },
      { deletedAt: '2026-02-30T00:00:00.000Z' }, { originalPath: '/private' }]) {
      expect(validateV1IpcRequest(restoreBook, { ...request, ...invalid })).toBe(false)
      expect(validateV1IpcResponse(restoreBook, success({ ...request, ...invalid }), request)).toBe(false)
    }
    for (const mismatch of [{ bookId: '22222222-2222-4222-8222-222222222222' }, { deletedAt: '2026-12-18T00:00:00.000Z' }]) {
      expect(validateV1IpcResponse(restoreBook, success({ ...request, ...mismatch }), request)).toBe(false)
    }
  })

  it('校验书籍整理与标签变更，并将成功结果绑定到原请求', () => {
    const { organize, saveTag, deleteTag } = V1_IPC_CHANNELS.library
    const request = { bookId: book.id, status: 'finished', tagIds: ['b', 'a'] }
    const ok = (value: unknown) => ({ ok: true, value })
    expect(validateV1IpcRequest(organize, request)).toBe(true)
    expect(validateV1IpcRequest(organize, { ...request, tagIds: [] })).toBe(true)
    expect(validateV1IpcResponse(organize, ok({ ...request, tagIds: ['a', 'b'] }), request)).toBe(true)
    for (const invalid of [{ bookId: 'book\0' }, { status: 'archived' }, { tagIds: [' '] }, { tagIds: Array(1) },
      { tagIds: ['a', 'a'] }, { tagIds: Object.assign(['a'], { path: 'private' }) },
      { tagIds: Array.from({ length: MAX_BOOK_TAGS + 1 }, (_, index) => `tag-${index}`) }, { path: 'private' }]) {
      expect(validateV1IpcRequest(organize, { ...request, ...invalid })).toBe(false)
    }
    for (const mismatch of [{ bookId: 'other' }, { status: 'reading' }, { tagIds: ['b'] }, { tagIds: ['a', 'other'] }]) {
      expect(validateV1IpcResponse(organize, ok({ ...request, ...mismatch }), request)).toBe(false)
    }

    const saving = { id: 'tag-1', name: '　Cafe\u0301 📚　' }
    const tag = { id: saving.id, name: 'Café 📚' }
    expect(validateV1IpcRequest(saveTag, saving)).toBe(true)
    expect(validateV1IpcRequest(saveTag, { id: null, name: '📚'.repeat(MAX_TAG_NAME_LENGTH) })).toBe(true)
    expect(validateV1IpcResponse(saveTag, ok(tag), saving)).toBe(true)
    expect(validateV1IpcResponse(saveTag, ok(tag), { ...saving, id: null })).toBe(true)
    for (const invalid of [{ id: '' }, { name: '  ' }, { name: '字\n字' }, { name: '字\uD800' },
      { name: '📚'.repeat(MAX_TAG_NAME_LENGTH + 1) }, { bookId: 'other' }]) {
      expect(validateV1IpcRequest(saveTag, { ...saving, ...invalid })).toBe(false)
    }
    for (const mismatch of [{ id: 'other' }, { name: '历史' }, { name: saving.name }, { path: 'private' }]) {
      expect(validateV1IpcResponse(saveTag, ok({ ...tag, ...mismatch }), saving)).toBe(false)
    }

    const deletion = { id: tag.id }
    expect(validateV1IpcRequest(deleteTag, deletion)).toBe(true)
    expect(validateV1IpcRequest(deleteTag, { id: null })).toBe(false)
    expect(validateV1IpcRequest(deleteTag, { ...deletion, deleted: true })).toBe(false)
    expect(validateV1IpcResponse(deleteTag, ok({ deleted: false }), deletion)).toBe(true)
    expect(validateV1IpcResponse(deleteTag, ok({ deleted: 'false' }), deletion)).toBe(false)
    expect(validateV1IpcResponse(deleteTag, ok({ ...deletion, deleted: true }), deletion)).toBe(false)
  })

  it('接受合法请求并拒绝超限分页及递归未知字段', () => {
    expect(validateV1IpcRequest(V1_IPC_CHANNELS.library.list, {
      cursor: null, pageSize: MAX_PAGE_SIZE, includeDeleted: false,
    })).toBe(true)
    expect(validateV1IpcRequest(V1_IPC_CHANNELS.library.list, {
      cursor: null, pageSize: MAX_PAGE_SIZE + 1, includeDeleted: false,
    })).toBe(false)
    expect(validateV1IpcRequest(V1_IPC_CHANNELS.reader.updateProgress, {
      bookId: 'book-1', locator: { ...locator, quote: { exact: '正文', path: 'C:\\secret.txt' } },
    })).toBe(false)
  })

  it('限制请求与响应中的文本片段长度', () => {
    const tooLong = '字'.repeat(MAX_TEXT_SNIPPET_LENGTH + 1)
    expect(validateV1IpcRequest(V1_IPC_CHANNELS.annotations.create, {
      ...markRequest, note: tooLong,
    })).toBe(false)
    expect(validateV1IpcResponse(V1_IPC_CHANNELS.updates.check, {
      ok: true,
      value: {
        state: 'available', currentVersion: '0.2.0', error: null,
        release: { version: '1.0.0', summary: tooLong, bytes: 1 },
      },
    })).toBe(false)
    expect(validateV1IpcRequest(V1_IPC_CHANNELS.reader.updateProgress, {
      bookId: 'book-1', locator: { ...locator, quote: { exact: tooLong } },
    })).toBe(false)
    expect(validateV1IpcRequest(V1_IPC_CHANNELS.reader.updateProgress, {
      bookId: 'book-1',
      locator: {
        schemaVersion: LOCATOR_SCHEMA_VERSION,
        format: 'epub',
        cfi: 'c'.repeat(MAX_LOCATOR_CFI_LENGTH + 1),
        spineIndex: 0,
      },
    })).toBe(false)
    expect(validateV1IpcResponse(V1_IPC_CHANNELS.library.list, {
      ok: true,
      value: { items: [{ book: { ...book, title: tooLong }, cover: null }], nextCursor: null },
    })).toBe(false)
    expect(validateV1IpcResponse(V1_IPC_CHANNELS.reader.open, {
      ok: true,
      value: { book, content: '字'.repeat(MAX_READER_CONTENT_LENGTH + 1), locator: null },
    })).toBe(false)
  })

  it('创建 TXT 范围批注时校验正文版本、UTF-16 区间、摘录和笔记', () => {
    const { create } = V1_IPC_CHANNELS.annotations
    for (const valid of [
      markRequest,
      { ...markRequest, kind: 'highlight', note: null },
      { ...markRequest, kind: 'underline', note: null, quote: ' 字\n' },
      { ...markRequest, end: { ...markEnd, offset: markStart.offset + MAX_TEXT_SNIPPET_LENGTH },
        quote: '字'.repeat(MAX_TEXT_SNIPPET_LENGTH), note: '笔'.repeat(MAX_TEXT_SNIPPET_LENGTH) },
    ]) expect(validateV1IpcRequest(create, valid)).toBe(true)

    for (const invalid of [
      { contentHash: undefined }, { contentHash: 'z'.repeat(64) }, { bookId: 'book\0' },
      { start: { schemaVersion: 1, format: 'epub', cfi: '/6/4', spineIndex: 0 } },
      { end: null }, { end: { ...markEnd, offset: markStart.offset } }, { end: { ...markEnd, offset: 2 } },
      { quote: null }, { quote: '' }, { quote: '😀' }, { quote: ' \n\t' }, { quote: '甲\0乙' }, { quote: '甲\uD800乙' },
      { note: null }, { note: '  ' }, { note: '甲\0乙' }, { note: '甲\uDC00乙' },
      { kind: 'highlight' }, { kind: 'underline' }, { chapterId: 'foreign' },
      { end: { ...markEnd, offset: markStart.offset + MAX_TEXT_SNIPPET_LENGTH + 1 },
        quote: '字'.repeat(MAX_TEXT_SNIPPET_LENGTH + 1) },
    ]) expect(validateV1IpcRequest(create, { ...markRequest, ...invalid })).toBe(false)
  })

  it('校验范围批注记录并将创建和读取响应绑定到原请求', () => {
    const { create, listMarks } = V1_IPC_CHANNELS.annotations
    const ok = (value: unknown) => ({ ok: true, value })
    const firstPage = { bookId: book.id, pageSize: 1, cursor: null }
    const orphaned = { ...mark, orphaned: true }
    expect(isTxtMarkRecord(mark)).toBe(true)
    expect(isTxtMarkRecord(orphaned)).toBe(true)
    expect(validateV1IpcResponse(create, ok(mark), markRequest)).toBe(true)
    expect(validateV1IpcResponse(listMarks, ok({ items: [orphaned], nextCursor: 'next' }), firstPage)).toBe(true)
    for (const invalid of [
      { kind: 'bookmark' }, { start: markEnd }, { note: '' }, { note: '甲\0乙' }, { note: '甲\uD800乙' },
      { quote: '正文' }, { quote: ' \n\t' }, { quote: '甲\0乙' }, { quote: '甲\uDC00乙' }, { orphaned: 'true' },
      { createdAt: '2026-09-04T00:00:00.000Z' }, { updatedAt: '昨日' }, { secret: 'private' },
    ]) expect(isTxtMarkRecord({ ...mark, ...invalid })).toBe(false)

    for (const different of [
      { bookId: 'unrelated' }, { quote: '另外的' }, { note: '新笔记' },
      { start: { ...markStart, offset: 4 }, end: { ...markEnd, offset: 7 } },
      { start: { ...markStart, quote: { exact: '另一本书' } } }, { orphaned: true },
    ]) expect(validateV1IpcResponse(create, ok({ ...mark, ...different }), markRequest)).toBe(false)

    for (const invalidPage of [
      { items: [{ ...mark, bookId: 'unrelated' }], nextCursor: null },
      { items: [{ ...mark, kind: 'bookmark' }], nextCursor: null },
      { items: [mark, mark], nextCursor: null }, { items: Array(1), nextCursor: null },
      { items: [], nextCursor: 'next' }, { items: [mark], nextCursor: '' },
    ]) expect(validateV1IpcResponse(listMarks, ok(invalidPage), firstPage)).toBe(false)
    expect(validateV1IpcResponse(listMarks, ok({ items: [mark, mark], nextCursor: null }), { ...firstPage, pageSize: 2 })).toBe(false)
    expect(validateV1IpcResponse(listMarks, ok({ items: [mark], nextCursor: 'next' }), { ...firstPage, cursor: 'next' })).toBe(false)
    expect(validateV1IpcRequest(listMarks, { ...firstPage, cursor: '' })).toBe(false)
  })

  it('校验范围批注编辑和删除的并发版本与返回记录归属', () => {
    const { update, deleteMark } = V1_IPC_CHANNELS.annotations
    const deletion = { bookId: book.id, annotationId: mark.id, expectedUpdatedAt: mark.updatedAt }
    const edit = { ...deletion, kind: 'underline', note: null }
    const updated = { ...mark, kind: edit.kind, note: edit.note, updatedAt: '2026-09-03T00:00:00.001Z' }
    expect(validateV1IpcRequest(update, edit)).toBe(true)
    expect(validateV1IpcRequest(deleteMark, deletion)).toBe(true)
    for (const invalid of [
      { annotationId: 'id\0' }, { bookId: ' ' }, { expectedUpdatedAt: '2026-09-03' }, { start: markStart },
    ]) {
      expect(validateV1IpcRequest(update, { ...edit, ...invalid })).toBe(false)
      expect(validateV1IpcRequest(deleteMark, { ...deletion, ...invalid })).toBe(false)
    }
    expect(validateV1IpcRequest(update, { ...edit, kind: 'bookmark' })).toBe(false)
    for (const note of [null, ' \n ', '字\0字', '字\uDC00字']) {
      expect(validateV1IpcRequest(update, { ...edit, kind: 'note', note })).toBe(false)
    }
    expect(validateV1IpcResponse(update, { ok: true, value: updated }, edit)).toBe(true)
    for (const invalid of [
      { id: 'unrelated' }, { bookId: 'unrelated' }, { updatedAt: mark.updatedAt }, { kind: 'highlight' },
    ]) expect(validateV1IpcResponse(update, { ok: true, value: { ...updated, ...invalid } }, edit)).toBe(false)
    expect(validateV1IpcResponse(deleteMark, { ok: true, value: { deleted: true } }, deletion)).toBe(true)
    expect(validateV1IpcResponse(deleteMark, { ok: true, value: { deleted: false } }, deletion)).toBe(true)
    expect(validateV1IpcResponse(deleteMark, { ok: true, value: { deleted: true, annotationId: mark.id } }, deletion)).toBe(false)
  })

  it('仅接受规范 UUID 和声明的导出格式，响应只包含导出状态', () => {
    const { exportBook } = V1_IPC_CHANNELS.annotations
    const bookId = 'af59a7fb-ff39-4ec1-aa2e-6b38a764dc90'
    for (const format of ['md', 'txt']) expect(validateV1IpcRequest(exportBook, { bookId, format })).toBe(true)
    for (const invalid of [
      { bookId }, { bookId, format: 'pdf' }, { bookId, format: '.md' },
      { bookId, format: 'md', filePath: '/private/library/export.md' },
      { bookId: bookId.toUpperCase(), format: 'md' },
      { bookId: bookId.replace('-4', '-3'), format: 'md' },
      { bookId: bookId.replace('-a', '-7'), format: 'md' },
      { bookId: `${bookId}\n`, format: 'md' },
      { bookId: '../book', format: 'txt' },
    ]) expect(validateV1IpcRequest(exportBook, invalid)).toBe(false)

    const ok = (value: unknown) => ({ ok: true, value })
    for (const state of ['saved', 'cancelled']) expect(validateV1IpcResponse(exportBook, ok({ state }))).toBe(true)
    for (const invalid of [{}, { state: 'canceled' }, { state: 'saved', path: '/private/library/export.md' }]) {
      expect(validateV1IpcResponse(exportBook, ok(invalid))).toBe(false)
    }
    expect(validateV1IpcResponse(exportBook, { ok: false, error: { code: 'STORAGE_FAILED', message: '无法保存文件。' } })).toBe(true)
  })

  it('限制图片元数据编码大小并严格校验书架响应', () => {
    expect(isImageMetadata({
      mimeType: 'image/png', width: 100, height: 100, byteLength: 123, altText: '封面',
    })).toBe(true)
    expect(isImageMetadata({
      mimeType: 'image/png', width: 100, height: 100, byteLength: 123,
      altText: '封'.repeat(MAX_IMAGE_METADATA_BYTES),
    })).toBe(false)
    expect(() => isImageMetadata({
      mimeType: 'image/png', width: 1n, height: 100, byteLength: 123, altText: null,
    })).not.toThrow()
    expect(isImageMetadata({
      mimeType: 'image/png', width: 1n, height: 100, byteLength: 123, altText: null,
    })).toBe(false)
    expect(isImageMetadata({
      mimeType: 'image/png', width: MAX_IMAGE_DIMENSION + 1, height: 1, byteLength: 123, altText: null,
    })).toBe(false)
    expect(isImageMetadata({
      mimeType: 'image/png', width: 100, height: 100, byteLength: MAX_IMAGE_BYTE_LENGTH + 1, altText: null,
    })).toBe(false)
    expect(validateV1IpcResponse(V1_IPC_CHANNELS.library.list, {
      ok: true,
      value: { items: [{ book, cover: null }], nextCursor: null },
    })).toBe(true)
    expect(validateV1IpcResponse(V1_IPC_CHANNELS.library.list, {
      ok: true,
      value: { items: [{ book: { ...book, sourcePath: 'C:\\secret.txt' }, cover: null }], nextCursor: null },
    })).toBe(false)
  })

  it('拒绝未知错误码和响应额外字段', () => {
    expect(validateV1IpcResponse(V1_IPC_CHANNELS.backup.create, {
      ok: false, error: { code: 'UNKNOWN', message: '失败' },
    })).toBe(false)
    expect(validateV1IpcResponse(V1_IPC_CHANNELS.backup.create, {
      ok: true, value: { backupId: 'backup-1', path: 'C:\\backup' },
    })).toBe(false)
  })

  it('拒绝空标识符与空导入列表或路径', () => {
    expect(validateV1IpcRequest(V1_IPC_CHANNELS.reader.open, { bookId: '   ' })).toBe(false)
    expect(validateV1IpcRequest(V1_IPC_CHANNELS.library.importFiles, {
      source: 'drop', filePaths: [],
    })).toBe(false)
    expect(validateV1IpcRequest(V1_IPC_CHANNELS.library.importFiles, {
      source: 'drop', filePaths: ['   '],
    })).toBe(false)
    expect(validateV1IpcResponse(V1_IPC_CHANNELS.library.importFiles, {
      ok: true, value: { acceptedTaskId: '   ' },
    })).toBe(false)
    expect(validateV1IpcResponse(V1_IPC_CHANNELS.backup.create, {
      ok: true, value: { backupId: '' },
    })).toBe(false)
  })

  it('严格校验任务取消、订阅和有界快照推送', () => {
    const task = createTaskSnapshot({ id: 'task-1', type: 'import', createdAt: '2026-09-03T00:00:00.000Z' })
    expect(validateV1IpcRequest(V1_IPC_CHANNELS.tasks.cancel, { taskId: 'task-1' })).toBe(true)
    expect(validateV1IpcRequest(V1_IPC_CHANNELS.tasks.cancel, { taskId: 'task-1', channel: 'arbitrary' })).toBe(false)
    expect(validateV1IpcResponse(V1_IPC_CHANNELS.tasks.cancel, { ok: true, value: { accepted: true } })).toBe(true)
    expect(validateV1IpcResponse(V1_IPC_CHANNELS.tasks.cancel, { ok: true, value: { accepted: false } })).toBe(false)
    expect(isTaskSubscriptionRequest({ subscriptionId: 'preload-tasks-1' })).toBe(true)
    expect(isTaskSubscriptionRequest({ subscriptionId: '../bad' })).toBe(false)
    expect(isTaskSnapshotsEvent({ schemaVersion: 1, subscriptionId: 'preload-tasks-1', snapshots: [task] })).toBe(true)
    expect(isTaskSnapshotsEvent({ schemaVersion: 1, subscriptionId: 'preload-tasks-1',
      snapshots: [{ ...task, sourcePath: 'C:\\secret.txt' }] })).toBe(false)
    expect(isTaskSnapshotsEvent({ schemaVersion: 1, subscriptionId: 'preload-tasks-1',
      snapshots: Array.from({ length: MAX_TASK_SNAPSHOT_COUNT + 1 }, () => task) })).toBe(false)
    expect(isTaskSnapshotsEvent({ schemaVersion: 1, subscriptionId: 'preload-tasks-1',
      snapshots: Array.from({ length: MAX_TASK_SNAPSHOT_COUNT }, (_, index) => ({
        ...task, id: `task-${index}`, message: '字'.repeat(500),
      })) })).toBe(false)
  })
})
