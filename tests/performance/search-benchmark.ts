import { createHash } from 'node:crypto'
import { isSearchPage, type SearchPage } from '../../src/shared/search'
import { createSpikeSample, literalOracle } from '../../src/main/services/search/fts-spike'
export { expectedReaderPage, readerFrameElapsed } from './reader-frame'

export const SEARCH_BENCHMARK_LIMIT_MS = 300
export const SEARCH_BENCHMARK_ROUNDS = 8
export const SEARCH_BENCHMARK_PAGE_SIZE = 20
export const SEARCH_BENCHMARK_BYTES = 10 * 1024 * 1024
export const SEARCH_BENCHMARK_CASES = Object.freeze([
  ['zh-one', '书'], ['zh-two', '阅读'], ['zh-long', '阅读星河'], ['en-case', 'CONGREAD'],
  ['en-substring', 'eader'], ['literal', '100%_" OR *'], ['astral', '🚀星河'], ['absent', '不存在的独特搜索词'],
] as const)
export interface BenchmarkExpectation { readonly total: number; readonly offsets: readonly number[] }
export interface BenchmarkMeasurement {
  readonly id: string; readonly total: number; readonly correct: boolean; readonly samplesMs: readonly number[]
}
function invalid(): never { throw new Error('Invalid search benchmark data') }
const fold = (text: string) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
export function createBenchmarkFixture(bytes = SEARCH_BENCHMARK_BYTES) {
  const text = createSpikeSample(bytes)
  return Object.freeze({ text, sample: Object.freeze({ seed: 0x434f4e47, bytes: Buffer.byteLength(text, 'utf8'),
    utf16Units: text.length, sha256: createHash('sha256').update(text, 'utf8').digest('hex') }),
  cases: Object.freeze(SEARCH_BENCHMARK_CASES.map(([id, keyword]) => {
    const expected = literalOracle(text, keyword)
    return Object.freeze({ id, keyword, expected: Object.freeze({ total: expected.total, offsets: Object.freeze([...expected.offsets]) }) })
  })) })
}
/** Validate correctness outside the timer; no private result text is ever added to reports. */
export function checkBenchmarkPage(value: unknown, bookId: string, keyword: string, expected: BenchmarkExpectation): value is SearchPage {
  if (!isSearchPage(value) || value.state !== 'ready' || value.total !== expected.total ||
    value.items.length !== expected.offsets.length || value.indexGeneration === null ||
    (value.nextCursor !== null) !== (expected.total > SEARCH_BENCHMARK_PAGE_SIZE) ||
    value.coverage.indexedBooks !== 1 || value.coverage.failedBooks !== 0 || value.coverage.pendingBooks !== 0 || value.coverage.unsupportedBooks !== 0) return false
  return value.items.every((item, index) => item.bookId === bookId && item.field === 'body' &&
    item.locator.format === 'txt' && item.locator.offset === expected.offsets[index] && item.matchOffset === expected.offsets[index] &&
    item.matchLength === keyword.length && fold(item.snippet.text.slice(item.snippet.highlight.start, item.snippet.highlight.end)) === fold(keyword))
}
export function summarizeBenchmark(measurements: readonly BenchmarkMeasurement[]) {
  if (measurements.length !== SEARCH_BENCHMARK_CASES.length || new Set(measurements.map((value) => value.id)).size !== measurements.length ||
    measurements.some((value) => !SEARCH_BENCHMARK_CASES.some(([id]) => id === value.id) || typeof value.correct !== 'boolean' ||
      !Number.isSafeInteger(value.total) || value.total < 0 || value.samplesMs.length !== SEARCH_BENCHMARK_ROUNDS ||
      value.samplesMs.some((ms) => !Number.isFinite(ms) || ms < 0))) invalid()
  const queries = measurements.map(({ samplesMs, id, total, correct }) => {
    const sorted = [...samplesMs].sort((a, b) => a - b)
    return Object.freeze({ id, total, correct, firstMs: samplesMs[0]!, p50Ms: sorted[Math.ceil(sorted.length * .5) - 1]!,
      p95Ms: sorted[Math.ceil(sorted.length * .95) - 1]!, maxMs: sorted.at(-1)!,
      samplesMs: Object.freeze([...samplesMs]), passed: correct && sorted.at(-1)! <= SEARCH_BENCHMARK_LIMIT_MS })
  })
  return Object.freeze({ schemaVersion: 1, metric: 'renderer-preload-ipc-first-page', thresholdMs: SEARCH_BENCHMARK_LIMIT_MS,
    pageSize: SEARCH_BENCHMARK_PAGE_SIZE, rounds: SEARCH_BENCHMARK_ROUNDS, passed: queries.every((query) => query.passed), queries: Object.freeze(queries) })
}
