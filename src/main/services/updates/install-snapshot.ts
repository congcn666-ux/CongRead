import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DatabaseConnection } from '../../db/connection'
import { createDatabaseSnapshot } from '../backup/snapshot-collector'
import { AppError } from '../errors'

/** Flush committed progress and copy a standalone database before any install. */
export async function prepareReadableUpdateSnapshot(
  connection: DatabaseConnection,
  directory: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw new AppError('CANCELLED', '更新安装已取消，当前版本保持不变。')
  const database = connection.database
  if (database.isTransaction) throw new AppError('INVALID_REQUEST', '关键事务尚未结束，已保留当前版本。')
  const checkpoint = database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy?: number | bigint } | undefined
  if (checkpoint?.busy === undefined || Number(checkpoint.busy) !== 0) {
    throw new AppError('INVALID_REQUEST', '阅读进度尚未刷新，已保留当前版本。')
  }
  await mkdir(directory, { recursive: true })
  const snapshotPath = path.join(directory, `congread-update-${randomUUID()}.sqlite`)
  try {
    if (signal?.aborted) throw new AppError('CANCELLED', '更新安装已取消，当前版本保持不变。')
    await createDatabaseSnapshot(connection, snapshotPath, signal, 'local')
    assertReadableSnapshot(snapshotPath)
    return snapshotPath
  } catch (error) {
    await removeSnapshot(snapshotPath)
    throw error
  }
}

function assertReadableSnapshot(snapshotPath: string): void {
  const snapshot = new DatabaseSync(snapshotPath, { readOnly: true, allowExtension: false, defensive: true })
  try {
    const check = snapshot.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined
    if (check?.quick_check !== 'ok') throw new AppError('STORAGE_FAILED', '更新前的书库快照无法读取，已保留当前版本。')
    snapshot.prepare('SELECT COUNT(*) AS n FROM sqlite_schema').get()
  } finally {
    snapshot.close()
  }
}

async function removeSnapshot(snapshotPath: string): Promise<void> {
  await Promise.all([
    rm(snapshotPath, { force: true }),
    rm(`${snapshotPath}-wal`, { force: true }),
    rm(`${snapshotPath}-shm`, { force: true }),
    rm(`${snapshotPath}-journal`, { force: true }),
  ])
}
