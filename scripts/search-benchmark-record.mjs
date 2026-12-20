import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const BENCHMARK_RECORD_RELATIVE_PATH = 'docs/benchmarks/search-benchmark.json'
const EXPECTED_THRESHOLD_MS = 300
const EXPECTED_PAGE_SIZE = 20
const EXPECTED_ROUNDS = 8
const EXPECTED_SAMPLE = Object.freeze({
  seed: 1129270855,
  bytes: 10_485_760,
  utf16Units: 6_276_450,
  sha256: '229fa1a3829836d2905234c1b3c2bf387e045f7d057bae3e269434d9730556fb',
})
const EXPECTED_QUERY_IDS = Object.freeze([
  'zh-one', 'zh-two', 'zh-long', 'en-case', 'en-substring', 'literal', 'astral', 'absent',
])
const SHA_PATTERN = /^[0-9a-f]{40}$/
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/

function isFiniteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function resolveHeadCommit(root) {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
    }).trim()
    if (SHA_PATTERN.test(sha)) return sha
  } catch { /* Fall back to CI environment variable when git is unavailable. */ }
  const envSha = process.env.GITHUB_SHA?.trim()
  if (envSha && SHA_PATTERN.test(envSha)) return envSha
  throw new Error('无法获取有效的 40 位 Git 提交 SHA')
}

export function buildBenchmarkRecord(report, meta = {}) {
  const commit = meta.commit ?? resolveHeadCommit(projectRoot)
  const recordedAt = meta.recordedAt ?? new Date().toISOString()
  if (!SHA_PATTERN.test(commit)) throw new Error('无效的 Git 提交 SHA')
  if (!ISO_DATE_PATTERN.test(recordedAt)) throw new Error('无效的 UTC ISO 记录时间')

  const queries = Array.isArray(report?.queries)
    ? report.queries.map((item) => {
      const samplesMs = Array.isArray(item.samplesMs) ? item.samplesMs.map((v) => Number(v)) : []
      const computedMax = samplesMs.length > 0 ? Math.max(...samplesMs) : Number(item.maxMs)
      const queryPassed = Boolean(item.correct) && samplesMs.length === EXPECTED_ROUNDS &&
        samplesMs.every((v) => isFiniteNonNegative(v) && v <= EXPECTED_THRESHOLD_MS) &&
        isFiniteNonNegative(item.maxMs) && item.maxMs <= EXPECTED_THRESHOLD_MS
      return {
        id: String(item.id),
        total: Number(item.total),
        correct: Boolean(item.correct),
        firstMs: Number(item.firstMs),
        p50Ms: Number(item.p50Ms),
        p95Ms: Number(item.p95Ms),
        maxMs: computedMax,
        samplesMs,
        passed: queryPassed,
      }
    })
    : []

  const overallMaxMs = queries.reduce((max, item) => Math.max(max, item.maxMs), 0)
  const allPassed = Boolean(report?.passed) &&
    report?.thresholdMs === EXPECTED_THRESHOLD_MS &&
    report?.pageSize === EXPECTED_PAGE_SIZE &&
    report?.rounds === EXPECTED_ROUNDS &&
    queries.length === EXPECTED_QUERY_IDS.length &&
    queries.every((item) => item.passed)

  const runtime = {
    electron: String(report?.runtime?.electron ?? 'unknown'),
    node: String(report?.runtime?.node ?? 'unknown'),
    chrome: String(report?.runtime?.chrome ?? 'unknown'),
    sqlite: String(report?.runtime?.sqlite ?? 'unknown'),
    platform: String(report?.runtime?.platform ?? 'unknown'),
    arch: String(report?.runtime?.arch ?? 'unknown'),
    isPackaged: Boolean(report?.runtime?.isPackaged),
    asar: Boolean(report?.runtime?.asar),
  }

  const machine = {
    osRelease: String(report?.machine?.osRelease ?? 'unknown'),
    cpu: String(report?.machine?.cpu ?? 'unknown').trim() || 'unknown',
    logicalCpus: Number(report?.machine?.logicalCpus ?? 0),
    ramBytes: Number(report?.machine?.ramBytes ?? 0),
  }

  const sample = {
    seed: Number(report?.sample?.seed),
    bytes: Number(report?.sample?.bytes),
    utf16Units: Number(report?.sample?.utf16Units),
    sha256: String(report?.sample?.sha256 ?? ''),
  }

  return {
    schemaVersion: 1,
    status: allPassed ? 'passed' : 'failed',
    passed: allPassed,
    environment: 'stable-machine',
    mode: runtime.isPackaged ? 'packaged' : 'dev',
    metric: String(report?.metric ?? 'renderer-preload-ipc-first-page'),
    thresholdMs: Number(report?.thresholdMs ?? EXPECTED_THRESHOLD_MS),
    pageSize: Number(report?.pageSize ?? EXPECTED_PAGE_SIZE),
    rounds: Number(report?.rounds ?? EXPECTED_ROUNDS),
    overallMaxMs,
    commit,
    recordedAt,
    runtime,
    machine,
    sample,
    cacheBytes: Number(report?.cacheBytes ?? 0),
    queries,
  }
}

