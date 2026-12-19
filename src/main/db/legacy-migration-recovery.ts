import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { link, lstat, open, readdir, realpath, unlink, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { matchesCanonicalPath } from '../fs/canonical-path'
import { AppError } from '../services/errors'
import {
  migrateLegacyStorage,
  type LegacyMigrationOptions,
  type LegacyMigrationResult,
} from './legacy-migration'
import { migrationChecksum } from './migrations'
import { DATABASE_MIGRATIONS } from './schema'
import { legacyMigrationSchemaVersion } from './schema-history'

const LOCK_NAME = 'congread-migration.lock'
const FINAL_NAME = 'congread.sqlite'
const RUN_ID = /^[0-9a-f]{32}$/
const COMPLETE = /^congread-migration-([0-9a-f]{32})\.marker\.complete\.json$/
const PENDING = /^congread-migration-([0-9a-f]{32})\.marker\.pending\.json$/
const MAX_CONTROL_BYTES = 16 * 1024 * 1024

export type LegacyRecoveryStatus = 'retryable' | 'busy' | 'ready' | 'recovered' | 'needs_review'

export interface LegacyRecoveryResult {
  readonly status: LegacyRecoveryStatus
  readonly databasePath: string | null
  readonly runId: string | null
}

export interface LegacyLockInfo {
  readonly runId: string | null
  readonly pid: number | null
  readonly createdAt: string | null
}

export interface LegacyRecoveryOptions {
  readonly confirmStaleLock?: (lock: Readonly<LegacyLockInfo>) => boolean | Promise<boolean>
  readonly onStage?: (stage: 'afterCompleteLink') => void | Promise<void>
}

export class LegacyRecoveryError extends AppError {
  constructor(public readonly reason: 'BUSY' | 'NEEDS_REVIEW' | 'FAILED') {
    super('STORAGE_FAILED', reason === 'BUSY'
      ? '旧版书库迁移仍在进行中，请稍后重试。'
      : '迁移产物需要安全复核，旧数据未被修改。')
    this.name = 'LegacyRecoveryError'
  }
}

interface StableFile {
  readonly path: string
  readonly bytes: Buffer
  readonly dev: number
  readonly ino: number
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
}

interface Marker {
  readonly runId: string
  readonly sourceSnapshot: {
    readonly fileName: string
    readonly sha256: string
    readonly byteLength: number
    readonly dev: string
    readonly ino: string
  }
  readonly database: {
    readonly fileName: string
    readonly preparedFileName: string
    readonly sha256: string
    readonly byteLength: number
    readonly dev: string
    readonly ino: string
    readonly schemaVersion: number
    readonly migrationSetHash: string
  }
  readonly sourceManifestHash: string
  readonly completedAt: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && actual.every((key) => keys.includes(key))
}

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function sha256File(filename: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filename)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

function samePath(left: string, right: string): boolean {
  const a = path.normalize(left)
  const b = path.normalize(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

async function rootPath(userDataPath: string): Promise<string> {
  try {
    const resolved = path.resolve(userDataPath)
    const stats = await lstat(resolved)
    const canonical = await realpath(resolved)
    if (!stats.isDirectory() || stats.isSymbolicLink() || !await matchesCanonicalPath(resolved, canonical)) throw new Error()
    return canonical
  } catch {
    throw new LegacyRecoveryError('FAILED')
  }
}

async function readBounded(handle: FileHandle, maximum: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  let position = 0
  while (true) {
    const capacity = Math.min(64 * 1024, maximum - total + 1)
    const chunk = Buffer.allocUnsafe(capacity)
    const { bytesRead } = await handle.read(chunk, 0, capacity, position)
    if (bytesRead === 0) break
    total += bytesRead
    if (total > maximum) throw new LegacyRecoveryError('NEEDS_REVIEW')
    chunks.push(chunk.subarray(0, bytesRead))
    position += bytesRead
  }
  return Buffer.concat(chunks, total)
}

async function stableFile(filename: string, optional = false, readContents = true): Promise<StableFile | null> {
  let handle: FileHandle | null = null
  try {
    const before = await lstat(filename)
    if (
      !before.isFile() || before.isSymbolicLink() ||
      (readContents && before.size > MAX_CONTROL_BYTES)
    ) throw new Error()
    const canonicalBefore = await realpath(filename)
    if (!await matchesCanonicalPath(filename, canonicalBefore)) throw new Error()
    handle = await open(canonicalBefore, 'r')
    const opened = await handle.stat()
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) throw new Error()
    const bytes = readContents ? await readBounded(handle, MAX_CONTROL_BYTES) : Buffer.alloc(0)
    const finalHandle = await handle.stat()
    const after = await lstat(filename)
    const canonicalAfter = await realpath(filename)
    if (
      !samePath(canonicalBefore, canonicalAfter) ||
      before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      opened.dev !== finalHandle.dev || opened.ino !== finalHandle.ino ||
      opened.size !== finalHandle.size || opened.mtimeMs !== before.mtimeMs ||
      opened.ctimeMs !== before.ctimeMs || finalHandle.mtimeMs !== opened.mtimeMs ||
      finalHandle.ctimeMs !== opened.ctimeMs || before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      (readContents && bytes.byteLength !== after.size)
    ) throw new Error()
    return {
      path: filename,
      bytes,
      dev: after.dev,
      ino: after.ino,
      size: after.size,
      mtimeMs: after.mtimeMs,
      ctimeMs: after.ctimeMs,
    }
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new LegacyRecoveryError('NEEDS_REVIEW')
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

async function stableDatabase(filename: string, optional = false): Promise<StableFile | null> {
  return stableFile(filename, optional, false)
}

async function stableDatabaseHash(file: StableFile): Promise<string> {
  let handle: FileHandle | null = null
  try {
    const before = await lstat(file.path)
    const canonicalBefore = await realpath(file.path)
    if (
      before.isSymbolicLink() || !before.isFile() || !await matchesCanonicalPath(file.path, canonicalBefore) ||
      before.dev !== file.dev || before.ino !== file.ino || before.size !== file.size ||
      before.mtimeMs !== file.mtimeMs || before.ctimeMs !== file.ctimeMs
    ) throw new LegacyRecoveryError('NEEDS_REVIEW')
    handle = await open(canonicalBefore, 'r')
    const opened = await handle.stat()
    if (opened.dev !== file.dev || opened.ino !== file.ino || opened.size !== before.size) {
      throw new LegacyRecoveryError('NEEDS_REVIEW')
    }
    const hash = createHash('sha256')
    const chunk = Buffer.allocUnsafe(64 * 1024)
    let position = 0
    while (true) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, position)
      if (bytesRead === 0) break
      hash.update(chunk.subarray(0, bytesRead))
      position += bytesRead
    }
    const finalHandle = await handle.stat()
    const after = await lstat(file.path)
    const canonicalAfter = await realpath(file.path)
    if (
      !samePath(canonicalBefore, canonicalAfter) ||
      finalHandle.dev !== opened.dev || finalHandle.ino !== opened.ino ||
      finalHandle.size !== opened.size || finalHandle.mtimeMs !== opened.mtimeMs ||
      finalHandle.ctimeMs !== opened.ctimeMs || after.dev !== opened.dev ||
      after.ino !== opened.ino || after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs
    ) throw new LegacyRecoveryError('NEEDS_REVIEW')
    return hash.digest('hex')
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return
  const handle = await open(directory, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

function processDefinitelyExited(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
  } catch {
    throw new LegacyRecoveryError('NEEDS_REVIEW')
  }
}

function parseLock(file: StableFile): LegacyLockInfo {
  try {
    const value = parseJson(file.bytes)
    if (
      !isRecord(value) ||
      !exactKeys(value, ['lockVersion', 'runId', 'pid', 'createdAt']) ||
      value.lockVersion !== 1 ||
      typeof value.runId !== 'string' || !RUN_ID.test(value.runId) ||
      typeof value.pid !== 'number' || !Number.isSafeInteger(value.pid) || value.pid <= 0 ||
      typeof value.createdAt !== 'string'
    ) return { runId: null, pid: null, createdAt: null }
    return { runId: value.runId, pid: value.pid, createdAt: value.createdAt }
  } catch {
    return { runId: null, pid: null, createdAt: null }
  }
}

function parseMarker(file: StableFile, expectedRunId: string): Marker {
  const value = parseJson(file.bytes)
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'markerVersion', 'status', 'runId', 'completedAt', 'sourceSnapshot',
      'database', 'sourceManifestHash', 'legacyBooksMustBeRetained',
    ]) ||
    value.markerVersion !== 1 || value.status !== 'complete' ||
    value.runId !== expectedRunId || value.legacyBooksMustBeRetained !== true ||
    typeof value.completedAt !== 'string' || typeof value.sourceManifestHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.sourceManifestHash) ||
    !isRecord(value.sourceSnapshot) || !isRecord(value.database)
  ) throw new LegacyRecoveryError('NEEDS_REVIEW')
  const snapshot = value.sourceSnapshot
  const database = value.database
  const originVersion = legacyMigrationSchemaVersion(database.migrationSetHash)
  if (
    !exactKeys(snapshot, ['fileName', 'sha256', 'byteLength', 'dev', 'ino']) ||
    !exactKeys(database, [
      'fileName', 'preparedFileName', 'sha256', 'byteLength', 'dev', 'ino',
      'schemaVersion', 'migrationSetHash',
    ]) ||
    snapshot.fileName !== 'congread-migration-' + expectedRunId + '.snapshot.json' ||
    database.fileName !== FINAL_NAME ||
    database.preparedFileName !== 'congread-migration-' + expectedRunId + '.temp.sqlite' ||
    typeof snapshot.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(snapshot.sha256) ||
    typeof database.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(database.sha256) ||
    typeof database.migrationSetHash !== 'string' || !/^[0-9a-f]{64}$/.test(database.migrationSetHash) ||
    typeof snapshot.byteLength !== 'number' || !Number.isSafeInteger(snapshot.byteLength) ||
    typeof database.byteLength !== 'number' || !Number.isSafeInteger(database.byteLength) ||
    typeof snapshot.dev !== 'string' || typeof snapshot.ino !== 'string' ||
    typeof database.dev !== 'string' || typeof database.ino !== 'string' ||
    originVersion === null || database.schemaVersion !== originVersion
  ) throw new LegacyRecoveryError('NEEDS_REVIEW')
  return value as unknown as Marker
}

