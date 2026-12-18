// @vitest-environment node
import { describe, expect, expectTypeOf, it } from 'vitest'
import { isSearchHit, isSearchIndexStatus, isSearchPage, isSearchText, MAX_SEARCH_PAGE_SIZE,
  MAX_SEARCH_QUERY_LENGTH, MAX_SEARCH_SNIPPET_LENGTH, parseSearchQuery, searchNavigationMatches, SEARCH_FIELDS,
  type SearchHit, type SearchIndexStatus, type SearchPage } from '../../src/shared/search'
import { isSearchDocument, SEARCH_CHUNK_LENGTH, SEARCH_CHUNK_OVERLAP, type SearchDocument } from '../../src/main/services/search/contracts'
import type { EpubLocator, PdfLocator, TxtLocator } from '../../src/shared/locator'
import { MAX_PAGE_SIZE, MAX_TEXT_SNIPPET_LENGTH } from '../../src/shared/validation/ipc'

const hash = 'a'.repeat(64)
const baseQuery = { schemaVersion: 1, scope: { kind: 'book', bookId: 'book-1' }, keyword: '阅读' }
function hit(): SearchHit {
  return { id: 'hit-1', bookId: 'book-1', sourceId: 'body-1', field: 'body',
    locator: { schemaVersion: 1, format: 'txt', offset: 10 }, matchOffset: 10, matchLength: 2,
    snippet: { text: '一起阅读', highlight: { start: 2, end: 4 } } }
}
function status(): SearchIndexStatus {
  return { schemaVersion: 1, bookId: 'book-1', state: 'unindexed', staleReason: null, contentHash: hash,
    indexedContentHash: null, indexVersion: null, updatedAt: null, taskId: null, errorCode: null }
}
function page(): SearchPage {
  return { schemaVersion: 1, state: 'ready', items: [hit()], total: 2, nextCursor: 'opaque_token',
    indexGeneration: 'generation-1', coverage: { indexedBooks: 1, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 } }
}
function document(): SearchDocument<'txt'> {
  return { schemaVersion: 1, indexVersion: 1, id: 'chunk-1', bookId: 'book-1', sourceId: 'body-1', contentHash: hash,
    field: 'body', format: 'txt', locator: { schemaVersion: 1, format: 'txt', offset: 0 },
    chunkIndex: 0, sourceOffset: 0, ownedLength: 2, text: '阅读星河' }
}