export function createNotRunStatus(meta = {}) {
  const commit = meta.commit ?? resolveHeadCommit(projectRoot)
  const recordedAt = meta.recordedAt ?? new Date().toISOString()
  return {
    schemaVersion: 1,
    status: 'not-run',
    environment: 'ci-shared',
    passed: false,
    acceptancePassed: false,
    reason: 'shared-ci-runner',
    thresholdMs: EXPECTED_THRESHOLD_MS,
    commit,
    recordedAt,
  }
}

export function evaluateBenchmarkRecord(record, options = {}) {
  if (!record || typeof record !== 'object') {
    return { ok: false, status: 'invalid', reason: '缺少搜索基准记录对象' }
  }
  if (record.status === 'not-run') {
    return { ok: false, status: 'not-run', reason: '搜索基准在当前环境未执行（not-run），不能视为通过' }
  }
  if (record.schemaVersion !== 1) {
    return { ok: false, status: 'invalid', reason: '不支持的基准记录 schemaVersion' }
  }
  if (record.environment !== 'stable-machine') {
    return { ok: false, status: 'invalid', reason: '仅接受稳定机器（stable-machine）产出的基准记录' }
  }
  if (record.thresholdMs !== EXPECTED_THRESHOLD_MS || record.pageSize !== EXPECTED_PAGE_SIZE || record.rounds !== EXPECTED_ROUNDS) {
    return { ok: false, status: 'invalid', reason: '基准门槛、分页大小或轮次与固定契约不一致' }
  }
  if (typeof record.commit !== 'string' || !SHA_PATTERN.test(record.commit)) {
    return { ok: false, status: 'invalid', reason: '缺少有效的 40 位提交 SHA' }
  }
  if (options.requireCommit && record.commit !== options.requireCommit) {
    return { ok: false, status: 'stale', reason: '基准记录提交 SHA 与当前 HEAD 不一致' }
  }
  if (typeof record.recordedAt !== 'string' || !ISO_DATE_PATTERN.test(record.recordedAt)) {
    return { ok: false, status: 'invalid', reason: '缺少有效的 UTC 记录时间' }
  }
  if (
    record.sample?.seed !== EXPECTED_SAMPLE.seed ||
    record.sample?.bytes !== EXPECTED_SAMPLE.bytes ||
    record.sample?.utf16Units !== EXPECTED_SAMPLE.utf16Units ||
    record.sample?.sha256 !== EXPECTED_SAMPLE.sha256
  ) {
    return { ok: false, status: 'invalid', reason: '基准样本元信息或 SHA-256 与固定 10 MiB 夹具不一致' }
  }
  if (!Array.isArray(record.queries) || record.queries.length !== EXPECTED_QUERY_IDS.length) {
    return { ok: false, status: 'invalid', reason: '基准查询类别数量不完整' }
  }

  const seen = new Set()
  let overallMaxMs = 0
  for (const query of record.queries) {
    if (!query || typeof query !== 'object' || !EXPECTED_QUERY_IDS.includes(query.id) || seen.has(query.id)) {
      return { ok: false, status: 'invalid', reason: '存在未知或重复的查询类别' }
    }
    seen.add(query.id)
    if (!query.correct) {
      return { ok: false, status: 'failed', reason: `查询 ${query.id} 未通过正确性校验` }
    }
    if (!Array.isArray(query.samplesMs) || query.samplesMs.length !== EXPECTED_ROUNDS) {
      return { ok: false, status: 'invalid', reason: `查询 ${query.id} 轮次不等于 ${EXPECTED_ROUNDS}` }
    }
    for (const sampleMs of query.samplesMs) {
      if (!isFiniteNonNegative(sampleMs)) {
        return { ok: false, status: 'invalid', reason: `查询 ${query.id} 包含非法耗时` }
      }
      if (sampleMs > EXPECTED_THRESHOLD_MS) {
        return { ok: false, status: 'failed', overallMaxMs: sampleMs, reason: `查询 ${query.id} 超过 ${EXPECTED_THRESHOLD_MS} ms 门槛` }
      }
      if (sampleMs > overallMaxMs) overallMaxMs = sampleMs
    }
    if (!isFiniteNonNegative(query.maxMs) || query.maxMs > EXPECTED_THRESHOLD_MS) {
      return { ok: false, status: 'failed', overallMaxMs: query.maxMs, reason: `查询 ${query.id} 最大值超过 ${EXPECTED_THRESHOLD_MS} ms 门槛` }
    }
    if (query.maxMs > overallMaxMs) overallMaxMs = query.maxMs
    if (!query.passed) {
      return { ok: false, status: 'failed', overallMaxMs, reason: `查询 ${query.id} 标记为未通过` }
    }
  }

  if (record.status !== 'passed' || record.passed !== true || !isFiniteNonNegative(record.overallMaxMs) || record.overallMaxMs > EXPECTED_THRESHOLD_MS) {
    return { ok: false, status: 'failed', overallMaxMs, reason: '基准记录整体状态未通过 300 ms 门槛' }
  }
  return { ok: true, status: 'passed', overallMaxMs }
}

