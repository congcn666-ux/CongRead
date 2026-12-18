import { randomUUID } from 'node:crypto'
import { rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { BACKUP_FILE_EXTENSION } from '../../../shared/backup'
import { prepareRestoreCandidate } from './candidate'
import { collectBackupToTempArchive, type BackupStagingOptions } from './snapshot-collector'

type RestoreOptions = Omit<BackupStagingOptions, 'stagingRoot'>

/** Publish only after reading back the full archive and validating its SQLite copy. */
export async function createRollbackSnapshot(options: RestoreOptions) {
  const stagingRoot = path.join(options.userDataPath, 'restore-snapshots')
  const staged = await collectBackupToTempArchive({ ...options, stagingRoot }, 'local')
  const name = randomUUID() + BACKUP_FILE_EXTENSION
  const temporary = path.join(staged.tempDir, name)
  const archivePath = path.join(stagingRoot, name)
  try {
    await rename(staged.archivePath, temporary)
    const verified = await prepareRestoreCandidate(temporary, options.signal)
    await verified.cleanup()
    options.signal?.throwIfAborted()
    await rename(temporary, archivePath)
    return { archivePath, manifest: staged.manifest,
      cleanup: () => rm(archivePath, { force: true }) }
  } finally {
    await staged.cleanup()
  }
}

/** Keep the rollback archive until cancellation or a verified commit/rollback. */
export async function prepareRestoreSession(source: string, options: RestoreOptions) {
  const candidate = await prepareRestoreCandidate(source, options.signal)
  try {
    const snapshot = await createRollbackSnapshot(options)
    return { candidate, snapshot }
  } catch (error) {
    await candidate.cleanup()
    throw error
  }
}