describe('SEARCH-CORE-02 查询契约', () => {
  it('仅单书可以显式请求导航，未请求的规范 DTO 仍无该属性', () => {
    expect(parseSearchQuery(baseQuery)).not.toHaveProperty('navigation')
    expect(parseSearchQuery({ ...baseQuery, navigation: true }).navigation).toBe(true)
    for (const navigation of [false, null, undefined, 1, 'true', {}]) {
      expect(() => parseSearchQuery({ ...baseQuery, navigation })).toThrow()
    }
    expect(() => parseSearchQuery({ ...baseQuery, scope: { kind: 'library' }, navigation: true })).toThrow()
  })

  it('校验正向、反向和末页游标的版本、代次、指纹和实际页起点', () => {
    const token = (o: number, q = hash, g = 'generation-1') => Buffer.from(JSON.stringify({ v: 1, g, q, o })).toString('base64url')
    const request = parseSearchQuery({ ...baseQuery, navigation: true, pageSize: 1, cursor: token(2) })
    const nav = { startIndex: 2, previousCursor: token(1), lastCursor: token(3), snapshotId: hash, contentHash: hash }
    const valid = { ...page(), total: 4, nextCursor: nav.lastCursor, navigation: nav }
    expect(searchNavigationMatches(valid, request)).toBe(true)
    for (const candidate of [{ ...valid, navigation: undefined }, { ...valid, total: 2 }, { ...valid, items: [] },
      { ...valid, nextCursor: null }, { ...valid, nextCursor: token(4) }, { ...valid, nextCursor: token(3, 'b'.repeat(64)) },
      { ...valid, navigation: { ...nav, startIndex: 1 } }, { ...valid, navigation: { ...nav, previousCursor: null } },
      { ...valid, navigation: { ...nav, previousCursor: token(1, hash, 'other') } },
      { ...valid, navigation: { ...nav, lastCursor: token(2) } }]) {
      expect(searchNavigationMatches(candidate, request)).toBe(false)
    }
    expect(searchNavigationMatches(valid, { ...request, cursor: null })).toBe(false)
    expect(searchNavigationMatches(valid, parseSearchQuery(baseQuery))).toBe(false)
    for (const malformed of [{ ...nav, startIndex: -1 }, { ...nav, snapshotId: 'wrong' },
      { ...nav, contentHash: null }, { ...nav, previousCursor: '=' }, { ...nav, extra: true }, undefined]) {
      expect(isSearchPage({ ...valid, navigation: malformed })).toBe(false)
    }
    const unavailable = { ...page(), state: 'unavailable', items: [], total: null, nextCursor: null, indexGeneration: null,
      coverage: { indexedBooks: 0, pendingBooks: 1, failedBooks: 0, unsupportedBooks: 0 } }
    expect(isSearchPage(unavailable)).toBe(true)
    expect(isSearchPage({ ...unavailable, navigation: nav })).toBe(false)
  })
  it('默认排除回收站、按文档位置排序，区分单书和全库作用域', () => {
    const query = parseSearchQuery(baseQuery)
    expect(query).toMatchObject({ pageSize: 20, cursor: null, sort: 'document-order',
      filters: { fields: SEARCH_FIELDS, formats: ['txt', 'epub', 'pdf'], statuses: ['unread', 'reading', 'finished'], tagIds: [], includeDeleted: false } })
    expect(parseSearchQuery({ ...baseQuery, scope: { kind: 'library' } }).scope).toEqual({ kind: 'library' })
    expect(parseSearchQuery({ ...baseQuery, keyword: ' 100%_" OR * ', filters: { includeDeleted: true } }).keyword).toBe(' 100%_" OR * ')
  })

  it('分页和多类过滤可表达，深拷贝并冻结所有输入数组和作用域', () => {
    const input = { ...baseQuery, scope: { ...baseQuery.scope }, pageSize: 100, cursor: 'cursor_123-4',
      filters: { fields: ['body', 'note'], formats: ['txt'], statuses: ['reading'], tagIds: ['tag-1', 'tag-2'], bookIds: ['book-1', 'book-2'], includeDeleted: true } }
    const query = parseSearchQuery(input)
    input.scope.bookId = 'mutated'
    input.filters.fields.push('unknown')
    input.filters.tagIds[0] = 'mutated'
    input.filters.bookIds[0] = 'mutated'
    expect(query.scope).toEqual({ kind: 'book', bookId: 'book-1' })
    expect(query.filters.fields).toEqual(['body', 'note'])
    expect(query.filters.tagIds).toEqual(['tag-1', 'tag-2'])
    expect(query.filters.bookIds).toEqual(['book-1', 'book-2'])
    for (const value of [query, query.scope, query.filters, query.filters.fields, query.filters.formats, query.filters.statuses, query.filters.tagIds, query.filters.bookIds]) {
      expect(Object.isFrozen(value)).toBe(true)
    }
    expect(parseSearchQuery(baseQuery).filters).not.toHaveProperty('bookIds')
    expect(parseSearchQuery({ ...baseQuery, filters: { bookIds: [] } }).filters.bookIds).toEqual([])
  })

  it('拒绝未知/越界输入，不接收任意 SQL、路径或模糊 coercion 参数', () => {
    for (const patch of [
      { schemaVersion: 2 }, { scope: { kind: 'book' } }, { scope: { kind: 'library', bookId: 'book-1' } },
      { scope: { kind: 'book', bookId: '../escape' } }, { scope: { kind: 'all' } },
      { keyword: '' }, { keyword: ' \n\t ' }, { keyword: '\0' }, { keyword: 'x'.repeat(129) }, { keyword: '\ud800' },
      { keyword: 42 }, { pageSize: 0 }, { pageSize: 101 }, { pageSize: 1.2 }, { pageSize: '20' }, { pageSize: undefined },
      { cursor: '' }, { cursor: '../path' }, { cursor: 'x'.repeat(513) }, { cursor: undefined },
      { filters: null }, { filters: undefined }, { filters: { includeDeleted: 'true' } }, { filters: { where: '1=1' } },
      { filters: { fields: [] } }, { filters: { fields: ['body', 'body'] } }, { filters: { fields: ['sql'] } },
      { filters: { formats: ['mobi'] } }, { filters: { statuses: [] } }, { filters: { tagIds: ['../file'] } },
      { filters: { tagIds: Array.from({ length: 101 }, (_, index) => `tag-${index}`) } },
      { filters: { bookIds: ['../file'] } }, { filters: { bookIds: ['book-1', 'book-1'] } }, { filters: { bookIds: 'book-1' } },
      { filters: { bookIds: Array.from({ length: 101 }, (_, index) => `book-${index}`) } },
      { filePath: 'file.txt' }, { sql: 'DROP TABLE books' }, { sort: 'random' },
    ]) expect(() => parseSearchQuery({ ...baseQuery, ...patch }), JSON.stringify(patch)).toThrow('Invalid search contract')
    for (const invalid of [null, [], Object.create(baseQuery), new Date()]) expect(() => parseSearchQuery(invalid)).toThrow()
    expect(parseSearchQuery({ ...baseQuery, keyword: '🚀'.repeat(64) }).keyword.length).toBe(128)
  })
})