export function writeBenchmarkRecord(root, record) {
  const target = path.join(root, BENCHMARK_RECORD_RELATIVE_PATH)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  return target
}

function main() {
  const args = process.argv.slice(2)
  const check = args.includes('--check')
  const requireHead = args.includes('--require-head')
  const ciNotRun = args.includes('--ci-not-run')
  const allowed = new Set(['--check', '--require-head', '--ci-not-run'])
  if (args.length === 0 || args.some((arg) => !allowed.has(arg)) || (check && ciNotRun)) {
    throw new Error('Usage: node scripts/search-benchmark-record.mjs (--check [--require-head] | --ci-not-run)')
  }

  if (ciNotRun) {
    const status = createNotRunStatus()
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`)
    const summaryPath = process.env.GITHUB_STEP_SUMMARY?.trim()
    if (summaryPath) {
      appendFileSync(
        summaryPath,
        `\n### 搜索性能基准状态\n\n- 共享 CI 实时基准：**\`not-run\`**（共享 runner CPU 波动不计作通过，须在稳定机器独立核验）\n- 门槛：10 MiB 固定夹具 8 类 × 8 轮全部 \`<= 300 ms\`\n`,
        'utf8',
      )
    }
    return
  }

  const recordPath = path.join(projectRoot, BENCHMARK_RECORD_RELATIVE_PATH)
  if (!existsSync(recordPath)) {
    process.stderr.write(`未找到稳定机搜索基准记录：${BENCHMARK_RECORD_RELATIVE_PATH}\n`)
    process.exitCode = 1
    return
  }
  const parsed = JSON.parse(readFileSync(recordPath, 'utf8'))
  const verdict = evaluateBenchmarkRecord(parsed, requireHead ? { requireCommit: resolveHeadCommit(projectRoot) } : {})
  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`)
  if (!verdict.ok) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main()
}
