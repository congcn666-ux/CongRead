import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseConnection } from '../../db/connection'
import { prepareApplicationStorage } from '../../db/storage-startup'
import { prepareRestoreCandidate } from './candidate'
import { commitRestore } from './commit-restore'
import { prepareRestoreSession } from './restore-session'

export interface CorruptDatabaseRecoveryResult {
  readonly quarantinedDatabasePath: string
  readonly restoredBooks: number
}

function isDatabaseHealthy(dbPath: string): boolean {
  if (!existsSync(dbPath)) return false
  let conn: DatabaseConnection | null = null
  try {
    conn = new DatabaseConnection(dbPath, 1000, 'DELETE').open()
    const integrity = conn.database.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined
    const fk = conn.database.prepare('PRAGMA foreign_key_check').get()
    return integrity?.integrity_check === 'ok' && fk === undefined
  } catch {
    return false
  } finally {
    try { conn?.close() } catch { /* Ignore close errors on corrupt handles. */ }
  }
}

/**
 * Recover a profile whose live `congread.sqlite` is corrupted by validating a backup archive first,
 * quarantining the corrupted database files intact, initializing a clean SQLite store, and restoring
 * the verified backup into it. Original user book files and the quarantined copy are preserved.
 */
export async function recoverCorruptDatabaseFromBackup(
  userDataPath: string,
  backupArchivePath: string,
  options: { readonly signal?: AbortSignal; readonly appVersion?: string } = {},
): Promise<CorruptDatabaseRecoveryResult> {
  const profile = path.resolve(userDataPath)
  const liveDbPath = path.join(profile, 'congread.sqlite')
  if (!existsSync(liveDbPath)) {
    throw new Error('未找到需要恢复的数据库文件。')
  }
  if (isDatabaseHealthy(liveDbPath)) {
    throw new Error('当前数据库状态正常，无需执行损坏恢复。')
  }

  // Validate the candidate backup completely before touching anything in the live profile.
  const precheck = await prepareRestoreCandidate(backupArchivePath, options.signal)
  await precheck.cleanup()

  const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
  const moved: Array<{ readonly from: string; readonly to: string }> = []
  const quarantine = async (filePath: string, targetPath: string) => {
    if (!existsSync(filePath)) return
    await rename(filePath, targetPath)
    moved.push({ from: filePath, to: targetPath })
  }

  const quarantinedDatabasePath = path.join(profile, `congread.sqlite.corrupt-${stamp}`)
  try {
    await quarantine(liveDbPath, quarantinedDatabasePath)
    await quarantine(`${liveDbPath}-wal`, `${quarantinedDatabasePath}-wal`)
    await quarantine(`${liveDbPath}-shm`, `${quarantinedDatabasePath}-shm`)
    await quarantine(path.join(profile, 'books'), path.join(profile, `books.corrupt-${stamp}`))
    await quarantine(path.join(profile, 'covers'), path.join(profile, `covers.corrupt-${stamp}`))

    const entries = await readdir(profile)
    for (const name of entries) {
      if (name === 'congread-migration.stable.json' || /^congread-migration-[0-9a-f-]+\.marker\.(complete|pending)\.json$/i.test(name)) {
        const from = path.join(profile, name)
        await quarantine(from, path.join(profile, `${name}.corrupt-${stamp}`))
      }
    }

    const storage = await prepareApplicationStorage(profile)
    if (storage.backend !== 'sqlite' || !storage.repositories) {
      storage.close()
      throw new Error('重建健康书库失败。')
    }
    await storage.markStable().catch(() => undefined)
    storage.close()

    const connection = new DatabaseConnection(liveDbPath).open()
    try {
      const session = await prepareRestoreSession(backupArchivePath, {
        connection,
        userDataPath: profile,
        appVersion: options.appVersion ?? '0.5.0',
        signal: options.signal,
      })
      try {
        const choices = session.plan.items
          .filter((item) => item.kind === 'conflict')
          .map((item) => ({ contentHash: item.incoming.contentHash, prefer: 'incoming' as const }))
        const outcome = await commitRestore(session, choices, { signal: options.signal })
        await session.snapshot.cleanup().catch(() => undefined)
        return { quarantinedDatabasePath, restoredBooks: outcome.new + outcome.conflict }
      } finally {
        await session.candidate.cleanup().catch(() => undefined)
      }
    } finally {
      connection.close()
    }
  } catch (error) {
    // Roll back quarantine so the original corrupted files and book copies remain intact for a retry.
    await rm(liveDbPath, { force: true }).catch(() => undefined)
    await rm(`${liveDbPath}-wal`, { force: true }).catch(() => undefined)
    await rm(`${liveDbPath}-shm`, { force: true }).catch(() => undefined)
    for (const item of moved.reverse()) {
      if (existsSync(item.to)) {
        if (existsSync(item.from)) await rm(item.from, { recursive: true, force: true }).catch(() => undefined)
        await rename(item.to, item.from).catch(() => undefined)
      }
    }
    throw error
  }
}
