// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { SearchRepository } from '../../src/main/services/search/repository'
import { foldSearchEnglish, type SearchBookFacts } from '../../src/main/services/search/query-book'
import { chunkTxtDocument } from '../../src/main/services/search/txt-chunks'
import type { SearchDocument } from '../../src/main/services/search/contracts'
import { isSearchHit, isSearchPage, isSearchText, type SearchQueryInput } from '../../src/shared/search'

const fixtures: ReturnType<typeof createTestDatabase>[] = []
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose() })
const book: SearchBookFacts = { id: 'book-1', contentHash: 'a'.repeat(64), format: 'txt', status: 'reading', deletedAt: null, tagIds: ['tag-a', 'tag-b'] }
const other: SearchBookFacts = { ...book, id: 'book-2', contentHash: 'b'.repeat(64) }
function fixture() {
  const value = createTestDatabase(); fixtures.push(value)
  return { ...value, repository: new SearchRepository(value.connection) }
}
function documents(text: string, sourceId = 'body', field: SearchDocument['field'] = 'body', target = book, base = 0) {
  return [...chunkTxtDocument({ id: sourceId, bookId: target.id, text, locator: { schemaVersion: 1, format: 'txt', offset: base } },
    target.contentHash, { field })]
}
function query(keyword: string, extra: Partial<SearchQueryInput> = {}): SearchQueryInput {
  return { schemaVersion: 1, scope: { kind: 'book', bookId: book.id }, keyword, ...extra }
}
function oracle(text: string, keyword: string): number[] {
  const folded = /[A-Za-z]/.test(keyword) ? foldSearchEnglish(text) : text, needle = foldSearchEnglish(keyword), offsets: number[] = []
  for (let at = folded.indexOf(needle); at >= 0; at = folded.indexOf(needle, at + 1)) offsets.push(at)
  return offsets
}