describe('索引状态不冒充搜索完成', () => {
  it('缺失、排队、构建、已完成、过期、失败和不支持有明确且一致的状态', () => {
    const indexed = { indexedContentHash: hash, indexVersion: 1, updatedAt: '2026-10-11T00:00:00.000Z' }
    for (const value of [status(), { ...status(), state: 'queued', taskId: 'task-1' },
      { ...status(), state: 'indexing', taskId: 'task-1', ...indexed }, { ...status(), state: 'ready', ...indexed },
      { ...status(), state: 'stale', staleReason: 'content-changed', ...indexed, contentHash: 'b'.repeat(64) },
      { ...status(), state: 'stale', staleReason: 'index-version', ...indexed, indexVersion: 2 },
      { ...status(), state: 'stale', staleReason: 'facts-changed', ...indexed },
      { ...status(), state: 'failed', errorCode: 'STORAGE_FAILED' }, { ...status(), state: 'unsupported' },
    ]) expect(isSearchIndexStatus(value), JSON.stringify(value)).toBe(true)
    for (const patch of [{ state: 'ready' }, { state: 'queued' }, { state: 'indexing' }, { state: 'stale', ...indexed },
      { state: 'failed' }, { state: 'failed', errorCode: 'private stack trace' }, { indexedContentHash: hash },
      { indexVersion: 0 }, { staleReason: 'facts-changed' }, { state: 'stale', ...indexed, staleReason: 'content-changed' },
      { state: 'stale', ...indexed, staleReason: 'index-version' }, { contentHash: 'not-a-hash' }, { updatedAt: 'bad' }, { updatedAt: '2026-10-11' },
      { taskId: 'task-1' }, { state: 'ready', ...indexed, indexedContentHash: 'b'.repeat(64) },
      { state: 'ready', ...indexed, indexVersion: 2 }, { state: 'ready', ...indexed, taskId: 'task-1' }, { rawError: 'path/to/book' },
    ]) expect(isSearchIndexStatus({ ...status(), ...patch }), JSON.stringify(patch)).toBe(false)
  })
})

