import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DatabaseConnection } from '../../db/connection'
import { migrateDatabase, type SchemaMigration } from '../../db/migrations'
import { AppError } from '../errors'

const SNAPSHOT_NAME = /^congread-update-[0-9a-f-]{36}\.sqlite$/

export class UpdateHealthError extends AppError {
  constructor() {
    super('STORAGE_FAILED', '更新后的书库健康检查失败，已保留当前版本。')
  }
}

export type UpdateStartupFailure = 'MIGRATION_FAILED' | 'HEALTH_CHECK_FAILED'
export type UpdateStartupSettlement = 'skipped' | 'migrated' | 'unchanged'

export async function writeUpdatePending(root: string, snapshotPath: string): Promise<void> {
  const snapshot = path.basename(snapshotPath)
  if (!SNAPSHOT_NAME.test(snapshot) || path.dirname(path.resolve(snapshotPath)) !== path.resolve(root, 'update-snapshots')) {
    throw new AppError('STORAGE_FAILED', '更新前的书库快照无法读取，已保留当前版本。')
  }
  await writeFile(path.join(root, 'update-pending.json'), JSON.stringify({ snapshot }), 'utf8')
}

/** Apply a reversible migration and health check. Failure leaves the database unchanged. */
export async function settleUpdateStartup(
  connection: DatabaseConnection,
  root: string,
  migrations: readonly SchemaMigration[],
  healthCheck: (database: DatabaseSync) => void = assertUpdateHealthy,
): Promise<UpdateStartupSettlement> {
  const snapshot = await readPendingSnapshot(root)
  if (!snapshot) return 'skipped'
  const snapshotPath = path.join(root, 'update-snapshots', snapshot)
  if (!await readableSnapshot(snapshotPath)) {
    await writeRecovery(root, snapshot, 'HEALTH_CHECK_FAILED')
    return 'unchanged'
  }
  try {
    migrateDatabase(connection, migrations, healthCheck)
    await rm(path.join(root, 'update-pending.json'), { force: true })
    return 'migrated'
  } catch (error) {
    await writeRecovery(root, snapshot, error instanceof UpdateHealthError ? 'HEALTH_CHECK_FAILED' : 'MIGRATION_FAILED')
    return 'unchanged'
  }
}

function assertUpdateHealthy(database: DatabaseSync): void {
  const check = database.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined
  if (check?.quick_check !== 'ok') throw new UpdateHealthError()
}

async function readableSnapshot(snapshotPath: string): Promise<boolean> {
  try {
    const snapshot = new DatabaseSync(snapshotPath, { readOnly: true, allowExtension: false, defensive: true })
    try {
      const check = snapshot.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined
      return check?.quick_check === 'ok'
    } finally {
      snapshot.close()
    }
  } catch {
    return false
  }
}

async function readPendingSnapshot(root: string): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readFile(path.join(root, 'update-pending.json'), 'utf8')) as { snapshot?: unknown }
    return typeof parsed.snapshot === 'string' && SNAPSHOT_NAME.test(parsed.snapshot) ? parsed.snapshot : null
  } catch {
    return null
  }
}

async function writeRecovery(root: string, snapshot: string, error: UpdateStartupFailure): Promise<void> {
  await writeFile(path.join(root, 'update-recovery.json'), JSON.stringify({ error, snapshot }), 'utf8')
}