describe('SEARCH-CORE-04A 原文精确查询', () => {
  it.each([[0, 20], [1, 20], [20, 20], [21, 20], [40, 20], [43, 20], [3, 1], [91_716, 20]])(
    '全局 %i 处命中、每页 %i 项可一次直达末页，再退一页和回首', (total, size) => {
      const { repository } = fixture()
      repository.replaceBook(book, documents('a'.repeat(total) + '。'))
      const input = query('A', { pageSize: size, navigation: true })
      const first = repository.queryBook(book, input), { navigation, ...original } = first
      expect(original).toEqual(repository.queryBook(book, query('a', { pageSize: size })))
      expect(first.total).toBe(total)
      expect(navigation).toMatchObject({ startIndex: 0, previousCursor: null, contentHash: book.contentHash })
      const lastStart = total === 0 ? 0 : total - 1 - (total - 1) % size
      expect(navigation!.lastCursor === null).toBe(lastStart === 0)
      const last = repository.queryBook(book, { ...input, cursor: navigation!.lastCursor })
      expect(last.navigation).toMatchObject({ startIndex: lastStart, snapshotId: navigation!.snapshotId, lastCursor: navigation!.lastCursor })
      expect(last.nextCursor).toBeNull()
      expect(last.items.map((hit) => hit.matchOffset)).toEqual(Array.from({ length: total - lastStart }, (_, i) => lastStart + i))
      const previous = repository.queryBook(book, { ...input, cursor: last.navigation!.previousCursor })
      expect(previous.navigation!.startIndex).toBe(Math.max(0, lastStart - size))
      if (lastStart > 0) expect(previous.nextCursor).toBe(navigation!.lastCursor)
      expect(repository.queryBook(book, { ...input, cursor: null })).toEqual(first)
    })

  it('快照绑定当前事实和查询，导航只接受整页起点，保留旧查询游标语义', () => {
    const { repository } = fixture()
    repository.replaceBook(book, documents('aaaaa'))
    const input = query('a', { navigation: true, pageSize: 2, filters: { includeDeleted: true } })
    const first = repository.queryBook(book, input), token = first.nextCursor!
    const payload = JSON.parse(Buffer.from(token, 'base64url').toString())
    const cursor = (offset: number) => Buffer.from(JSON.stringify({ ...payload, o: offset })).toString('base64url')
    for (const changed of [{ ...book, status: 'finished' as const }, { ...book, tagIds: [] },
      { ...book, deletedAt: '2026-11-18T00:00:00.000Z' }]) {
      const fresh = repository.queryBook(changed, input)
      expect(fresh.indexGeneration).toBe(first.indexGeneration)
      expect(fresh.navigation!.snapshotId).not.toBe(first.navigation!.snapshotId)
      expect(() => repository.queryBook(changed, { ...input, cursor: token })).toThrow('分页已过期')
    }
    // A filter-excluded page is ready even when the published body/chapters are stale.
    const excluded = { ...input, filters: { formats: ['pdf' as const] } }, empty = repository.queryBook(book, excluded)
    for (const changed of [{ ...book, chapterRevision: 'c'.repeat(64) }, { ...book, contentHash: 'd'.repeat(64) }]) {
      const fresh = repository.queryBook(changed, excluded)
      expect(fresh.indexGeneration).toBe(empty.indexGeneration)
      expect(fresh.navigation!.contentHash).toBe(changed.contentHash)
      expect(fresh.navigation!.snapshotId).not.toBe(empty.navigation!.snapshotId)
      expect(() => repository.queryBook(changed, { ...input, cursor: token })).toThrow('分页已过期')
    }
    for (const invalid of [cursor(1), cursor(3), cursor(6), 'not-a-cursor']) {
      expect(() => repository.queryBook(book, { ...input, cursor: invalid })).toThrow('分页已过期')
    }
    const { navigation: _navigation, ...legacy } = input
    expect(repository.queryBook(book, { ...legacy, cursor: cursor(1) }).items[0].matchOffset).toBe(1)
    repository.replaceBook(book, documents('aaaaa'))
    expect(() => repository.queryBook(book, { ...input, cursor: token })).toThrow('分页已过期')
    expect(repository.queryBook(book, input).navigation!.snapshotId).not.toBe(first.navigation!.snapshotId)
  })
  it('中文、ASCII 英文、标点/FTS 语法、emoji 与 NUL 后短词均与原文 oracle 一致', () => {
    const { repository } = fixture()
    const text = '前\0A a Ab AB ab abc ABC 阅读星河 阅读星河🚀🚀🚀 "OR" NEAR(a) * % _ <script>literal</script> Ä ä É é aaaa'
    repository.replaceBook(book, documents(text))
    for (const keyword of ['A', 'ab', 'ABC', '阅读', '星', '阅读星', '🚀', '🚀🚀', '🚀🚀🚀', '"OR"', 'NEAR(a)', '*', '%', '_', '<script>', 'Ä', 'ä', 'É', 'é', 'aa']) {
      const result = repository.queryBook(book, query(keyword, { pageSize: 100 }))
      const expected = oracle(text, keyword)
      expect(result.total, keyword).toBe(expected.length)
      expect(result.items.map((item) => item.matchOffset), keyword).toEqual(expected)
      expect(isSearchPage(result)).toBe(true)
      for (const item of result.items) {
        expect(isSearchHit(item)).toBe(true)
        expect(item.snippet.text.slice(item.snippet.highlight.start, item.snippet.highlight.end))
          .toBe(text.slice(item.matchOffset, item.matchOffset + keyword.length))
        expect(item.locator).toMatchObject({ format: 'txt', offset: item.matchOffset })
      }
    }
  })

  it('跨块命中仅由起始拥有区计数，重叠出现也准确，不漏 128 单位最大关键词', () => {
    const { repository } = fixture(), needle = 'Q'.repeat(128)
    const text = `${'前'.repeat(4090)}阅读星河🚀${needle}${'尾'.repeat(4090)}阅读星河🚀 aaaa`
    repository.replaceBook(book, documents(text, 'body', 'body', book, 37))
    for (const keyword of ['阅读星河🚀', '河🚀', needle.toLowerCase(), 'aa']) {
      const result = repository.queryBook(book, query(keyword, { pageSize: 100 }))
      expect(result.total).toBe(oracle(text, keyword).length)
      expect(result.items.map((item) => item.matchOffset)).toEqual(oracle(text, keyword))
      for (const item of result.items) expect(item.locator).toMatchObject({ format: 'txt', offset: 37 + item.matchOffset })
    }
  })

  it('确定性混合字符样本的 FTS 候选与短词扫描均通过独立原文核对', () => {
    const { repository } = fixture(), alphabet = [...'AaBbCxyz汉字星河🚀🧭"*%_\t\nÄäİıKkéÉ', '\0']
    let seed = 271828
    const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed }
    const characters = Array.from({ length: 7000 }, () => alphabet[random() % alphabet.length])
    const text = characters.join('')
    repository.replaceBook(book, documents(text))
    for (let index = 0; index < 80; index++) {
      const start = random() % (characters.length - 12), keyword = characters.slice(start, start + 1 + random() % 12).join('')
      if (keyword.includes('\0') || keyword.trim() === '') continue
      const expected = oracle(text, keyword), actual: number[] = []
      let cursor: string | null = null
      do {
        const page = repository.queryBook(book, query(keyword, { pageSize: 100, cursor }))
        expect(page.total, keyword).toBe(expected.length)
        actual.push(...page.items.map((item) => item.matchOffset)); cursor = page.nextCursor
      } while (cursor)
      expect(actual, keyword).toEqual(expected)
    }
  })

  it('按字段/来源/偏移稳定排序、限定单书，非正文字段保持真实原始锚点', () => {
    const { repository } = fixture()
    repository.replaceBook(book, [...documents('命中 命中', 'z-body'), ...documents('命中', 'a-body'),
      ...documents('命中', 'chapter', 'chapter', book, 77), ...documents('命中', 'title', 'title', book, 88)])
    repository.replaceBook(other, documents('命中', 'body', 'body', other))
    const result = repository.queryBook(book, query('命中'))
    expect(result.total).toBe(5)
    expect(result.items.map((item) => [item.field, item.sourceId, item.matchOffset])).toEqual([
      ['body', 'a-body', 0], ['body', 'z-body', 0], ['body', 'z-body', 3], ['chapter', 'chapter', 0], ['title', 'title', 0],
    ])
    expect(result.items[3].locator).toMatchObject({ offset: 77 })
    expect(result.items[4].locator).toMatchObject({ offset: 88 })
    expect(repository.queryBook(book, query('命中', { filters: { fields: ['chapter'] } })).total).toBe(1)
  })

  it('片段是有界纯文本、不拆代理对，高亮指向真实原文，不返回整书', () => {
    const { repository } = fixture(), text = `${'🚀'.repeat(500)}<img src=x onerror=evil()>${'🚀'.repeat(500)}`
    repository.replaceBook(book, documents(text))
    const result = repository.queryBook(book, query('<img src=x onerror=evil()>'))
    expect(result.total).toBe(1)
    const item = result.items[0]
    expect(item.snippet.text.length).toBeLessThanOrEqual(320)
    expect(isSearchText(item.snippet.text)).toBe(true)
    expect(item.snippet.text.slice(item.snippet.highlight.start, item.snippet.highlight.end)).toBe('<img src=x onerror=evil()>')
    expect(Object.isFrozen(result)).toBe(true); expect(Object.isFrozen(result.items)).toBe(true)
    expect(Object.isFrozen(item.locator)).toBe(true); expect(Object.isFrozen(item.snippet.highlight)).toBe(true)
  })

  it('EPUB/PDF 命中保留格式 Locator，不伪造 TXT 偏移', () => {
    const { repository } = fixture()
    for (const format of ['epub', 'pdf'] as const) {
      const target = { ...book, format }, locator = format === 'epub'
        ? { schemaVersion: 1 as const, format, cfi: 'epubcfi(/6/2!/4/2:0)', spineIndex: 0 }
        : { schemaVersion: 1 as const, format, pageIndex: 3 }
      const document = { ...documents('查找内容')[0], format, locator } as SearchDocument
      repository.replaceBook(target, [document])
      expect(repository.queryBook(target, query('找内')).items[0].locator).toEqual(locator)
    }
  })
})

