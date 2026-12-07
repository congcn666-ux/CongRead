// @vitest-environment node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { SearchRepository } from '../../src/main/services/search/repository'
import { chunkTxtDocument } from '../../src/main/services/search/txt-chunks'
import { createBenchmarkFixture, checkBenchmarkPage, summarizeBenchmark, expectedReaderPage, readerFrameElapsed, SEARCH_BENCHMARK_CASES,
  SEARCH_BENCHMARK_BYTES, SEARCH_BENCHMARK_LIMIT_MS, SEARCH_BENCHMARK_PAGE_SIZE, SEARCH_BENCHMARK_ROUNDS,
  type BenchmarkMeasurement } from '../performance/search-benchmark'
const connections: DatabaseConnection[] = []
afterEach(() => { for (const connection of connections.splice(0)) connection.close() })
const measurements = (): BenchmarkMeasurement[] => SEARCH_BENCHMARK_CASES.map(([id]) => ({ id, total: 10, correct: true, samplesMs: Array(8).fill(100) }))
function fixture() {
  const f = createBenchmarkFixture(16_384), connection = new DatabaseConnection(':memory:').open(); connections.push(connection)
  const book = { id: '11111111-1111-4111-8111-111111111111', contentHash: f.sample.sha256, format: 'txt' as const, status: 'unread' as const, deletedAt: null, tagIds: [] }
  const repository = new SearchRepository(connection)
  repository.replaceBook(book, chunkTxtDocument({ id: 'body', bookId: book.id, text: f.text, locator: { schemaVersion: 1, format: 'txt', offset: 0 } }, book.contentHash))
  const query = (keyword: string) => repository.queryBook(book, { schemaVersion: 1, scope: { kind: 'book', bookId: book.id }, keyword, pageSize: SEARCH_BENCHMARK_PAGE_SIZE })
  return { ...f, book, query }
}
describe('正式搜索首屏基准契约', () => {
  it('固定 300 ms、10 MiB、20 条首屏、8 轮/8 类，不接受运行时降低门槛', () => {
    expect(SEARCH_BENCHMARK_LIMIT_MS).toBe(300); expect(SEARCH_BENCHMARK_BYTES).toBe(10_485_760)
    expect(SEARCH_BENCHMARK_PAGE_SIZE).toBe(20); expect(SEARCH_BENCHMARK_ROUNDS).toBe(8); expect(SEARCH_BENCHMARK_CASES).toHaveLength(8)
    const pkg = JSON.parse(readFileSync(path.resolve('package.json'), 'utf8'))
    expect(pkg.scripts['test:search-benchmark']).toBe('node scripts/search-benchmark.mjs')
    expect(pkg.scripts.verify.endsWith('&& npm run test:search-benchmark')).toBe(true)
    const script = readFileSync(path.resolve('scripts/search-benchmark.mjs'), 'utf8')
    expect(script).toContain('const fixture = createBenchmarkFixture()')
    expect(script).toContain('if (!report.passed) process.exitCode = 1')
    expect(script).toContain('runtime.isPackaged !== packaged || runtime.asar !== packaged')
  })
  it('完整样本可重复，固定 SHA/UTF-16 长度与冻结 oracle，报告不含正文', () => {
    const f = createBenchmarkFixture()
    expect(f.sample).toEqual({ seed: 1129270855, bytes: 10_485_760, utf16Units: 6_276_450, sha256: '229fa1a3829836d2905234c1b3c2bf387e045f7d057bae3e269434d9730556fb' })
    expect(Object.isFrozen(f.cases[0]!.expected.offsets)).toBe(true)
    expect(f.cases.map((value) => value.expected.total)).toEqual([91716, 11268, 11268, 11268, 11268, 11268, 11268, 0])
    expect(JSON.stringify(f.sample)).not.toContain('阅读星河')
  })
  it('真实 Repository 的总数、前 20 个位置、格式定位、高亮及缺失词均通过独立 oracle', () => {
    const f = fixture()
    for (const value of f.cases) expect(checkBenchmarkPage(f.query(value.keyword), f.book.id, value.keyword, value.expected), value.id).toBe(true)
  })
  it('Reader 首屏独立原文校验保留顺序、大小写、页内截断、代理对与无结果状态', () => {
    const text = 'abC' + 'x'.repeat(24) + '🚀' + 'x'.repeat(23) + 'AbC' + 'y'.repeat(79) + '🌙尾'
    const offset = text.indexOf('AbC')
    const page = expectedReaderPage(text, 'ABC', { total: 2, offsets: [0, offset] })
    expect(page.status).toBe('共 2 处匹配，尚未定位。显示第 1–2 项。')
    expect(page.rows[0]).toMatchObject({ number: '1.', before: '', match: 'abC' })
    expect(page.rows[1]).toEqual({ number: '2.', before: '…' + 'x'.repeat(23), match: 'AbC', after: 'y'.repeat(79) + '…' })
    expect(expectedReaderPage(text, '不存在', { total: 0, offsets: [] })).toEqual({ status: '未找到匹配内容。', rows: [] })
    const acrossChunk = 'a'.repeat(4095) + '🚀理' + '句'.repeat(82)
    expect(expectedReaderPage(acrossChunk, '理', { total: 1, offsets: [4097] }).rows[0])
      .toEqual({ number: '1.', before: '🚀', match: '理', after: '句'.repeat(80) + '…' })
  })
  it('以真实合成帧时间结束计时，拒绝缺失时间戳、错序状态和提交前帧', () => {
    const start = 1_800_000_000_000
    expect(readerFrameElapsed(start, start + 1, start + 100, (start + 110) / 1000)).toBe(110)
    for (const [enter, loading, ready, frame] of [[start, start - 1, start, start / 1000], [start, start + 1, start, start / 1000],
      [start, start + 1, start + 100, (start + 99) / 1000], [start, start, start, NaN], [0, 0, 0, 0]] as const) {
      expect(() => readerFrameElapsed(enter, loading, ready, frame)).toThrow('Invalid reader frame chronology')
    }
    const script = readFileSync(path.resolve('scripts/reader-search-benchmark.mjs'), 'utf8')
    expect(script).toContain("cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 })")
    expect(script).toContain("cdp.send('Page.screencastFrameAck', { sessionId })")
    expect(script).toContain('!event.isTrusted')
  })
  it.each(['total', 'matchOffset', 'locator', 'book', 'count', 'cursor', 'snippet', 'coverage', 'state'] as const)('拒绝快速但错误的 %s 响应', (mode) => {
    const f = fixture(), testCase = f.cases[0]!, page = structuredClone(f.query(testCase.keyword))
    const broken = mode === 'total' ? { ...page, total: page.total! + 1 } : mode === 'matchOffset' ? { ...page, items: [{ ...page.items[0]!, matchOffset: 1 }, ...page.items.slice(1)] } :
      mode === 'locator' ? { ...page, items: [{ ...page.items[0]!, locator: { schemaVersion: 1, format: 'txt', offset: 1 } }, ...page.items.slice(1)] } :
      mode === 'book' ? { ...page, items: [{ ...page.items[0]!, bookId: 'other' }, ...page.items.slice(1)] } :
      mode === 'count' ? { ...page, items: page.items.slice(1) } : mode === 'cursor' ? { ...page, nextCursor: null } :
      mode === 'snippet' ? { ...page, items: [{ ...page.items[0]!, snippet: { text: '不匹配', highlight: { start: 0, end: 1 } } }, ...page.items.slice(1)] } :
      mode === 'coverage' ? { ...page, coverage: { ...page.coverage, indexedBooks: 0 } } : { ...page, state: 'unavailable' }
    expect(checkBenchmarkPage(broken, f.book.id, testCase.keyword, testCase.expected)).toBe(false)
  })
  it('边界 300 ms 可通过，任一轮/类别超标或任何错误结果均失败，不以均值掩盖慢首屏', () => {
    const values = measurements()
    values[0] = { ...values[0]!, samplesMs: [300, 1, 1, 1, 1, 1, 1, 1] }
    expect(summarizeBenchmark(values).passed).toBe(true)
    values[0] = { ...values[0]!, samplesMs: [300.01, 1, 1, 1, 1, 1, 1, 1] }
    expect(summarizeBenchmark(values).passed).toBe(false)
    values[0] = { ...values[0]!, samplesMs: Array(8).fill(1), correct: false }
    expect(summarizeBenchmark(values).passed).toBe(false)
  })
  it('首轮、nearest-rank P50/P95/max 明确，冻结并脱离可变输入', () => {
    const values = measurements(), samplesMs = [8, 1, 7, 2, 6, 3, 5, 4]
    values[0] = { ...values[0]!, samplesMs }
    const report = summarizeBenchmark(values), first = report.queries[0]!
    expect(first).toMatchObject({ firstMs: 8, p50Ms: 4, p95Ms: 8, maxMs: 8, passed: true })
    samplesMs[0] = 999
    expect(first.samplesMs[0]).toBe(8); expect(Object.isFrozen(report.queries)).toBe(true)
  })
  it.each(['missing', 'duplicate', 'unknown', 'few-rounds', 'many-rounds', 'nan', 'negative', 'infinite', 'negative-total', 'fractional-total'] as const)(
    '不完整/无效测量 %s 不能伪造达标报告', (mode) => {
      const values = measurements()
      if (mode === 'missing') values.pop()
      else if (mode === 'duplicate') values[0] = values[1]!
      else if (mode === 'unknown') values[0] = { ...values[0]!, id: 'unknown' }
      else if (mode === 'negative-total' || mode === 'fractional-total') values[0] = { ...values[0]!, total: mode === 'negative-total' ? -1 : .5 }
      else values[0] = { ...values[0]!, samplesMs: mode === 'few-rounds' ? [1] : mode === 'many-rounds' ? Array(9).fill(1) :
        [mode === 'nan' ? NaN : mode === 'negative' ? -1 : Infinity, 1, 1, 1, 1, 1, 1, 1] }
      expect(() => summarizeBenchmark(values)).toThrow('Invalid search benchmark data')
    })
  it('报告严格枚举安全字段，不传播未知的正文、路径或搜索词属性', () => {
    const values = measurements(), secret = 'private-user-book-body'
    values[0] = { ...values[0]!, body: secret, originalPath: 'C:\\private\\file.txt', keyword: 'private-query' } as BenchmarkMeasurement
    const serialized = JSON.stringify(summarizeBenchmark(values))
    expect(serialized).not.toMatch(/private|originalPath|keyword|body/)
  })
})
