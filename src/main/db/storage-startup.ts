import { createHash } from 'node:crypto'
import { lstat, mkdir, open, realpath, unlink, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { matchesCanonicalPath, samePath as sameCanonicalPath } from '../fs/canonical-path'
import { DatabaseConnection } from './connection'
import {
  retryLegacyMigration,
  type LegacyRecoveryOptions,
} from './legacy-migration-recovery'
import type { LegacyMigrationOptions } from './legacy-migration'
import { createSqliteRepositoryContext, type SqliteRepositoryContext } from './repositories'
import { legacyMigrationSchemaVersion } from './schema-history'
import { AppError } from '../services/errors'
import { prepareReadableUpdateSnapshot } from '../services/updates/install-snapshot'
import { settleUpdateStartup, writeUpdatePending } from '../services/updates/startup'
import type { UpdateSettings } from '../../shared/updates'
import { DATABASE_MIGRATIONS } from './schema'

const FINAL_DATABASE_NAME = 'congread.sqlite'
export const STABLE_MARKER_NAME = 'congread-migration.stable.json'
const MAX_STABLE_CONTROL_BYTES = 1024 * 1024
const HASH = /^[0-9a-f]{64}$/
const RUN_ID = /^[0-9a-f]{32}$/

type StorageLogEvent = 'storage_startup' | 'storage_stable' | 'process_error'
type StorageLogResult = 'sqlite' | 'legacy' | 'created' | 'ready' | 'failed'
type StorageLogStage =
  | 'inspect'
  | 'repository_smoke'
  | 'ipc_registration'
  | 'stable_marker'
  | 'import_recovery'
  | 'uncaught_exception'
  | 'unhandled_rejection'

export interface StorageLogRecord {
  readonly event: StorageLogEvent
  readonly result: StorageLogResult
  readonly reason?: string
  readonly stage?: StorageLogStage
  readonly runId?: string
}

export type StorageLogger = (record: Readonly<StorageLogRecord>) => void

const ALLOWED_LOG_EVENTS: ReadonlySet<string> = new Set<StorageLogEvent>(['storage_startup', 'storage_stable', 'process_error'])
const ALLOWED_LOG_RESULTS: ReadonlySet<string> = new Set<StorageLogResult>(['sqlite', 'legacy', 'created', 'ready', 'failed'])
const ALLOWED_LOG_STAGES: ReadonlySet<string> = new Set<StorageLogStage>([
  'inspect', 'repository_smoke', 'ipc_registration', 'stable_marker',
  'import_recovery', 'uncaught_exception', 'unhandled_rejection',
])
const SAFE_LOG_REASON = /^[A-Z0-9_]{1,64}$/

function sanitizeStorageLogRecord(record: Readonly<StorageLogRecord>): StorageLogRecord {
  const event: StorageLogEvent = ALLOWED_LOG_EVENTS.has(record.event) ? record.event : 'process_error'
  const result: StorageLogResult = ALLOWED_LOG_RESULTS.has(record.result) ? record.result : 'failed'
  const cleaned: {
    event: StorageLogEvent
    result: StorageLogResult
    reason?: string
    stage?: StorageLogStage
    runId?: string
  } = { event, result }
  if (record.reason !== undefined) {
    cleaned.reason = typeof record.reason === 'string' && SAFE_LOG_REASON.test(record.reason) ? record.reason : 'FAILED'
  }
  if (record.stage !== undefined && ALLOWED_LOG_STAGES.has(record.stage)) {
    cleaned.stage = record.stage
  }
  if (record.runId !== undefined && typeof record.runId === 'string' && RUN_ID.test(record.runId)) {
    cleaned.runId = record.runId
  }
  return cleaned
}

export function createStorageLogger(
  write: (line: string) => void = (line) => console.info(line),
): StorageLogger {
  return (record) => write(JSON.stringify(sanitizeStorageLogRecord(record)))
}

export interface PrepareApplicationStorageOptions {
  readonly migration?: LegacyMigrationOptions
  readonly recovery?: LegacyRecoveryOptions
  readonly now?: () => string
  readonly logger?: StorageLogger
}

interface PreparedApplicationStorageBase {
  readonly runId: string | null
  markStable(): Promise<'created' | 'ready' | 'not_applicable'>
  close(): void
}
export type PreparedApplicationStorage = PreparedApplicationStorageBase & (
  { readonly backend: 'sqlite'; readonly repositories: SqliteRepositoryContext; prepareUpdateSnapshot(signal?: AbortSignal): Promise<string>; readUpdateSettings(): Promise<UpdateSettings>; saveUpdateSettings(settings: UpdateSettings): Promise<UpdateSettings> } |
  { readonly backend: 'legacy'; readonly repositories?: never }
)

interface StableFile {
  readonly path: string
  readonly bytes: Buffer
  readonly dev: number
  readonly ino: number
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
}

interface CompletionRecord {
  readonly runId: string
  readonly sourceSnapshotHash: string
  readonly sourceManifestHash: string
  readonly migrationSetHash: string
  readonly completedAt: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && actual.every((key) => keys.includes(key))
}

function samePath(left: string, right: string): boolean {
  return sameCanonicalPath(left, right)
}

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function safeReason(error: unknown): string {
  const reason = (error as { reason?: unknown })?.reason
  if (typeof reason === 'string' && /^[A-Z_]{1,64}$/.test(reason)) return reason
  const code = (error as { code?: unknown })?.code
  return typeof code === 'string' && /^[A-Z_]{1,64}$/.test(code) ? code : 'FAILED'
}

function emit(logger: StorageLogger | undefined, record: StorageLogRecord): void {
  logger?.(Object.freeze(record))
}

async function readStableFile(filename: string, maximum = MAX_STABLE_CONTROL_BYTES): Promise<StableFile> {
  let handle: FileHandle | null = null
  try {
    const before = await lstat(filename)
    const canonical = await realpath(filename)
    if (
      !before.isFile() || before.isSymbolicLink() || before.size > maximum ||
      !await matchesCanonicalPath(filename, canonical)
    ) throw new Error('unsafe file')
    handle = await open(canonical, 'r')
    const opened = await handle.stat()
    if (
      opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size ||
      opened.mtimeMs !== before.mtimeMs || opened.ctimeMs !== before.ctimeMs
    ) throw new Error('changed file')
    const chunks: Buffer[] = []
    let total = 0
    let position = 0
    while (true) {
      const capacity = Math.min(64 * 1024, maximum - total + 1)
      const chunk = Buffer.allocUnsafe(capacity)
      const { bytesRead } = await handle.read(chunk, 0, capacity, position)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > maximum) throw new Error('oversized file')
      chunks.push(chunk.subarray(0, bytesRead))
      position += bytesRead
    }
    const finalHandle = await handle.stat()
    const after = await lstat(filename)
    const canonicalAfter = await realpath(filename)
    if (
      !samePath(canonical, canonicalAfter) || after.dev !== opened.dev || after.ino !== opened.ino ||
      after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
      finalHandle.dev !== opened.dev || finalHandle.ino !== opened.ino || finalHandle.size !== opened.size ||
      finalHandle.mtimeMs !== opened.mtimeMs || finalHandle.ctimeMs !== opened.ctimeMs || total !== opened.size
    ) throw new Error('changed file')
    return {
      path: filename,
      bytes: Buffer.concat(chunks, total),
      dev: after.dev,
      ino: after.ino,
      size: after.size,
      mtimeMs: after.mtimeMs,
      ctimeMs: after.ctimeMs,
    }
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

async function inspectDatabase(filename: string): Promise<Omit<StableFile, 'bytes'>> {
  const resolved = path.resolve(filename)
  const before = await lstat(resolved)
  const canonical = await realpath(resolved)
  if (!before.isFile() || before.isSymbolicLink() || !await matchesCanonicalPath(resolved, canonical)) throw new Error('unsafe database')
  return {
    path: resolved,
    dev: before.dev,
    ino: before.ino,
    size: before.size,
    mtimeMs: before.mtimeMs,
    ctimeMs: before.ctimeMs,
  }
}

async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return
  const handle = await open(directory, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

function parseCompletion(value: unknown): CompletionRecord {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['runId', 'sourceSnapshotHash', 'sourceManifestHash', 'migrationSetHash', 'completedAt']) ||
    typeof value.runId !== 'string' || !RUN_ID.test(value.runId) ||
    typeof value.sourceSnapshotHash !== 'string' || !HASH.test(value.sourceSnapshotHash) ||
    typeof value.sourceManifestHash !== 'string' || !HASH.test(value.sourceManifestHash) ||
    typeof value.migrationSetHash !== 'string' || !HASH.test(value.migrationSetHash) ||
    typeof value.completedAt !== 'string' || !Number.isFinite(Date.parse(value.completedAt))
  ) throw new Error('invalid completion')
  return value as unknown as CompletionRecord
}

function validateCompleteMarker(
  bytes: Buffer,
  completion: CompletionRecord,
  database: Omit<StableFile, 'bytes'>,
): void {
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'markerVersion', 'status', 'runId', 'completedAt', 'sourceSnapshot',
      'database', 'sourceManifestHash', 'legacyBooksMustBeRetained',
    ]) ||
    !isRecord(value.database) || !isRecord(value.sourceSnapshot) ||
    !exactKeys(value.database, [
      'fileName', 'preparedFileName', 'sha256', 'byteLength', 'dev', 'ino',
      'schemaVersion', 'migrationSetHash',
    ]) ||
    !exactKeys(value.sourceSnapshot, ['fileName', 'sha256', 'byteLength', 'dev', 'ino'])
  ) throw new Error('invalid marker')
  if (
    value.markerVersion !== 1 || value.status !== 'complete' || value.runId !== completion.runId ||
    value.completedAt !== completion.completedAt || value.sourceManifestHash !== completion.sourceManifestHash ||
    value.legacyBooksMustBeRetained !== true ||
    value.database.fileName !== FINAL_DATABASE_NAME ||
    value.database.preparedFileName !== `congread-migration-${completion.runId}.temp.sqlite` ||
    typeof value.database.sha256 !== 'string' || !HASH.test(value.database.sha256) ||
    typeof value.database.byteLength !== 'number' || !Number.isSafeInteger(value.database.byteLength) ||
    value.database.byteLength < 0 ||
    value.database.dev !== String(database.dev) || value.database.ino !== String(database.ino) ||
    value.database.schemaVersion !== legacyMigrationSchemaVersion(completion.migrationSetHash) ||
    value.database.migrationSetHash !== completion.migrationSetHash ||
    value.sourceSnapshot.fileName !== `congread-migration-${completion.runId}.snapshot.json` ||
    value.sourceSnapshot.sha256 !== completion.sourceSnapshotHash ||
    typeof value.sourceSnapshot.byteLength !== 'number' || !Number.isSafeInteger(value.sourceSnapshot.byteLength) ||
    typeof value.sourceSnapshot.dev !== 'string' || typeof value.sourceSnapshot.ino !== 'string'
  ) throw new Error('invalid marker')
}

