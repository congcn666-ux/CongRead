import { describe, expect, it } from 'vitest'
import { MAX_CHAPTER_PAGE_SIZE, MAX_TXT_CHAPTERS } from '../../src/shared/chapters/contracts'
import { chapterCursor, readChapterCursor } from '../../src/shared/chapters/validation'
import { createTxtLocator } from '../../src/shared/locator'
import { MAX_CANONICAL_TEXT_UNITS } from '../../src/shared/models'
import { createTaskSnapshot } from '../../src/main/services/tasks/state-machine'
import { V1_IPC_CHANNELS } from '../../src/shared/ipc'
import { validateV1IpcRequest, validateV1IpcResponse } from '../../src/shared/validation'

const channels = V1_IPC_CHANNELS.chapters, revision = 'a'.repeat(64), contentHash = 'b'.repeat(64)
const base = { schemaVersion: 1 as const, bookId: 'book-1' }
const pageRequest = { ...base, revision, cursor: null, pageSize: MAX_CHAPTER_PAGE_SIZE }
const locateRequest = { ...base, revision, contentHash, locator: createTxtLocator(10, 10) }
const item = { id: 'chapter:' + 'c'.repeat(64), parentId: null, title: '第一章 😀', level: 0, order: 0,
  start: createTxtLocator(0, 10), end: createTxtLocator(10, 10) }
const response = (value: unknown) => ({ ok: true, value })
const task = createTaskSnapshot({ id: 'analysis', type: 'analyze', createdAt: '2026-11-08T00:00:00.000Z' })

describe('章节只读契约的运行时边界', () => {
  it('固定128项分页及20000项目录边界，不接受隐式数字或超范围 Locator', () => {
    expect(MAX_CHAPTER_PAGE_SIZE).toBe(128); expect(MAX_TXT_CHAPTERS).toBe(20_000)
    expect(validateV1IpcRequest(channels.status, base)).toBe(true)
    expect(validateV1IpcRequest(channels.page, pageRequest)).toBe(true)
    expect(validateV1IpcRequest(channels.page, { ...pageRequest, pageSize: '128' })).toBe(false)
    expect(validateV1IpcRequest(channels.locate, { ...locateRequest, locator: createTxtLocator(MAX_CANONICAL_TEXT_UNITS, MAX_CANONICAL_TEXT_UNITS) })).toBe(true)
    expect(validateV1IpcRequest(channels.locate, { ...locateRequest, locator: createTxtLocator(MAX_CANONICAL_TEXT_UNITS + 1, MAX_CANONICAL_TEXT_UNITS + 1) })).toBe(false)
    expect(validateV1IpcRequest(channels.locate, { ...locateRequest, locator: { ...locateRequest.locator, quote: { exact: '文', prefix: 'x'.repeat(1001) } } })).toBe(false)
    expect(validateV1IpcRequest(channels.locate, { ...locateRequest, locator: { ...locateRequest.locator, quote: { exact: '文', suffix: 'x'.repeat(1001) } } })).toBe(false)
  })

  it('游标只接受规范十进制顺序且有界，保留完整修订绑定', () => {
    expect(readChapterCursor(chapterCursor(revision, 19_999))).toEqual({ revision, order: 19_999 })
    expect(readChapterCursor(chapterCursor(revision, 0))).toEqual({ revision, order: 0 })
    for (const cursor of [revision + ':20000', revision + ':-1', revision + ':01', revision + ':1.0',
      revision.toUpperCase() + ':1', 'x'.repeat(1000), null]) expect(readChapterCursor(cursor)).toBeNull()
  })

  it('未分析、过期和已就绪事实可独立携带分析任务，unsupported 不得伪造任务或正文事实', () => {
    for (const state of ['unanalysed', 'stale'] as const) {
      expect(validateV1IpcResponse(channels.status, response({ ...base, facts: { state, contentHash, contentLength: 10 }, task }), base)).toBe(true)
    }
    const facts = { state: 'ready', revision, contentHash, contentLength: 10, visibleCount: 20_000 }
    expect(validateV1IpcResponse(channels.status, response({ ...base, facts, task: null }), base)).toBe(true)
    for (const invalid of [{ ...facts, visibleCount: 20_001 }, { ...facts, contentLength: MAX_CANONICAL_TEXT_UNITS + 1 },
      { ...facts, generation: 'private' }, { ...facts, state: 'pending' }]) {
      expect(validateV1IpcResponse(channels.status, response({ ...base, facts: invalid, task: null }), base)).toBe(false)
    }
    for (const reason of ['legacy', 'format']) {
      const value = { ...base, facts: { state: 'unsupported', reason }, task: null }
      expect(validateV1IpcResponse(channels.status, response(value), base)).toBe(true)
      expect(validateV1IpcResponse(channels.status, response({ ...value, task }), base)).toBe(false)
    }
    const wrongTask = createTaskSnapshot({ id: 'index', type: 'index', createdAt: task.createdAt })
    expect(validateV1IpcResponse(channels.status, response({ ...base, facts, task: wrongTask }), base)).toBe(false)
    expect(validateV1IpcResponse(channels.status, response({ ...base, facts, task }), { ...base, bookId: 'other' })).toBe(false)
  })

  it('页内顺序、起点和游标必须前进；允许隐藏父项但拒绝重复或倒序内容', () => {
    const second = { ...item, id: 'chapter:' + 'd'.repeat(64), order: 2, start: createTxtLocator(5, 10) }
    const value = { ...base, revision, items: [item, second], nextCursor: null }
    expect(validateV1IpcResponse(channels.page, response(value), pageRequest)).toBe(true)
    for (const items of [[item, item], [second, item], [item, { ...second, start: item.start }],
      [item, { ...second, id: item.id }]]) {
      expect(validateV1IpcResponse(channels.page, response({ ...value, items }), pageRequest)).toBe(false)
    }
    const request = { ...pageRequest, cursor: chapterCursor(revision, 1), pageSize: 1 }
    expect(validateV1IpcResponse(channels.page, response({ ...value, items: [second], nextCursor: chapterCursor(revision, 2) }), request)).toBe(true)
    expect(validateV1IpcResponse(channels.page, response({ ...value, items: [item] }), request)).toBe(false)
    expect(validateV1IpcResponse(channels.page, response(value))).toBe(false)
  })

  it('定位支持空结果和EOF，拒绝超出范围、正文引用或响应中的未知字段', () => {
    const value = { ...base, revision, chapter: item }
    expect(validateV1IpcResponse(channels.locate, response(value), locateRequest)).toBe(true)
    expect(validateV1IpcResponse(channels.locate, response({ ...value, chapter: null }), locateRequest)).toBe(true)
    for (const chapter of [{ ...item, start: createTxtLocator(11, 12), end: createTxtLocator(12, 12) },
      { ...item, end: createTxtLocator(9, 10) }, { ...item, start: { ...item.start, quote: { exact: '正文' } } },
      { ...item, title: '\ud800' }, { ...item, title: '标题\0正文' }, { ...item, title: '标题'.repeat(33) },
      { ...item, parentId: item.id, level: 1 }, { ...item, order: 20000 }]) {
      expect(validateV1IpcResponse(channels.locate, response({ ...value, chapter }), locateRequest)).toBe(false)
    }
    expect(validateV1IpcResponse(channels.locate, response({ ...value, path: 'private' }), locateRequest)).toBe(false)
  })
})