function validateSnapshot(bytes: Buffer, runId: string, manifestHash: string): void {
  const value = parseJson(bytes)
  if (
    !isRecord(value) ||
    !exactKeys(value, ['snapshotVersion', 'runId', 'createdAt', 'sources', 'manifest']) ||
    value.snapshotVersion !== 1 || value.runId !== runId ||
    typeof value.createdAt !== 'string' || !isRecord(value.sources) ||
    !exactKeys(value.sources, ['libraryJson', 'settingsJson']) ||
    !isRecord(value.manifest) || sha256(JSON.stringify(value.manifest)) !== manifestHash
  ) throw new LegacyRecoveryError('NEEDS_REVIEW')
  for (const source of [value.sources.libraryJson, value.sources.settingsJson]) {
    if (
      !isRecord(source) ||
      !exactKeys(source, ['present', 'byteLength', 'sha256', 'base64']) ||
      typeof source.present !== 'boolean' ||
      typeof source.byteLength !== 'number' || !Number.isSafeInteger(source.byteLength)
    ) throw new LegacyRecoveryError('NEEDS_REVIEW')
    if (!source.present) {
      if (source.byteLength !== 0 || source.sha256 !== null || source.base64 !== null) {
        throw new LegacyRecoveryError('NEEDS_REVIEW')
      }
      continue
    }
    if (
      typeof source.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(source.sha256) ||
      typeof source.base64 !== 'string'
    ) throw new LegacyRecoveryError('NEEDS_REVIEW')
    const raw = Buffer.from(source.base64, 'base64')
    if (
      raw.byteLength !== source.byteLength ||
      raw.toString('base64') !== source.base64 ||
      sha256(raw) !== source.sha256
    ) throw new LegacyRecoveryError('NEEDS_REVIEW')
  }
}

