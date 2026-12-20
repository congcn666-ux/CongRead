export const BENCHMARK_RECORD_RELATIVE_PATH: string

export interface BenchmarkRecordMeta {
  readonly commit?: string
  readonly recordedAt?: string
}

export interface BenchmarkQueryRecord {
  readonly id: string
  readonly total: number
  readonly correct: boolean
  readonly firstMs: number
  readonly p50Ms: number
  readonly p95Ms: number
  readonly maxMs: number
  readonly samplesMs: readonly number[]
  readonly passed: boolean
}

export interface SearchBenchmarkRecord {
  readonly schemaVersion: 1
  readonly status: 'passed' | 'failed'
  readonly passed: boolean
  readonly environment: 'stable-machine'
  readonly mode: 'dev' | 'packaged'
  readonly metric: string
  readonly thresholdMs: number
  readonly pageSize: number
  readonly rounds: number
  readonly overallMaxMs: number
  readonly commit: string
  readonly recordedAt: string
  readonly runtime: {
    readonly electron: string
    readonly node: string
    readonly chrome: string
    readonly sqlite: string
    readonly platform: string
    readonly arch: string
    readonly isPackaged: boolean
    readonly asar: boolean
  }
  readonly machine: {
    readonly osRelease: string
    readonly cpu: string
    readonly logicalCpus: number
    readonly ramBytes: number
  }
  readonly sample: {
    readonly seed: number
    readonly bytes: number
    readonly utf16Units: number
    readonly sha256: string
  }
  readonly cacheBytes: number
  readonly queries: readonly BenchmarkQueryRecord[]
}

export interface SearchBenchmarkNotRunStatus {
  readonly schemaVersion: 1
  readonly status: 'not-run'
  readonly environment: 'ci-shared'
  readonly passed: false
  readonly acceptancePassed: false
  readonly reason: 'shared-ci-runner'
  readonly thresholdMs: number
  readonly commit: string
  readonly recordedAt: string
}

export interface BenchmarkGateVerdict {
  readonly ok: boolean
  readonly status: 'passed' | 'failed' | 'not-run' | 'invalid' | 'stale'
  readonly overallMaxMs?: number
  readonly reason?: string
}

export function buildBenchmarkRecord(report: unknown, meta?: BenchmarkRecordMeta): SearchBenchmarkRecord
export function createNotRunStatus(meta?: BenchmarkRecordMeta): SearchBenchmarkNotRunStatus
export function evaluateBenchmarkRecord(
  record: unknown,
  options?: { readonly requireCommit?: string },
): BenchmarkGateVerdict
export function writeBenchmarkRecord(root: string, record: SearchBenchmarkRecord): string