function validateStableMarker(
  bytes: Buffer,
  expected: {
    readonly database: Omit<StableFile, 'bytes'>
    readonly complete: StableFile
    readonly completion: CompletionRecord
  },
): void {
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
  if (
    !isRecord(value) || !exactKeys(value, ['markerVersion', 'status', 'stableAt', 'database', 'completion', 'completeMarker']) ||
    value.markerVersion !== 1 || value.status !== 'stable' ||
    typeof value.stableAt !== 'string' || !Number.isFinite(Date.parse(value.stableAt)) ||
    !isRecord(value.database) || !isRecord(value.completion) || !isRecord(value.completeMarker) ||
    !exactKeys(value.database, ['fileName', 'dev', 'ino', 'schemaVersion']) ||
    !exactKeys(value.completion, ['runId', 'sourceSnapshotHash', 'sourceManifestHash', 'migrationSetHash', 'completedAt']) ||
    !exactKeys(value.completeMarker, ['fileName', 'sha256', 'byteLength', 'dev', 'ino'])
  ) throw new Error('invalid stable marker')
  const expectedDatabase = {
    fileName: FINAL_DATABASE_NAME,
    dev: String(expected.database.dev),
    ino: String(expected.database.ino),
    schemaVersion: legacyMigrationSchemaVersion(expected.completion.migrationSetHash),
  }
  const expectedMarker = {
    fileName: `congread-migration-${expected.completion.runId}.marker.complete.json`,
    sha256: sha256(expected.complete.bytes),
    byteLength: expected.complete.size,
    dev: String(expected.complete.dev),
    ino: String(expected.complete.ino),
  }
  if (
    JSON.stringify(value.database) !== JSON.stringify(expectedDatabase) ||
    JSON.stringify(value.completion) !== JSON.stringify(expected.completion) ||
    JSON.stringify(value.completeMarker) !== JSON.stringify(expectedMarker)
  ) throw new Error('unbound stable marker')
}