async function validatePublished(
  root: string,
  finalFile: StableFile,
  markerFile: StableFile,
  runId: string,
  preparedOnly: boolean,
): Promise<Marker> {
  const marker = parseMarker(markerFile, runId)
  const snapshot = await stableFile(path.join(root, marker.sourceSnapshot.fileName))
  if (
    snapshot === null ||
    snapshot.size !== marker.sourceSnapshot.byteLength ||
    String(snapshot.dev) !== marker.sourceSnapshot.dev ||
    String(snapshot.ino) !== marker.sourceSnapshot.ino ||
    sha256(snapshot.bytes) !== marker.sourceSnapshot.sha256 ||
    String(finalFile.dev) !== marker.database.dev ||
    String(finalFile.ino) !== marker.database.ino
  ) throw new LegacyRecoveryError('NEEDS_REVIEW')
  if (preparedOnly) {
    if (
      finalFile.size !== marker.database.byteLength ||
      await stableDatabaseHash(finalFile) !== marker.database.sha256
    ) throw new LegacyRecoveryError('NEEDS_REVIEW')
    for (const suffix of ['-journal', '-wal', '-shm']) {
      if (await stableDatabase(finalFile.path + suffix, true) !== null) {
        throw new LegacyRecoveryError('NEEDS_REVIEW')
      }
    }
  }
  validateSnapshot(snapshot.bytes, runId, marker.sourceManifestHash)

  let database: DatabaseSync | null = null
  try {
    database = new DatabaseSync(finalFile.path, {
      readOnly: true,
      allowExtension: false,
      enableDoubleQuotedStringLiterals: false,
    })
    const migrations = database.prepare(
      'SELECT version, name, checksum FROM schema_migrations ORDER BY version',
    ).all()
    // Published databases may have applied known later migrations. A pending
    // publication still has to be the exact prepared origin, including its hash.
    if (
      migrations.length < marker.database.schemaVersion ||
      migrations.length > DATABASE_MIGRATIONS.length ||
      (preparedOnly && migrations.length !== marker.database.schemaVersion)
    ) throw new LegacyRecoveryError('NEEDS_REVIEW')
    const expected = DATABASE_MIGRATIONS.slice(0, migrations.length).map((migration) => ({
      version: migration.version,
      name: migration.name,
      checksum: migrationChecksum(migration),
    }))
    const completion = database.prepare(
      'SELECT run_id AS runId, source_snapshot_hash AS sourceSnapshotHash, ' +
      'source_manifest_hash AS sourceManifestHash, migration_set_hash AS migrationSetHash, ' +
      'completed_at AS completedAt FROM legacy_migration_completion WHERE id = 1',
    ).get()
    if (
      JSON.stringify(migrations) !== JSON.stringify(expected) ||
      JSON.stringify(completion) !== JSON.stringify({
        runId,
        sourceSnapshotHash: marker.sourceSnapshot.sha256,
        sourceManifestHash: marker.sourceManifestHash,
        migrationSetHash: marker.database.migrationSetHash,
        completedAt: marker.completedAt,
      }) ||
      database.prepare('PRAGMA foreign_key_check').all().length !== 0 ||
      (database.prepare('PRAGMA integrity_check').get() as { integrity_check?: unknown } | undefined)?.integrity_check !== 'ok'
    ) throw new LegacyRecoveryError('NEEDS_REVIEW')
  } catch (error) {
    if (error instanceof LegacyRecoveryError) throw error
    throw new LegacyRecoveryError('NEEDS_REVIEW')
  } finally {
    database?.close()
  }
  const afterValidation = await lstat(finalFile.path)
  if (afterValidation.dev !== finalFile.dev || afterValidation.ino !== finalFile.ino) {
    throw new LegacyRecoveryError('NEEDS_REVIEW')
  }
  // The prepared DELETE-journal hash is exact before publication. A later normal
  // WAL open may legitimately rewrite SQLite's header, so identity + logical
  // checks above become authoritative after that point.
  return marker
}