describe('结果片段与分页边界', () => {
  it('片段是受限纯文本，定位与高亮使用 UTF-16，不切开非 BMP 字符', () => {
    expect(isSearchHit(hit())).toBe(true)
    expect(isSearchHit({ ...hit(), matchLength: 2, snippet: { text: 'a🚀b', highlight: { start: 1, end: 3 } } })).toBe(true)
    for (const patch of [{ field: 'sql' }, { matchOffset: -1 }, { matchOffset: Number.MAX_SAFE_INTEGER }, { matchLength: 0 },
      { locator: { schemaVersion: 1, format: 'txt', offset: -1 } }, { snippet: { text: 'x'.repeat(321), highlight: { start: 0, end: 2 } } },
      { locator: Object.create(hit().locator) },
      { locator: { schemaVersion: 1, format: 'epub', cfi: 'x'.repeat(4097), spineIndex: 0 } },
      { locator: { ...hit().locator, quote: { exact: 'x'.repeat(1001) } } },
      { snippet: { text: 'a🚀b', highlight: { start: 1, end: 2 } }, matchLength: 1 },
      { snippet: { text: '阅读', highlight: { start: 0, end: 3 } } }, { snippet: { text: '阅读', highlight: { start: 0, end: 1 } } },
      { snippet: { text: '阅读', highlight: { start: 0, end: 2 }, html: '<b>阅读</b>' } },
    ]) expect(isSearchHit({ ...hit(), ...patch }), JSON.stringify(patch)).toBe(false)
    expect(isSearchHit({ ...hit(), snippet: { text: '<script>阅读</script>', highlight: { start: 8, end: 10 } } })).toBe(true)
  })

  it('零结果、部分可用、完全未就绪和空书库分别可表达', () => {
    expect(isSearchPage(page())).toBe(true)
    expect(isSearchPage({ ...page(), items: [], total: 0, nextCursor: null })).toBe(true)
    expect(isSearchPage({ ...page(), items: [], total: 0, nextCursor: null, coverage: { ...page().coverage, indexedBooks: 0 } })).toBe(true)
    expect(isSearchPage({ ...page(), state: 'partial', coverage: { ...page().coverage, pendingBooks: 1 } })).toBe(true)
    expect(isSearchPage({ ...page(), state: 'unavailable', total: null, indexGeneration: null, items: [], nextCursor: null,
      coverage: { indexedBooks: 0, pendingBooks: 1, failedBooks: 0, unsupportedBooks: 0 } })).toBe(true)
    for (const patch of [{ total: 0 }, { items: [hit(), hit()] }, { nextCursor: '../path' }, { indexGeneration: null },
      { state: 'ready', coverage: { ...page().coverage, pendingBooks: 1 } }, { state: 'partial' },
      { state: 'unavailable', total: 0 }, { state: 'ready', total: null }, { rawContent: 'whole book' },
      { items: Array.from({ length: 101 }, (_, index) => ({ ...hit(), id: `hit-${index}` })) },
      { coverage: { ...page().coverage, indexedBooks: NaN } }, { coverage: { ...page().coverage, failedBooks: -1 } },
      { groups: { byBook: [{ bookId: 'book-1', count: 1 }], byField: [{ field: 'body', count: 2 }], truncatedBooks: false } },
      { groups: { byBook: [{ bookId: 'book-1', count: 2 }], byField: [{ field: 'body', count: 1 }], truncatedBooks: false } },
      { groups: { byBook: [{ bookId: 'book-1', count: 1 }, { bookId: 'book-1', count: 1 }], byField: [{ field: 'body', count: 2 }], truncatedBooks: false } },
      { groups: { byBook: [{ bookId: 'book-1', count: 2 }], byField: [{ field: 'body', count: 2 }], truncatedBooks: true } },
      { state: 'unavailable', total: null, indexGeneration: null, items: [], nextCursor: null,
        coverage: { indexedBooks: 0, pendingBooks: 1, failedBooks: 0, unsupportedBooks: 0 },
        groups: { byBook: [], byField: [], truncatedBooks: false } },
    ]) expect(isSearchPage({ ...page(), ...patch }), JSON.stringify(patch)).toBe(false)
    expect(isSearchPage({ ...page(), groups: { byBook: [{ bookId: 'book-1', count: 2 }], byField: [{ field: 'body', count: 2 }], truncatedBooks: false } })).toBe(true)
    expect(isSearchPage({ ...page(), items: [], total: 0, nextCursor: null,
      groups: { byBook: [], byField: [], truncatedBooks: false } })).toBe(true)
  })
})