async function removeOwned(filename: string, owned: StableFile, bytes: Buffer): Promise<void> {
  try {
    const current = await readStableFile(filename)
    if (current.dev === owned.dev && current.ino === owned.ino && current.bytes.equals(bytes)) await unlink(filename)
  } catch {
    // An uncertain marker is retained for review.
  }
}

async function removeOwnedIdentity(filename: string, identity: { dev: number; ino: number }): Promise<void> {
  try {
    const current = await lstat(filename)
    const canonical = await realpath(filename)
    if (
      current.isFile() && !current.isSymbolicLink() && await matchesCanonicalPath(filename, canonical) &&
      current.dev === identity.dev && current.ino === identity.ino
    ) await unlink(filename)
  } catch {
    // An uncertain marker is retained for review.
  }
}

async function persistStableMarker(
  root: string,
  connection: DatabaseConnection,
  runId: string,
  now: () => string,
): Promise<'created' | 'ready'> {
  const completion = parseCompletion(connection.run((database) => database.prepare(`SELECT
    run_id AS runId, source_snapshot_hash AS sourceSnapshotHash,
    source_manifest_hash AS sourceManifestHash, migration_set_hash AS migrationSetHash,
    completed_at AS completedAt FROM legacy_migration_completion WHERE id = 1`).get()))
  const originVersion = legacyMigrationSchemaVersion(completion.migrationSetHash)
  if (completion.runId !== runId || originVersion === null) throw new Error('completion mismatch')
  const database = await inspectDatabase(path.join(root, FINAL_DATABASE_NAME))
  const complete = await readStableFile(path.join(root, `congread-migration-${runId}.marker.complete.json`))
  validateCompleteMarker(complete.bytes, completion, database)
  const stableAt = now()
  if (!Number.isFinite(Date.parse(stableAt))) throw new Error('invalid stable time')
  const marker = Buffer.from(JSON.stringify({
    markerVersion: 1,
    status: 'stable',
    stableAt,
    database: {
      fileName: FINAL_DATABASE_NAME,
      dev: String(database.dev),
      ino: String(database.ino),
      schemaVersion: originVersion,
    },
    completion,
    completeMarker: {
      fileName: path.basename(complete.path),
      sha256: sha256(complete.bytes),
      byteLength: complete.size,
      dev: String(complete.dev),
      ino: String(complete.ino),
    },
  }), 'utf8')
  const stablePath = path.join(root, STABLE_MARKER_NAME)
  let handle: FileHandle | null = null
  let owned: StableFile | null = null
  let createdIdentity: { dev: number; ino: number } | null = null
  try {
    try {
      handle = await open(stablePath, 'wx', 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      validateStableMarker((await readStableFile(stablePath)).bytes, { database, complete, completion })
      return 'ready'
    }
    const created = await handle.stat()
    createdIdentity = { dev: created.dev, ino: created.ino }
    await handle.writeFile(marker)
    await handle.sync()
    await handle.close()
    handle = null
    owned = await readStableFile(stablePath)
    if (!owned.bytes.equals(marker)) throw new Error('stable marker mismatch')
    await syncDirectory(root)
    validateStableMarker(owned.bytes, { database, complete, completion })
    return 'created'
  } catch (error) {
    if (handle !== null) await (handle as FileHandle).close().catch(() => undefined)
    if (owned !== null) await removeOwned(stablePath, owned, marker)
    else if (createdIdentity !== null) await removeOwnedIdentity(stablePath, createdIdentity)
    await syncDirectory(root).catch(() => undefined)
    throw error
  }
}

export async function prepareApplicationStorage(
  userDataPath: string,
  options: PrepareApplicationStorageOptions = {},
): Promise<PreparedApplicationStorage> {
  const root = path.resolve(userDataPath)
  await mkdir(root, { recursive: true })
  const logger = options.logger
  let inspected: Awaited<ReturnType<typeof retryLegacyMigration>>
  try {
    inspected = await retryLegacyMigration(root, options.migration, {
      ...options.recovery,
      confirmStaleLock: async (lock) => {
        const callerConfirmed = await options.recovery?.confirmStaleLock?.(lock)
        return options.recovery?.confirmStaleLock ? callerConfirmed === true : true
      },
    })
  } catch (error) {
    emit(logger, { event: 'storage_startup', result: 'legacy', reason: safeReason(error), stage: 'inspect' })
    return legacyStorage()
  }
  if (
    !['migrated', 'ready', 'recovered'].includes(inspected.status) ||
    inspected.databasePath === null || inspected.runId === null
  ) {
    emit(logger, {
      event: 'storage_startup', result: 'legacy', reason: inspected.status.toUpperCase(), stage: 'inspect',
      ...(inspected.runId && RUN_ID.test(inspected.runId) ? { runId: inspected.runId } : {}),
    })
    return legacyStorage(inspected.runId)
  }

  const runId = inspected.runId
  let connection: DatabaseConnection | null = null
  try {
    connection = new DatabaseConnection(inspected.databasePath).open()
    const activeConnection = connection
    const settlement = await settleUpdateStartup(activeConnection, root, DATABASE_MIGRATIONS)
    const repositories = createSqliteRepositoryContext(activeConnection, undefined, { migrate: settlement === 'skipped' })
    await repositories.library.list()
    await repositories.settings.get()
    emit(logger, { event: 'storage_startup', result: 'sqlite', stage: 'repository_smoke', runId })
    let closed = false
    return Object.freeze({
      backend: 'sqlite' as const,
      repositories,
      runId,
      markStable: async () => {
        if (closed) throw new Error('storage closed')
        try {
          const result = await persistStableMarker(root, activeConnection, runId, options.now ?? (() => new Date().toISOString()))
          emit(logger, { event: 'storage_stable', result, stage: 'stable_marker', runId })
          return result
        } catch (error) {
          emit(logger, { event: 'storage_stable', result: 'failed', reason: safeReason(error), stage: 'stable_marker', runId })
          throw error
        }
      },
      readUpdateSettings: () => repositories.readUpdateSettings(),
      saveUpdateSettings: (settings: UpdateSettings) => repositories.saveUpdateSettings(settings),
      prepareUpdateSnapshot: async (signal?: AbortSignal) => {
        if (closed) throw new AppError('STORAGE_FAILED', '当前书库无法创建更新快照，已保留当前版本。')
        const snapshotPath = await prepareReadableUpdateSnapshot(activeConnection, path.join(root, 'update-snapshots'), signal)
        await writeUpdatePending(root, snapshotPath)
        return snapshotPath
      },
      close: () => {
        if (closed) return
        closed = true
        repositories.close()
      },
    })
  } catch (error) {
    try { connection?.close() } catch { /* Preserve the safe legacy fallback. */ }
    emit(logger, { event: 'storage_startup', result: 'legacy', reason: safeReason(error), stage: 'repository_smoke', runId })
    return legacyStorage(runId)
  }
}

function legacyStorage(runId: string | null = null): PreparedApplicationStorage {
  return Object.freeze({
    backend: 'legacy' as const,
    runId,
    markStable: async () => 'not_applicable' as const,
    close: () => undefined,
  })
}