async function removeStable(file: StableFile, expectedBytes?: Buffer): Promise<boolean> {
  try {
    const current = await stableFile(file.path)
    if (
      current === null || current.dev !== file.dev || current.ino !== file.ino ||
      (expectedBytes !== undefined && !current.bytes.equals(expectedBytes))
    ) return false
    await unlink(file.path)
    return true
  } catch {
    return false
  }
}

async function removeStableDatabase(file: StableFile, expectedHash: string): Promise<boolean> {
  try {
    const current = await stableDatabase(file.path)
    if (
      current === null || current.dev !== file.dev || current.ino !== file.ino ||
      current.size !== file.size || await stableDatabaseHash(current) !== expectedHash
    ) return false
    await unlink(file.path)
    return true
  } catch {
    return false
  }
}

async function cleanupBoundArtifacts(root: string, marker: Marker, markerFile: StableFile): Promise<void> {
  const tempPath = path.join(root, marker.database.preparedFileName)
  const temp = await stableDatabase(tempPath, true)
  if (temp !== null) {
    if (
      temp.size !== marker.database.byteLength ||
      String(temp.dev) !== marker.database.dev ||
      String(temp.ino) !== marker.database.ino ||
      await stableDatabaseHash(temp) !== marker.database.sha256 ||
      !(await removeStableDatabase(temp, marker.database.sha256))
    ) throw new LegacyRecoveryError('NEEDS_REVIEW')
  }

  const pendingPath = path.join(root, 'congread-migration-' + marker.runId + '.marker.pending.json')
  const pending = await stableFile(pendingPath, true)
  if (pending !== null) {
    if (
      pending.dev !== markerFile.dev || pending.ino !== markerFile.ino ||
      !pending.bytes.equals(markerFile.bytes) ||
      !(await removeStable(pending, markerFile.bytes))
    ) throw new LegacyRecoveryError('NEEDS_REVIEW')
  }
}