describe('Main 分块契约与既有适配器分离', () => {
  it('格式与 Locator 在类型及运行时上绑定，分块长度与查询重叠一致', () => {
    expectTypeOf<SearchDocument<'txt'>['locator']>().toEqualTypeOf<TxtLocator>()
    expectTypeOf<SearchDocument<'epub'>['locator']>().toEqualTypeOf<EpubLocator>()
    expectTypeOf<SearchDocument<'pdf'>['locator']>().toEqualTypeOf<PdfLocator>()
    expect(SEARCH_CHUNK_OVERLAP).toBeGreaterThanOrEqual(MAX_SEARCH_QUERY_LENGTH)
    expect(MAX_SEARCH_PAGE_SIZE).toBeLessThanOrEqual(MAX_PAGE_SIZE)
    expect(MAX_SEARCH_SNIPPET_LENGTH).toBeLessThanOrEqual(MAX_TEXT_SNIPPET_LENGTH)
    expect(isSearchDocument(document())).toBe(true)
    expect(isSearchDocument({ ...document(), format: 'epub', locator: { schemaVersion: 1, format: 'epub', cfi: 'epubcfi(/6/2!/4/2)', spineIndex: 0 } })).toBe(true)
    expect(isSearchDocument({ ...document(), format: 'pdf', locator: { schemaVersion: 1, format: 'pdf', pageIndex: 0 } })).toBe(true)
    const text = 'a'.repeat(SEARCH_CHUNK_LENGTH + SEARCH_CHUNK_OVERLAP)
    expect(isSearchDocument({ ...document(), ownedLength: SEARCH_CHUNK_LENGTH, text })).toBe(true)
    for (const patch of [{ format: 'pdf' }, { chunkIndex: 0.5 }, { sourceOffset: -1 }, { sourceOffset: Number.MAX_SAFE_INTEGER },
      { ownedLength: 0 }, { ownedLength: 4097 }, { ownedLength: 5 }, { text: 'x'.repeat(131) },
      { text: '🚀星河', ownedLength: 1 }, { text: '\ud800', ownedLength: 1 }, { indexVersion: 2 },
      { contentHash: '../path' }, { filePath: 'content.txt' },
    ]) expect(isSearchDocument({ ...document(), ...patch }), JSON.stringify(patch)).toBe(false)
  })

  it('允许正文 NUL 但拒绝坏代理对，不能静默改变原文事实', () => {
    expect(isSearchText('a\0🚀b')).toBe(true)
    for (const value of ['\ud800', '\udc00', 'a\ud800b', '\ud800\ud800']) expect(isSearchText(value)).toBe(false)
    expect(isSearchDocument({ ...document(), text: 'a\0阅读' })).toBe(true)
  })

  it('拥有区可以紧邻非 BMP 字符，但不能截断代理对或接受损坏的重叠区', () => {
    const text = 'a\0🚀b'
    expect([1, 2, 3, 4, 5].map((ownedLength) => isSearchDocument({ ...document(), text, ownedLength })))
      .toEqual([true, true, false, true, true])
    expect(isSearchDocument({ ...document(), text: 'a\0\ud800', ownedLength: 2 })).toBe(false)
  })
})