describe('单书分页、事实过滤与状态', () => {
  it('分页数量精确、稳定无重复，英文大小写及过滤器顺序等价，不修改数据代次', () => {
    const { repository } = fixture(), text = Array.from({ length: 9 }, () => 'AbC').join(' ')
    repository.replaceBook(book, documents(text))
    const generation = repository.getGeneration(), ids: string[] = [], offsets: number[] = []
    let cursor: string | null = null
    do {
      const result = repository.queryBook(book, query(cursor ? 'ABC' : 'abc', { pageSize: 2, cursor,
        filters: { fields: cursor ? ['title', 'body'] : ['body', 'title'] } }))
      expect(result.total).toBe(9); expect(result.items.length).toBeLessThanOrEqual(2)
      expect(isSearchPage(result)).toBe(true)
      ids.push(...result.items.map((item) => item.id)); offsets.push(...result.items.map((item) => item.matchOffset))
      cursor = result.nextCursor
      if (cursor) expect(cursor.length).toBeLessThanOrEqual(512)
    } while (cursor)
    expect(offsets).toEqual(oracle(text, 'abc')); expect(new Set(ids).size).toBe(9)
    expect(repository.getGeneration()).toBe(generation)
  })

  it('游标绑定关键词/作用域/页大小/过滤/事实与索引代次，错配拒绝且旧数据仍可查', () => {
    const { repository } = fixture(); repository.replaceBook(book, documents('abc abc abc'))
    const input = query('abc', { pageSize: 1 }), cursor = repository.queryBook(book, input).nextCursor!
    for (const changed of [query('b', { pageSize: 1, cursor }), { ...input, pageSize: 2, cursor },
      { ...input, cursor, filters: { fields: ['title'] } },
      { ...input, cursor, scope: { kind: 'book' as const, bookId: other.id } },
      { ...input, cursor, scope: { kind: 'library' as const } }]) {
      expect(() => repository.queryBook(book, changed)).toThrow('分页已过期')
    }
    expect(() => repository.queryBook({ ...book, tagIds: ['tag-a'] }, { ...input, cursor })).toThrow('分页已过期')
    expect(() => repository.queryBook({ ...book, status: 'finished' }, { ...input, cursor })).toThrow('分页已过期')
    repository.replaceBook(book, documents('abc abc abc'))
    expect(() => repository.queryBook(book, { ...input, cursor })).toThrow('分页已过期')
    expect(repository.queryBook(book, input).total).toBe(3)
  })

  it('畸形/非规范/越界游标、SQL 注入输入和错误事实均安全拒绝，不泄露正文', () => {
    const { repository, connection } = fixture(); repository.replaceBook(book, documents('abc abc 私密正文'))
    const input = query('abc', { pageSize: 1 }), first = repository.queryBook(book, input)
    const payload = JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString('utf8')) as Record<string, unknown>
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
    for (const cursor of ['abc', 'A', encode({ ...payload, o: 0 }), encode({ ...payload, o: -1 }),
      encode({ ...payload, o: 2 }), encode({ ...payload, o: Number.MAX_SAFE_INTEGER }), encode({ ...payload, private: 'text' }),
      encode({ ...payload, q: 'wrong' }), encode({ ...payload, v: 2 })]) {
      expect(() => repository.queryBook(book, { ...input, cursor })).toThrow('搜索请求无效')
    }
    expect(() => repository.queryBook(book, query('abc', { pageSize: '1' as unknown as number }))).toThrow('搜索请求无效')
    expect(() => repository.queryBook({ ...book, format: 'exe' as 'txt' }, input)).toThrow('搜索请求无效')
    expect(repository.queryBook(book, query("'; DROP TABLE search_chunks;--")).total).toBe(0)
    expect(connection.database.prepare('SELECT count(*) AS n FROM search_chunks').get()?.n).toBe(1)
    expect(connection.database.isTransaction).toBe(false)
  })

  it('默认排除回收站，格式/状态/标签 AND 基于当前事实而非缓存猜测', () => {
    const { repository } = fixture(); repository.replaceBook(book, documents('命中正文'))
    const deleted = { ...book, deletedAt: '2026-10-11T00:00:00.000Z' }
    const hidden = repository.queryBook(deleted, query('命中'))
    expect(hidden).toMatchObject({ state: 'ready', total: 0, coverage: { indexedBooks: 0 } })
    expect(repository.queryBook(deleted, query('命中', { filters: { includeDeleted: true } })).total).toBe(1)
    for (const filters of [{ formats: ['pdf'] as const }, { statuses: ['finished'] as const }, { tagIds: ['tag-a', 'missing'] }]) {
      expect(repository.queryBook(book, query('命中', { filters })).total).toBe(0)
    }
    expect(repository.queryBook(book, query('命中', { filters: { tagIds: ['tag-b', 'tag-a'] } })).total).toBe(1)
  })

  it('未索引/过期是 unavailable 和 null 数量，不伪装成零结果；空已建索引才是 ready 0', () => {
    const { repository } = fixture()
    expect(repository.queryBook(book, query('命中'))).toMatchObject({ state: 'unavailable', total: null, indexGeneration: null,
      coverage: { pendingBooks: 1, indexedBooks: 0 } })
    repository.replaceBook(book, documents('命中正文'))
    expect(repository.queryBook({ ...book, contentHash: 'c'.repeat(64) }, query('命中'))).toMatchObject({ state: 'unavailable', total: null })
    repository.replaceBook(book, [])
    expect(repository.queryBook(book, query('命中'))).toMatchObject({ state: 'ready', total: 0, items: [], nextCursor: null,
      coverage: { indexedBooks: 1, pendingBooks: 0 } })
  })

  it('缓存结果定位损坏时整体失败而非返回不安全定位，回滚只读事务不破坏缓存', () => {
    const { repository, connection } = fixture(); repository.replaceBook(book, documents('命中正文'))
    connection.database.prepare('UPDATE search_chunks SET locator_json=?').run('{"format":"file","path":"private"}')
    expect(() => repository.queryBook(book, query('命中'))).toThrow('无法访问书库')
    expect(connection.database.isTransaction).toBe(false)
    expect(repository.getStatus(book).state).toBe('ready')
  })

  it('查询可在 SQLite query_only 模式运行，不为分页写入缓存或旋转代次', () => {
    const { repository, connection } = fixture(); repository.replaceBook(book, documents('abc abc abc'))
    const generation = repository.getGeneration()
    connection.database.exec('PRAGMA query_only=ON')
    const first = repository.queryBook(book, query('abc', { pageSize: 1 }))
    expect(repository.queryBook(book, query('ABC', { pageSize: 1, cursor: first.nextCursor })).items[0].matchOffset).toBe(4)
    expect(repository.getGeneration()).toBe(generation)
    expect(connection.database.isTransaction).toBe(false)
  })
})