export async function recoverLegacyMigration(
  userDataPath: string,
  options: LegacyRecoveryOptions = {},
): Promise<Readonly<LegacyRecoveryResult>> {
  const root = await rootPath(userDataPath)
  const lock = await stableFile(path.join(root, LOCK_NAME), true)
  const finalFile = await stableDatabase(path.join(root, FINAL_NAME), true)
  const entries = await readdir(root)
  const completeEntries = entries.map((name) => ({ name, match: COMPLETE.exec(name) })).filter(
    (entry): entry is { name: string; match: RegExpExecArray } => entry.match !== null,
  )
  const pendingEntries = entries.map((name) => ({ name, match: PENDING.exec(name) })).filter(
    (entry): entry is { name: string; match: RegExpExecArray } => entry.match !== null,
  )

  if (finalFile === null && completeEntries.length > 0) {
    return Object.freeze({ status: 'needs_review', databasePath: null, runId: completeEntries[0].match[1] })
  }

  let recoveredLockRunId: string | null = null
  if (lock !== null) {
    const lockInfo = parseLock(lock)
    const completeLockInfo = lockInfo.runId !== null && lockInfo.pid !== null && lockInfo.createdAt !== null
    const exited = completeLockInfo && processDefinitelyExited(lockInfo.pid as number)
    const confirmed = completeLockInfo
      && exited
      ? await options.confirmStaleLock?.(Object.freeze(lockInfo))
      : false
    if (confirmed !== true || !(await removeStable(lock, lock.bytes))) {
      return Object.freeze({
        status: 'busy',
        databasePath: finalFile?.path ?? null,
        runId: lockInfo.runId,
      })
    }
    recoveredLockRunId = lockInfo.runId
  }

  if (finalFile === null) {
    return Object.freeze({ status: 'retryable', databasePath: null, runId: recoveredLockRunId })
  }

  if (completeEntries.length > 1 || (completeEntries.length === 0 && pendingEntries.length !== 1)) {
    return Object.freeze({ status: 'needs_review', databasePath: finalFile.path, runId: null })
  }

  const selected = completeEntries[0] ?? pendingEntries[0]
  const selectedRunId = selected.match[1]
  let markerFile: StableFile
  try {
    const candidate = await stableFile(path.join(root, selected.name))
    if (candidate === null) throw new LegacyRecoveryError('NEEDS_REVIEW')
    markerFile = candidate
  } catch {
    return Object.freeze({ status: 'needs_review', databasePath: finalFile.path, runId: selectedRunId })
  }
  let marker: Marker
  try {
    marker = await validatePublished(root, finalFile, markerFile, selectedRunId, completeEntries.length === 0)
  } catch {
    return Object.freeze({ status: 'needs_review', databasePath: finalFile.path, runId: selectedRunId })
  }

  let recovered = false
  if (completeEntries.length === 0) {
    const completePath = path.join(root, 'congread-migration-' + selectedRunId + '.marker.complete.json')
    try {
      await link(markerFile.path, completePath)
      await syncDirectory(root)
      await options.onStage?.('afterCompleteLink')
      const complete = await stableFile(completePath)
      if (
        complete === null || complete.dev !== markerFile.dev || complete.ino !== markerFile.ino ||
        !complete.bytes.equals(markerFile.bytes)
      ) return Object.freeze({ status: 'needs_review', databasePath: finalFile.path, runId: selectedRunId })
      recovered = true
      await cleanupBoundArtifacts(root, marker, complete)
      await syncDirectory(root)
    } catch {
      const linked = await stableFile(completePath, true).catch(() => null)
      if (
        linked !== null && linked.dev === markerFile.dev && linked.ino === markerFile.ino &&
        linked.bytes.equals(markerFile.bytes)
      ) await removeStable(linked, markerFile.bytes)
      await syncDirectory(root).catch(() => undefined)
      return Object.freeze({ status: 'needs_review', databasePath: finalFile.path, runId: selectedRunId })
    }
  } else {
    try {
      await cleanupBoundArtifacts(root, marker, markerFile)
      await syncDirectory(root)
    } catch {
      return Object.freeze({ status: 'needs_review', databasePath: finalFile.path, runId: selectedRunId })
    }
  }
  return Object.freeze({
    status: recovered ? 'recovered' : 'ready',
    databasePath: finalFile.path,
    runId: selectedRunId,
  })
}

export async function retryLegacyMigration(
  userDataPath: string,
  migrationOptions: LegacyMigrationOptions = {},
  recoveryOptions: LegacyRecoveryOptions = {},
): Promise<LegacyMigrationResult | Readonly<LegacyRecoveryResult>> {
  const recovered = await recoverLegacyMigration(userDataPath, recoveryOptions)
  if (recovered.status !== 'retryable') return recovered
  return migrateLegacyStorage(userDataPath, migrationOptions)
}
