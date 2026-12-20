// @vitest-environment node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BENCHMARK_RECORD_RELATIVE_PATH,
  buildBenchmarkRecord,
  createNotRunStatus,
  evaluateBenchmarkRecord,
} from '../../scripts/search-benchmark-record.mjs'
import { SEARCH_BENCHMARK_CASES, summarizeBenchmark, type BenchmarkMeasurement } from '../performance/search-benchmark'

const SAMPLE = Object.freeze({
  seed: 1129270855,
  bytes: 10_485_760,
  utf16Units: 6_276_450,
  sha256: '229fa1a3829836d2905234c1b3c2bf387e045f7d057bae3e269434d9730556fb',
})

const RUNTIME = Object.freeze({
  electron: '44.1.1',
  node: '24.19.0',
  chrome: '152.0.7977.65',
  sqlite: '3.53.3',
  platform: 'win32',
  arch: 'x64',
  isPackaged: false,
  asar: false,
})

const MACHINE = Object.freeze({
  osRelease: '10.0.26300',
  cpu: 'AMD Ryzen 9 7845HX',
  logicalCpus: 24,
  ramBytes: 33_518_604_288,
})

const COMMIT = '3e321997987694f255ac597298b9ee07d466a1fe'
const RECORDED_AT = '2026-12-20T06:20:00.000Z'

function makeReport(override?: Partial<BenchmarkMeasurement>) {
  const rows: BenchmarkMeasurement[] = SEARCH_BENCHMARK_CASES.map(([id], index) => ({
    id,
    total: id === 'absent' ? 0 : 11268,
    correct: true,
    samplesMs: Array(8).fill(150),
    ...(index === 0 ? override : {}),
  }))
  const summary = summarizeBenchmark(rows)
  return {
    ...summary,
    runtime: { ...RUNTIME },
    machine: { ...MACHINE },
    sample: { ...SAMPLE },
    cacheBytes: 45_371_392,
  }
}

describe('稳定机搜索基准记录与 300 ms 验收门禁', () => {
  it('构造稳定机记录时采用严格白名单字段、计算 overallMaxMs 并剔除私有属性', () => {
    const raw = {
      ...makeReport({ samplesMs: [180.5, 150, 150, 150, 150, 150, 150, 150] }),
      userPath: 'C:\\Users\\secret\\books',
      body: 'private-book-body',
    }
    const record = buildBenchmarkRecord(raw, { commit: COMMIT, recordedAt: RECORDED_AT })
    expect(BENCHMARK_RECORD_RELATIVE_PATH).toBe('docs/benchmarks/search-benchmark.json')
    expect(record.status).toBe('passed')
    expect(record.environment).toBe('stable-machine')
    expect(record.mode).toBe('dev')
    expect(record.thresholdMs).toBe(300)
    expect(record.overallMaxMs).toBe(180.5)
    expect(record.commit).toBe(COMMIT)
    expect(record.recordedAt).toBe(RECORDED_AT)
    const serialized = JSON.stringify(record)
    expect(serialized).not.toMatch(/secret|private-book-body|userPath/)
    expect(evaluateBenchmarkRecord(record)).toMatchObject({ ok: true, status: 'passed', overallMaxMs: 180.5 })
  })

  it('明确区分共享 CI 的 not-run 与稳定机 passed，且 not-run 不能通过验收', () => {
    const notRun = createNotRunStatus({ commit: COMMIT, recordedAt: RECORDED_AT })
    expect(notRun).toMatchObject({
      schemaVersion: 1,
      status: 'not-run',
      environment: 'ci-shared',
      passed: false,
      acceptancePassed: false,
      reason: 'shared-ci-runner',
      thresholdMs: 300,
    })
    const verdict = evaluateBenchmarkRecord(notRun)
    expect(verdict.ok).toBe(false)
    expect(verdict.status).toBe('not-run')
  })

  it('超过 300 ms、存在错误结果或篡改状态/门槛/样本 SHA 时一律阻止验收', () => {
    const slow = buildBenchmarkRecord(makeReport({ samplesMs: [300.01, 120, 120, 120, 120, 120, 120, 120] }), {
      commit: COMMIT,
      recordedAt: RECORDED_AT,
    })
    expect(slow.status).toBe('failed')
    expect(slow.passed).toBe(false)
    expect(evaluateBenchmarkRecord(slow).ok).toBe(false)

    // Tampered passed flag while a sample still exceeds 300 ms.
    expect(evaluateBenchmarkRecord({ ...slow, status: 'passed', passed: true }).ok).toBe(false)

    const valid = buildBenchmarkRecord(makeReport(), { commit: COMMIT, recordedAt: RECORDED_AT })
    expect(evaluateBenchmarkRecord({ ...valid, thresholdMs: 350 }).ok).toBe(false)
    expect(evaluateBenchmarkRecord({ ...valid, environment: 'ci-shared' }).ok).toBe(false)
    expect(evaluateBenchmarkRecord({ ...valid, commit: 'not-a-sha' }).ok).toBe(false)
    expect(evaluateBenchmarkRecord({ ...valid, sample: { ...SAMPLE, sha256: '0'.repeat(64) } }).ok).toBe(false)
    expect(evaluateBenchmarkRecord({
      ...valid,
      queries: valid.queries.map((q, index) => index === 0 ? { ...q, correct: false } : q),
    }).ok).toBe(false)
  })

  it('CI 工作流明确声明共享 runner 为 not-run，并校验已落盘的稳定机基准记录', () => {
    const workflow = readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8')
    expect(workflow).toContain('--ci-not-run')
    expect(workflow).toContain('npm run test:search-benchmark:check')
    expect(workflow).not.toMatch(/npm run test:search-benchmark(\s|$)/)
  })
})
